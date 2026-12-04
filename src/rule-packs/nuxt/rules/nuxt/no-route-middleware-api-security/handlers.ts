import type { RuleContext } from "../../../../../core/primitives.js";
import { join, relative, resolve } from "pathe";
import type { Node } from "../../../../../core/ast.js";
import { parseScriptSync } from "../../../../../core/internal/script.js";
import { toPosixPath, walkScriptLocal } from "../shared.js";
import { autoRegisteredNuxtLayers } from "../../../../../core/internal/nuxt-config.js";
import { isAuthProviderHandler } from "./auth-provider.js";
import { hasGuardOrPublicMarker } from "./routes.js";
import { CALLER_HEADER, CALLER_READER, isCredentialRead } from "./identity.js";
import {
  localConst,
  readProjectFile,
  scriptReferences,
  serverImportName,
  staticPropertyName,
} from "./modules.js";

export function isPublicAuthOperation(path: string, method?: string): boolean {
  const endpoint = path.replace(/\.[cm]?[jt]s$/i, "");
  const suffix = endpoint.match(/\.(get|post|put|patch|delete|head|options)$/i);
  const route = (suffix ? endpoint.slice(0, -suffix[0].length) : endpoint)
    .replace(/\/index$/i, "")
    .replace(/^\/(?:api\/)?/i, "");
  const verb = (method ?? suffix?.[1])?.toUpperCase();
  return (
    (verb === "POST" &&
      /^(?:auth\/(?:login|sign-in|signin|register|sign-up|signup|forgot-password|reset-password|password\/(?:forgot|reset)|logout|log-out|sign-out|signout|token)|session\/create)$/i.test(
        route,
      )) ||
    (verb === "GET" && /^auth\/(?:callback|verify-email)$/i.test(route))
  );
}

export function unguardedSensitiveHandlers(
  ctx: RuleContext,
  configurationCurrent: boolean,
): string[] {
  const dirs = ctx.project.nuxt?.serverDirs;
  const manifest = ctx.project.nuxt?.manifest;
  const resolvedHandlers = manifest?.isCurrent ? manifest.resolvedServerHandlers : undefined;
  const layerFiles: Record<"api" | "routes" | "middleware", string[]> = {
    api: [],
    routes: [],
    middleware: [],
  };
  const layerPaths = new Map<string, string>();
  if (!resolvedHandlers) {
    const layers = configurationCurrent
      ? (ctx.project.nuxt?.layers ?? [])
      : autoRegisteredNuxtLayers(ctx.project.root, ctx.fs).map((name) => ({
          root: resolve(ctx.project.root, "layers", name),
          serverDir: undefined,
        }));
    for (const layer of layers) {
      const serverDir = resolve(ctx.project.root, layer.serverDir ?? join(layer.root, "server"));
      for (const category of ["api", "routes", "middleware"] as const) {
        const directory = join(serverDir, category);
        for (const entry of ctx.fs.readDirRecursive(directory) ?? []) {
          const file = resolve(directory, entry);
          if (/\.[cm]?[jt]s$/.test(file) && ctx.fs.stat(file)?.isFile()) {
            layerFiles[category].push(file);
            if (category !== "middleware")
              layerPaths.set(
                file,
                `${category === "api" ? "/api" : ""}/${toPosixPath(relative(directory, file))}`,
              );
          }
        }
      }
    }
  }
  const registered =
    manifest?.isCurrent && configurationCurrent ? (manifest.serverHandlers ?? []) : [];
  const middleware = resolvedHandlers
    ? resolvedHandlers.filter(
        (handler) => handler.middleware && hasGuardOrPublicMarker(ctx, handler.file),
      )
    : [];
  if (
    !resolvedHandlers &&
    [...(dirs?.middleware ?? []), ...layerFiles.middleware].some((file) =>
      hasGuardOrPublicMarker(ctx, file),
    )
  )
    return [];
  const candidates = resolvedHandlers
    ? resolvedHandlers.filter((handler) => !handler.middleware)
    : [
        ...[
          ...(dirs?.api ?? []),
          ...(dirs?.routes ?? []),
          ...layerFiles.api,
          ...layerFiles.routes,
        ].map((file) => ({
          file,
          route: undefined,
          method: undefined,
        })),
        ...registered.filter((handler) => !handler.middleware),
      ];
  const isSensitive = (
    file: string,
    path: string,
    method?: string,
    registeredRoute?: string,
  ): boolean => {
    const endpoint = registeredRoute ?? path.replace(/\.[cm]?[jt]s$/i, "");
    const suffix =
      registeredRoute === undefined
        ? endpoint.match(/\.(get|post|put|patch|delete|head|options)$/i)
        : null;
    let route = suffix ? endpoint.slice(0, -suffix[0].length) : endpoint;
    if (registeredRoute === undefined) route = route.replace(/\/index$/i, "");
    const verb = (method ?? suffix?.[1])?.toUpperCase();
    const publicPath =
      registeredRoute ??
      route
        .replace(/^(?:app\/)?server\/api\//, "/api/")
        .replace(/^(?:app\/)?server\/routes\//, "/");
    if (isPublicAuthOperation(publicPath, verb)) return false;
    if (RESTRICTED_SEGMENT.test(path)) return true;
    // Public profiles and member lists live under users/ too. A read that never looks at the
    // caller cannot be scoped to them, so only its path would call it sensitive.
    return USERS_SEGMENT.test(path) && (verb !== "GET" || readsCaller(ctx, file));
  };
  return [
    ...new Set(
      candidates
        .filter(
          (handler) =>
            ctx.fs.exists(handler.file) &&
            (isSensitive(
              handler.file,
              resolvedHandlers
                ? (handler.route ?? "")
                : (layerPaths.get(handler.file) ??
                    toPosixPath(relative(ctx.project.root, handler.file))),
              handler.method,
              handler.route,
            ) ||
              isSensitive(handler.file, handler.route ?? "", handler.method, handler.route)) &&
            !isAuthProviderHandler(ctx, handler.file, handler.route) &&
            !middleware.some((guard) => middlewareCoversHandler(guard, handler)) &&
            !hasGuardOrPublicMarker(ctx, handler.file, { route: true }),
        )
        .map((handler) => handler.file),
    ),
  ];
}

const RESTRICTED_SEGMENT =
  /(?:^|\/)(?:auth|sessions?|admin|accounts?|me|profiles?|private|billing|settings)(?:[./]|$)/i;

const USERS_SEGMENT = /(?:^|\/)users?(?:[./]|$)/i;

const CALLER_FIELD = /^(?:user(?:Id)?|currentUser|session(?:Id)?|auth|identity|token)$/i;

function readsCaller(ctx: RuleContext, file: string): boolean {
  const parsed = parseScriptSync(file, readProjectFile(ctx.fs, file), {
    astType: "ts",
    range: true,
  });
  if (parsed.errors.length) return true;
  const readsFrom = (node: Node | null | undefined, property: string) =>
    node?.type === "MemberExpression" && staticPropertyName(node) === property;
  const readsHeaders = (node: Node | null | undefined): boolean => {
    if (readsFrom(node, "headers")) return true;
    if (node?.type !== "Identifier" && node?.type !== "CallExpression") return false;
    const references = scriptReferences(parsed.program);
    let call: Node | null | undefined = node;
    if (node.type === "Identifier") {
      const declaration = localConst(references, node);
      if (declaration?.id.type !== "Identifier") return false;
      call = declaration.init;
    }
    if (call?.type !== "CallExpression" || call.arguments.length !== 1) return false;
    const name = serverImportName(references, call.callee, ["h3", "#imports"]);
    return name === "getRequestHeaders" || name === "getHeaders";
  };
  let found = false;
  walkScriptLocal(parsed.program, (node) => {
    if (found) return;
    if (node.type === "MemberExpression") {
      const property = staticPropertyName(node);
      found =
        (readsFrom(node.object, "context") && CALLER_FIELD.test(property)) ||
        (CALLER_HEADER.test(property) && readsHeaders(node.object));
    } else if (node.type === "VariableDeclarator" && node.id.type === "ObjectPattern") {
      const fields = readsFrom(node.init, "context")
        ? CALLER_FIELD
        : readsHeaders(node.init)
          ? CALLER_HEADER
          : null;
      found = Boolean(
        fields &&
        node.id.properties.some(
          (entry) => entry.type === "Property" && fields.test(staticPropertyName(entry)),
        ),
      );
    } else if (node.type === "CallExpression") {
      const { callee } = node;
      found =
        CALLER_READER.test(
          callee.type === "Identifier" ? callee.name : staticPropertyName(callee),
        ) || isCredentialRead(node);
    }
  });
  return found;
}

function middlewareCoversHandler(
  middleware: { route?: string; method?: string },
  handler: { route?: string; method?: string },
): boolean {
  if (middleware.method && middleware.method !== handler.method) return false;
  if (!middleware.route || middleware.route === "/**") return true;
  if (!handler.route) return false;
  return (
    middleware.route === handler.route ||
    (middleware.route.endsWith("/**") && handler.route.startsWith(middleware.route.slice(0, -2)))
  );
}
