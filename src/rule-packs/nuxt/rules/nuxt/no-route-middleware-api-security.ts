import type { RuleContext, RuleFileSystem } from "../../../../core/primitives.js";
import { dirname, extname, join, relative, resolve } from "pathe";
import { parseScriptSync } from "../../../../core/internal/script.js";
import {
  analyzeScriptProgram,
  type ScopeReference,
} from "../../../../core/internal/script-scope.js";
import { AnyNode, createRule, toPosixPath, walkScriptLocal } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import {
  // oxlint-disable-next-line no-restricted-imports -- compares config mtimes, so the Rule declares cacheScope "none".
  isNuxtManifestConfigurationCurrent,
} from "../../../../core/internal/runtime-graph.js";
import { autoRegisteredNuxtLayers } from "../../../../core/internal/nuxt-config.js";

export const noRouteMiddlewareApiSecurity = createRule({
  meta: {
    id: "nuxt/middleware/no-route-middleware-api-security",
    title: "Route middleware does not secure API routes",
    category: "middleware",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/guide/directory-structure/app/middleware#when-middleware-runs",
    execution: "manifest",
    cacheScope: "none",
    requires: { nuxt: true, crossFile: true },
  },
  create(ctx) {
    return {
      onProjectEnd() {
        const nuxt = ctx.project.nuxt;
        if (!nuxt) return;
        const middlewareFiles = new Set<string>();
        const configurationCurrent = nuxt.manifest?.hasManifest
          ? nuxt.manifest.isCurrent ||
            isNuxtManifestConfigurationCurrent(ctx.project.root, nuxt.manifestPath)
          : false;
        const rootConfig = configurationCurrent
          ? undefined
          : rootMiddlewareConfiguration(ctx.fs, ctx.project.root);
        if (rootConfig === null) {
          ctx.project.evidenceGaps = [
            ...(ctx.project.evidenceGaps ?? []),
            {
              source: "vite-doctor/nuxt-middleware-api-security",
              message:
                "Nuxt middleware or server directories cannot be resolved from configuration. Generate the Doctor manifest before reviewing server authorization.",
              files: [".nuxt/doctor.manifest.json"],
            },
          ];
          return;
        }
        const rootAppDir = rootConfig ? resolve(ctx.project.root, rootConfig.srcDir) : nuxt.appDir;
        const rootMiddlewareDir = configurationCurrent
          ? undefined
          : resolve(rootAppDir, rootConfig!.middleware);
        const layers = configurationCurrent
          ? nuxt.layers
          : autoRegisteredNuxtLayers(ctx.project.root, ctx.fs).map((name) => {
              const root = resolve(ctx.project.root, "layers", name);
              const config = rootMiddlewareConfiguration(ctx.fs, root);
              return config === null
                ? null
                : {
                    root,
                    srcDir: resolve(root, config.srcDir),
                    appMiddlewareDir: resolve(root, config.srcDir, config.middleware),
                    priority: 0,
                  };
            });
        if (layers.some((layer) => layer === null)) {
          ctx.project.evidenceGaps = [
            ...(ctx.project.evidenceGaps ?? []),
            {
              source: "vite-doctor/nuxt-middleware-api-security",
              message: "Nuxt layer directories cannot be resolved without a Doctor manifest.",
              files: [".nuxt/doctor.manifest.json"],
            },
          ];
          return;
        }
        for (const layer of [
          {
            root: ctx.project.root,
            srcDir: rootAppDir,
            appMiddlewareDir: rootMiddlewareDir,
            priority: -1,
          },
          ...layers.filter((layer) => layer !== null),
        ]) {
          const appDir =
            layer.srcDir ??
            (resolve(ctx.project.root, layer.root) === ctx.project.root
              ? rootAppDir
              : resolve(ctx.project.root, layer.root, "app"));
          const directory = resolve(
            ctx.project.root,
            layer.appMiddlewareDir ?? resolve(ctx.project.root, appDir, "middleware"),
          );
          for (const entry of ctx.fs.readDirRecursive(directory) ?? []) {
            const file = resolve(directory, entry);
            if (/\.[cm]?[jt]s$/.test(file) && ctx.fs.stat(file)?.isFile())
              middlewareFiles.add(file);
          }
        }
        if (
          ![...middlewareFiles].some((file) =>
            isAuthLikeMiddleware(
              toPosixPath(relative(ctx.project.root, file)),
              ctx.fs.readText(file) ?? "",
            ),
          )
        )
          return;
        const unguarded = unguardedSensitiveHandlers(ctx, configurationCurrent);
        for (const file of unguarded) {
          const text = ctx.fs.readText(file) ?? "";
          ctx.report(
            diagnostics.NUXT0037({
              why: `Route middleware only protects app navigation. This auth-sensitive server handler has no visible server guard: ${toPosixPath(relative(ctx.project.root, file))}.`,
              fix: 'Await a server guard with the event at the top of the handler, or protect it with server middleware. If the handler already calls an app guard Doctor cannot follow, list it in this rule\'s guards option: ["warn", { guards: ["requireAdmin"] }]. If the route is public on purpose, start a comment line in the handler file with nuxt-doctor: public-route -- <reason>.',
            }),
            {
              ruleId: "nuxt/middleware/no-route-middleware-api-security",
              severity: "warn",
              category: "middleware",
              file,
              range: ctx.helpers.rangeFromOffsets(file, text, 0, Math.max(1, text.length)),
              related: [{ file, message: "No visible server auth guard" }],
              confidence: "heuristic-medium",
              evidence: [
                {
                  kind: "facts",
                  summary: "Auth-sensitive handler lacks a recognized local auth guard.",
                  file,
                },
              ],
            },
          );
        }
      },
    };
  },
});

function isAuthLikeMiddleware(relativePath: string, text: string): boolean {
  const name = relativePath.split("/").pop() ?? "";
  if (!/auth|admin|protect|private|secure|session|login/i.test(name)) return false;
  if (/guest/i.test(name)) return false;
  return /defineNuxtRouteMiddleware|useUserSession|loggedIn|navigateTo|to\.meta|auth|session/i.test(
    text,
  );
}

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

export function rootMiddlewareConfiguration(
  fs: RuleFileSystem,
  root: string,
): { srcDir: string; middleware: string; customServerRegistration: boolean } | null {
  const config = ["ts", "js", "mjs", "cjs", "mts", "cts"]
    .map((extension) => join(root, `nuxt.config.${extension}`))
    .find((file) => fs.exists(file));
  const parsed = config ? parseScriptSync(config, fs.readText(config) ?? "") : undefined;
  if (parsed?.errors.length) return null;
  const exported: AnyNode = parsed?.program.body.find(
    (statement: AnyNode) => statement.type === "ExportDefaultDeclaration",
  );
  const value = exported?.declaration;
  const options = value?.type === "CallExpression" ? value.arguments[0] : value;
  if (config && options?.type !== "ObjectExpression") return null;
  const property = (object: AnyNode, name: string): AnyNode =>
    object?.type === "ObjectExpression"
      ? object.properties.find(
          (entry: AnyNode) =>
            entry.type === "Property" &&
            !entry.computed &&
            (entry.key.name ?? entry.key.value) === name,
        )?.value
      : undefined;
  const srcDir = property(options, "srcDir");
  const directory = property(options, "dir");
  const middleware = property(directory, "middleware");
  const nitro = property(options, "nitro");
  if (
    property(options, "serverDir") ||
    property(options, "extends") ||
    (srcDir && (srcDir.type !== "Literal" || typeof srcDir.value !== "string")) ||
    (directory && directory.type !== "ObjectExpression") ||
    (middleware && (middleware.type !== "Literal" || typeof middleware.value !== "string"))
  )
    return null;
  return {
    srcDir: srcDir?.value ?? defaultSourceDirectory(fs, root, middleware?.value ?? "middleware"),
    middleware: middleware?.value ?? "middleware",
    customServerRegistration: Boolean(
      (nitro &&
        (nitro.type !== "ObjectExpression" ||
          nitro.properties.some(
            (entry: AnyNode) =>
              entry.type !== "Property" ||
              entry.computed ||
              ["handlers", "scanDirs", "routes"].includes(entry.key.name ?? entry.key.value),
          ))) ||
      property(options, "serverHandlers") ||
      property(options, "devServerHandlers"),
    ),
  };
}

function defaultSourceDirectory(fs: RuleFileSystem, root: string, middleware: string): string {
  const app = join(root, "app");
  if (!fs.exists(app)) return ".";
  const contents = (fs.readDir(app) ?? [])
    .map((entry) => entry.name)
    .filter(
      (entry) => entry !== "spa-loading-template.html" && !entry.startsWith("router.options"),
    );
  if (
    contents.length === 0 &&
    ["app.vue", "App.vue", "assets", "layouts", middleware, "pages", "plugins"].some((entry) =>
      fs.exists(join(root, entry)),
    )
  )
    return ".";
  return "app";
}

function unguardedSensitiveHandlers(ctx: RuleContext, configurationCurrent: boolean): string[] {
  const dirs = ctx.project.nuxt?.serverDirs;
  const manifest = ctx.project.nuxt?.manifest;
  const resolvedHandlers = manifest?.isCurrent ? manifest.resolvedServerHandlers : undefined;
  const layerFiles = { api: [] as string[], routes: [] as string[], middleware: [] as string[] };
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
const CALLER_READER = /session|cookie|token|bearer|authoriz|auth|currentUser/i;
const CALLER_HEADER = /^(?:authorization|cookie|x-api-key)$/i;
const CREDENTIAL_NAME = /authorization|cookie|token|credential|apikey|api_key|bearer/i;

function staticPropertyName(node: AnyNode): string {
  const key = node.type === "MemberExpression" ? node.property : node.key;
  if (!node.computed && key?.type === "Identifier") return key.name;
  return key?.type === "Literal" && typeof key.value === "string" ? key.value : "";
}

type ScriptReferences = Map<unknown, ScopeReference>;

const referencesByProgram = new WeakMap<object, ScriptReferences>();

function scriptReferences(program: AnyNode): ScriptReferences {
  let references = referencesByProgram.get(program);
  if (!references) {
    references = new Map(
      analyzeScriptProgram(program, "module").scopes.flatMap((scope) =>
        scope.references.map((reference) => [reference.identifier, reference] as const),
      ),
    );
    referencesByProgram.set(program, references);
  }
  return references;
}

function serverImportName(
  references: ScriptReferences,
  callee: AnyNode,
  sources: string[],
): string | undefined {
  if (callee?.type !== "Identifier") return;
  const reference = references.get(callee);
  if (!reference) return;
  if (!reference.resolved) return callee.name;
  const definition = reference.resolved.defs[0];
  if (
    definition?.type === "ImportBinding" &&
    definition.node.type === "ImportSpecifier" &&
    definition.node.importKind !== "type" &&
    definition.parent.type === "ImportDeclaration" &&
    definition.parent.importKind !== "type" &&
    sources.includes(definition.parent.source.value)
  ) {
    const imported = definition.node.imported;
    return imported.type === "Identifier" ? imported.name : imported.value;
  }
}

function localConst(references: ScriptReferences, node: AnyNode): AnyNode {
  if (node?.type !== "Identifier") return;
  const definition = references.get(node)?.resolved?.defs[0];
  if (definition?.type === "Variable" && definition.parent.kind === "const") return definition.node;
}

function readsCaller(ctx: RuleContext, file: string): boolean {
  const parsed = parseScriptSync(file, readProjectFile(ctx.fs, file), {
    astType: "ts",
    range: true,
  });
  if (parsed.errors.length) return true;
  const readsFrom = (node: AnyNode, property: string) =>
    node?.type === "MemberExpression" && staticPropertyName(node) === property;
  const readsHeaders = (node: AnyNode): boolean => {
    if (readsFrom(node, "headers")) return true;
    if (!node || !["Identifier", "CallExpression"].includes(node.type)) return false;
    const references = scriptReferences(parsed.program);
    if (node.type === "Identifier") {
      const declaration = localConst(references, node);
      if (declaration?.id.type !== "Identifier") return false;
      node = declaration.init;
    }
    if (node?.type !== "CallExpression" || node.arguments.length !== 1) return false;
    const name = serverImportName(references, node.callee, ["h3", "#imports"]);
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
          (entry: AnyNode) => entry.type === "Property" && fields.test(staticPropertyName(entry)),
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
const PUBLIC_ROUTE_MARKER = /^[ \t]*nuxt-doctor:[ \t]*public-route(?![\w-])/;
const LINE_BREAK = /[\n\r\u2028\u2029]/;

function isMarkedPublic(
  source: string,
  comments: ReturnType<typeof parseScriptSync>["comments"],
): boolean {
  return comments.some((comment) =>
    comment.value.split(LINE_BREAK).some((line, index) => {
      const text = comment.type === "Block" ? line.replace(/^[ \t]*\*+/, "") : line;
      if (!PUBLIC_ROUTE_MARKER.test(text)) return false;
      if (index > 0) return true;
      let before = comment.start - 1;
      while (source[before] === " " || source[before] === "\t") before--;
      return before < 0 || LINE_BREAK.test(source[before]!);
    }),
  );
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

function isAuthProviderHandler(ctx: RuleContext, file: string, route?: string): boolean {
  if (
    !/(?:^|\/)auth\/\[\.\.\.[^/\]]+\](?:\.[cm]?[jt]s)?$/.test(toPosixPath(file)) &&
    !/(?:^|\/)auth\/(?:\*\*|\[\.\.\.[^/\]]+\])$/.test(route ?? "")
  )
    return false;
  try {
    const parsed = parseScriptSync(file, readProjectFile(ctx.fs, file));
    if (parsed.errors.length) return false;
    if (isPackageAuthMount(ctx, file, parsed.program)) return true;
    const declaration: AnyNode = parsed.program.body.find(
      (node) => node.type === "ExportDefaultDeclaration",
    );
    const factory = declaration?.declaration;
    if (
      factory?.type !== "CallExpression" ||
      factory.callee.type !== "Identifier" ||
      !["defineEventHandler", "eventHandler"].includes(factory.callee.name) ||
      (factory.callee.name === "eventHandler" &&
        !hasFrameworkEventHandlerBinding(parsed.program, factory.callee.name))
    )
      return false;
    const callback = factory.arguments[0];
    if (callback?.type !== "ArrowFunctionExpression" && callback?.type !== "FunctionExpression")
      return false;
    const event = callback.params[0];
    if (event?.type !== "Identifier" || callback.params.length !== 1) return false;
    let body = callback.body;
    if (body.type === "BlockStatement") {
      if (
        !body.body.length ||
        !body.body
          .slice(0, -1)
          .every((statement: AnyNode) =>
            ["ExpressionStatement", "VariableDeclaration"].includes(statement.type),
          ) ||
        body.body.at(-1)?.type !== "ReturnStatement"
      )
        return false;
      body = body.body.at(-1).argument;
    }
    if (body?.type === "AwaitExpression") body = body.argument;
    return (
      body?.type === "CallExpression" &&
      body.callee.type === "MemberExpression" &&
      !body.callee.computed &&
      body.callee.object.type === "Identifier" &&
      body.callee.property.type === "Identifier" &&
      body.callee.property.name === "handler" &&
      body.callee.object.name !== event.name &&
      callback.id?.name !== body.callee.object.name &&
      !callback.body.body?.some(
        (statement: AnyNode) =>
          statement.type === "VariableDeclaration" &&
          statement.declarations.some((declaration: AnyNode) =>
            bindsName(declaration.id, body.callee.object.name),
          ),
      ) &&
      isProviderBinding(ctx, file, parsed.program, body.callee.object.name) &&
      body.arguments.length === 1 &&
      isCurrentRequest(body.arguments[0], event.name) &&
      event.name !== body.arguments[0].callee.name &&
      callback.id?.name !== body.arguments[0].callee.name &&
      !callback.body.body?.some(
        (statement: AnyNode) =>
          statement.type === "VariableDeclaration" &&
          statement.declarations.some((declaration: AnyNode) =>
            bindsName(declaration.id, body.arguments[0].callee.name),
          ),
      ) &&
      hasSupportedRequestConverter(parsed.program, body.arguments[0].callee.name)
    );
  } catch {
    return false;
  }
}

// `export { default } from "vite-hub/auth/server"`: a framework module's Better Auth mount. Count it
// only when the specifier names an auth entry and the installed package depends on Better Auth.
function isPackageAuthMount(ctx: RuleContext, file: string, program: AnyNode): boolean {
  const statements = program.body.filter(
    (statement: AnyNode) =>
      !(
        (statement.type === "ExportNamedDeclaration" || statement.type === "ImportDeclaration") &&
        (statement.exportKind === "type" || statement.importKind === "type")
      ),
  );
  const [statement] = statements;
  if (
    statements.length !== 1 ||
    statement.type !== "ExportNamedDeclaration" ||
    !statement.source ||
    statement.specifiers.length !== 1
  )
    return false;
  const [specifier] = statement.specifiers;
  if (
    (specifier.local.name ?? specifier.local.value) !== "default" ||
    (specifier.exported.name ?? specifier.exported.value) !== "default"
  )
    return false;
  const source = String(statement.source.value);
  const match = source.match(/^((?:@[^/]+\/)?[^/.#~@][^/]*)(\/.*)?$/);
  if (!match || !/(?:^|[/@-])(?:auth|better-auth)(?:$|[/-])/.test(source)) return false;
  const manifest = installedPackageManifest(ctx, dirname(file), match[1]!);
  if (!manifest) return false;
  if (manifest.name === "better-auth" || dependsOn(manifest.json, "better-auth")) return true;
  // One hop for umbrella packages, such as vite-hub re-exporting @vite-hub/auth.
  return Object.keys({ ...manifest.json.dependencies, ...manifest.json.peerDependencies })
    .filter((name) => /(?:^|[/@-])auth(?:$|[/-])/.test(name))
    .some((name) => {
      const dependency = installedPackageManifest(ctx, dirname(manifest.path), name);
      return dependency !== undefined && dependsOn(dependency.json, "better-auth");
    });
}

function dependsOn(json: AnyNode, name: string): boolean {
  return [json?.dependencies, json?.peerDependencies].some(
    (dependencies) => dependencies && typeof dependencies === "object" && name in dependencies,
  );
}

function installedPackageManifest(
  ctx: RuleContext,
  from: string,
  name: string,
): { name: string; path: string; json: AnyNode } | undefined {
  for (let directory = from; ; directory = dirname(directory)) {
    const candidate = join(directory, "node_modules", name, "package.json");
    if (ctx.fs.exists(candidate)) {
      const path = ctx.fs.realpath(candidate) ?? candidate;
      const json = ctx.fs.readJson(path) as AnyNode;
      return json && typeof json === "object"
        ? { name: typeof json.name === "string" ? json.name : name, path, json }
        : undefined;
    }
    if (dirname(directory) === directory) return undefined;
  }
}

function hasFrameworkEventHandlerBinding(program: AnyNode, name: string): boolean {
  const hasHoistedBinding = (node: AnyNode): boolean => {
    if (!node || typeof node !== "object") return false;
    if (
      [
        "FunctionDeclaration",
        "FunctionExpression",
        "ArrowFunctionExpression",
        "ClassDeclaration",
        "ClassExpression",
      ].includes(node.type)
    )
      return false;
    if (
      node.type === "VariableDeclaration" &&
      node.kind === "var" &&
      node.declarations.some((item: AnyNode) => bindsName(item.id, name))
    )
      return true;
    return Object.values(node).some((value) =>
      Array.isArray(value) ? value.some(hasHoistedBinding) : hasHoistedBinding(value),
    );
  };
  if (hasHoistedBinding(program)) return false;
  return program.body.every((statement: AnyNode) => {
    if (statement.type === "ImportDeclaration")
      return statement.specifiers.every(
        (specifier: AnyNode) =>
          specifier.local.name !== name ||
          (specifier.type === "ImportSpecifier" &&
            specifier.imported.name === "eventHandler" &&
            ["h3", "#imports"].includes(statement.source.value)),
      );
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "VariableDeclaration")
      return declaration.declarations.every((item: AnyNode) => !bindsName(item.id, name));
    return !bindsName(declaration?.id, name);
  });
}

function bindsName(pattern: AnyNode, name: string): boolean {
  if (!pattern) return false;
  if (pattern.type === "Identifier") return pattern.name === name;
  if (pattern.type === "ObjectPattern")
    return pattern.properties.some((item: AnyNode) =>
      bindsName(item.type === "RestElement" ? item.argument : item.value, name),
    );
  if (pattern.type === "ArrayPattern")
    return pattern.elements.some((item: AnyNode) => bindsName(item, name));
  if (pattern.type === "AssignmentPattern") return bindsName(pattern.left, name);
  if (pattern.type === "RestElement") return bindsName(pattern.argument, name);
  return false;
}

function isCurrentRequest(node: AnyNode, event: string): boolean {
  return (
    node?.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.arguments.length === 1 &&
    node.arguments[0].type === "Identifier" &&
    node.arguments[0].name === event
  );
}

function hasSupportedRequestConverter(program: AnyNode, converter: string): boolean {
  const bindsConverter = (pattern: AnyNode): boolean => {
    if (!pattern) return false;
    if (pattern.type === "Identifier") return pattern.name === converter;
    if (pattern.type === "ObjectPattern")
      return pattern.properties.some((item: AnyNode) =>
        bindsConverter(item.type === "RestElement" ? item.argument : item.value),
      );
    if (pattern.type === "ArrayPattern") return pattern.elements.some(bindsConverter);
    if (pattern.type === "AssignmentPattern") return bindsConverter(pattern.left);
    if (pattern.type === "RestElement") return bindsConverter(pattern.argument);
    return false;
  };
  const hasHoistedConverter = (node: AnyNode): boolean => {
    if (!node || typeof node !== "object") return false;
    if (
      [
        "FunctionDeclaration",
        "FunctionExpression",
        "ArrowFunctionExpression",
        "ClassDeclaration",
        "ClassExpression",
      ].includes(node.type)
    )
      return false;
    if (
      node.type === "VariableDeclaration" &&
      node.kind === "var" &&
      node.declarations.some((item: AnyNode) => bindsConverter(item.id))
    )
      return true;
    return Object.values(node).some((value) =>
      Array.isArray(value) ? value.some(hasHoistedConverter) : hasHoistedConverter(value),
    );
  };
  if (hasHoistedConverter(program)) return false;
  let imported = false;
  const validBindings = program.body.every((statement: AnyNode) => {
    if (statement.type === "ImportDeclaration") {
      return statement.specifiers.every((item: AnyNode) => {
        if (item.local.name !== converter) return true;
        const supported =
          item.type === "ImportSpecifier" &&
          item.imported.name === "toWebRequest" &&
          ["h3", "#imports"].includes(statement.source.value);
        imported ||= supported;
        return supported;
      });
    }
    const declaration =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;
    if (declaration?.type === "VariableDeclaration")
      return declaration.declarations.every((item: AnyNode) => !bindsConverter(item.id));
    return !bindsConverter(declaration?.id);
  });
  return validBindings && (converter === "toWebRequest" || imported);
}

function createsProvider(program: AnyNode, name: string, exported = false): boolean {
  const factories = program.body.flatMap((node: AnyNode) =>
    node.type === "ImportDeclaration" && node.source.value === "better-auth"
      ? node.specifiers
          .filter(
            (item: AnyNode) =>
              item.type === "ImportSpecifier" && item.imported.name === "betterAuth",
          )
          .map((item: AnyNode) => item.local.name)
      : [],
  );
  return program.body.some((statement: AnyNode) => {
    if (exported && name === "default" && statement.type === "ExportDefaultDeclaration") {
      const value = statement.declaration;
      return value.type === "Identifier"
        ? createsProvider(program, value.name)
        : value.type === "CallExpression" &&
            value.callee.type === "Identifier" &&
            factories.includes(value.callee.name);
    }
    if (
      exported &&
      statement.type === "ExportNamedDeclaration" &&
      !statement.source &&
      statement.exportKind !== "type" &&
      statement.specifiers.some(
        (specifier: AnyNode) =>
          specifier.exportKind !== "type" &&
          (specifier.exported.name ?? specifier.exported.value) === name &&
          createsProvider(program, specifier.local.name),
      )
    )
      return true;
    if (exported && statement.type !== "ExportNamedDeclaration") return false;
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    return (
      declaration?.type === "VariableDeclaration" &&
      declaration.kind === "const" &&
      declaration.declarations.some(
        (item: AnyNode) =>
          item.id.type === "Identifier" &&
          item.id.name === name &&
          item.init?.type === "CallExpression" &&
          item.init.callee.type === "Identifier" &&
          factories.includes(item.init.callee.name),
      )
    );
  });
}

function isProviderBinding(
  ctx: RuleContext,
  file: string,
  program: AnyNode,
  name: string,
  visited = new Set<string>(),
  exported = false,
): boolean {
  if (visited.has(`${file}:${name}`)) return false;
  visited.add(`${file}:${name}`);
  if (createsProvider(program, name, exported)) return true;
  const exportedImports = exported
    ? new Set(
        program.body.flatMap((statement: AnyNode) =>
          statement.type === "ExportNamedDeclaration" &&
          !statement.source &&
          statement.exportKind !== "type"
            ? statement.specifiers
                .filter(
                  (specifier: AnyNode) =>
                    specifier.exportKind !== "type" &&
                    (specifier.exported.name ?? specifier.exported.value) === name,
                )
                .map((specifier: AnyNode) => specifier.local.name)
            : [],
        ),
      )
    : undefined;
  for (const node of program.body) {
    if (
      exported &&
      node.type !== "ExportNamedDeclaration" &&
      node.type !== "ExportAllDeclaration" &&
      node.type !== "ImportDeclaration"
    )
      continue;
    if (
      node.type !== "ImportDeclaration" &&
      node.type !== "ExportNamedDeclaration" &&
      node.type !== "ExportAllDeclaration"
    )
      continue;
    if (node.type === "ExportNamedDeclaration" && (!node.source || node.exportKind === "type"))
      continue;
    if (node.type === "ExportAllDeclaration" && (!exported || node.exported || name === "default"))
      continue;
    const binding =
      node.type === "ExportAllDeclaration"
        ? undefined
        : node.specifiers.find((item: AnyNode) =>
            node.type === "ImportDeclaration"
              ? ["ImportSpecifier", "ImportDefaultSpecifier"].includes(item.type) &&
                (exported ? exportedImports!.has(item.local.name) : item.local.name === name)
              : item.type === "ExportSpecifier" &&
                item.exportKind !== "type" &&
                (item.exported.name ?? item.exported.value) === name,
          );
    if (node.type !== "ExportAllDeclaration" && !binding) continue;
    const target = resolveProjectModule(ctx, file, node.source.value as string);
    if (!target) continue;
    const parsed = parseScriptSync(target, readProjectFile(ctx.fs, target));
    if (parsed.errors.length) continue;
    const targetName =
      node.type === "ExportAllDeclaration"
        ? name
        : node.type === "ImportDeclaration" && binding.type === "ImportDefaultSpecifier"
          ? "default"
          : node.type === "ImportDeclaration"
            ? binding.imported.name
            : binding.local.name;
    if (
      createsProvider(parsed.program, targetName, true) ||
      isProviderBinding(ctx, target, parsed.program, targetName, visited, true)
    )
      return true;
  }
  return false;
}

const BUILT_IN_GUARDS = new Set([
  "requireUserSession",
  "requireMcpAdminToken",
  "requireAuth",
  "authGuard",
  "protectRoute",
]);
const H3_V1_HANDLER_FACTORIES = ["defineEventHandler", "eventHandler"];
const H3_V2_HANDLER_FACTORIES = ["defineHandler", "defineValidatedHandler"];
const NITRO_2_CACHED_HANDLER_FACTORIES = ["cachedEventHandler", "defineCachedEventHandler"];
const NITRO_3_CACHED_HANDLER_FACTORIES = ["defineCachedHandler"];
const ALL_HANDLER_FACTORIES = new Set([
  ...H3_V1_HANDLER_FACTORIES,
  ...H3_V2_HANDLER_FACTORIES,
  ...NITRO_2_CACHED_HANDLER_FACTORIES,
  ...NITRO_3_CACHED_HANDLER_FACTORIES,
]);
const HANDLER_FACTORY_SOURCES = [
  "h3",
  "nitro/h3",
  "nitro",
  "nitro/runtime",
  "nitropack/runtime",
  "nuxt/server",
];
// h3-route-tools endpoints run their middleware before they validate the request.
const ENDPOINT_SOURCES = ["h3-route-tools", "#imports"];
const ENDPOINT_METHOD_KEYS = new Set([
  "get",
  "head",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "connect",
  "trace",
  "query",
]);
const ON_REQUEST_SOURCES = ["h3", "nitro/h3", "#imports"];
// Middleware factories that answer 401 or 403 when the request has no allowed session.
const GUARD_MIDDLEWARE_FACTORIES = new Set(["authMiddleware"]);
const GUARD_MIDDLEWARE_SOURCES = ["@vite-hub/auth/server", "#imports"];

interface RouteSecurityOptions {
  guards?: unknown;
}

interface ParsedModule {
  file: string;
  program: AnyNode;
}

interface GuardFunction {
  module: ParsedModule;
  fn: AnyNode;
}

interface GuardResolver {
  ctx: RuleContext;
  configured: Set<string>;
  verdicts: Map<string, GuardVerdict | null>;
  modules: Map<string, ParsedModule | null>;
  autoImports?: Map<string, GuardFunction[]>;
}

// `sync` guards throw before returning, so a caller does not need to await them.
type GuardVerdict = { sync: boolean };

const resolvers = new WeakMap<RuleContext, GuardResolver>();

function guardResolver(ctx: RuleContext): GuardResolver {
  let resolver = resolvers.get(ctx);
  if (!resolver) {
    const guards = (ctx.options as RouteSecurityOptions | undefined)?.guards;
    resolver = {
      ctx,
      configured: new Set(
        Array.isArray(guards) ? guards.filter((name) => typeof name === "string") : [],
      ),
      verdicts: new Map(),
      modules: new Map(),
    };
    resolvers.set(ctx, resolver);
  }
  return resolver;
}

// Nitro 3 ships H3 v2, which added defineHandler and defineValidatedHandler and kept the v1
// names as aliases. Names a resolved older runtime does not export are someone else's function.
function handlerFactories(ctx: RuleContext): Set<string> {
  const h3 = runtimeMajor(ctx, "h3");
  const nitro = runtimeMajor(ctx, "nitro");
  return new Set([
    ...H3_V1_HANDLER_FACTORIES,
    ...NITRO_2_CACHED_HANDLER_FACTORIES,
    ...(h3 === undefined || h3 >= 2 ? H3_V2_HANDLER_FACTORIES : []),
    ...(nitro === undefined || nitro >= 3 ? NITRO_3_CACHED_HANDLER_FACTORIES : []),
  ]);
}

function runtimeMajor(ctx: RuleContext, runtime: "h3" | "nitro"): number | undefined {
  const instance = ctx.project.runtimeGraph?.packages[runtime];
  const value = instance?.state === "resolved" ? Number.parseInt(instance.version ?? "", 10) : NaN;
  return Number.isFinite(value) ? value : undefined;
}

interface RouteDefinition {
  argument: AnyNode;
  endpoint: boolean;
  middleware: boolean;
}

function routeDefinition(
  ctx: RuleContext,
  program: AnyNode,
  factory: AnyNode,
): RouteDefinition | undefined {
  if (factory?.type !== "CallExpression" || factory.callee.type !== "Identifier") return undefined;
  const references = scriptReferences(program);
  if (serverImportName(references, factory.callee, ENDPOINT_SOURCES) === "defineEndpoint")
    return { argument: factory.arguments[0], endpoint: true, middleware: true };
  const imported = program.body
    .filter((node: AnyNode) => node.type === "ImportDeclaration")
    .flatMap((node: AnyNode) =>
      node.specifiers.map((specifier: AnyNode) => ({ source: node.source.value, specifier })),
    )
    .find(({ specifier }: AnyNode) => specifier.local.name === factory.callee.name);
  const directFrameworkImport =
    imported?.specifier.type === "ImportSpecifier" &&
    HANDLER_FACTORY_SOURCES.includes(imported.source);
  const generatedImport =
    imported?.specifier.type === "ImportSpecifier" && imported.source === "#imports";
  const name =
    directFrameworkImport || generatedImport
      ? (imported.specifier.imported.name ?? imported.specifier.imported.value)
      : factory.callee.name;
  if (!(directFrameworkImport ? ALL_HANDLER_FACTORIES : handlerFactories(ctx)).has(name))
    return undefined;
  const nativeName = serverImportName(references, factory.callee, ON_REQUEST_SOURCES);
  const middleware =
    nativeName !== undefined &&
    (H3_V1_HANDLER_FACTORIES.includes(nativeName) ||
      H3_V2_HANDLER_FACTORIES.includes(nativeName)) &&
    (runtimeMajor(ctx, "h3") ?? 0) >= 2 &&
    (!ctx.project.runtimeGraph?.nuxtH3MayBeShimmed || imported?.source === "nitro/h3");
  return { argument: factory.arguments[0], endpoint: false, middleware };
}

function handlerFromFactory(ctx: RuleContext, program: AnyNode, factory: AnyNode): AnyNode {
  const argument = routeDefinition(ctx, program, factory)?.argument;
  if (argument?.type !== "ObjectExpression") return argument;
  // Object form: defineHandler({ handler }), defineValidatedHandler({ validate, handler }).
  return objectProperty(argument, "handler");
}

function objectProperty(object: AnyNode, name: string): AnyNode {
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index];
    if (unknownProperty(property)) return undefined;
    if (property.type === "Property" && staticPropertyName(property) === name)
      return property.kind === "init" ? property.value : undefined;
  }
}

function unknownProperty(property: AnyNode): boolean {
  return property.type === "SpreadElement" || (property.computed && !staticPropertyName(property));
}

// Route middleware runs before the handler, and before H3 or h3-route-tools validate the request.
function isGuardedByMiddleware(
  resolver: GuardResolver,
  module: ParsedModule,
  { argument, endpoint, middleware }: RouteDefinition,
): boolean {
  if (!middleware || argument?.type !== "ObjectExpression") return false;
  if (hasGuardMiddleware(resolver, module, argument)) return true;
  if (!endpoint || objectProperty(argument, "handler") || argument.properties.some(unknownProperty))
    return false;
  const operations = [...ENDPOINT_METHOD_KEYS].flatMap((method) => {
    const value = objectProperty(argument, method);
    return value ? [value] : [];
  });
  return (
    operations.length > 0 &&
    operations.every(
      (value: AnyNode) =>
        value.type === "ObjectExpression" &&
        (hasGuardMiddleware(resolver, module, value) ||
          isGuardedHandler(resolver, module, objectProperty(value, "handler"))),
    )
  );
}

function hasGuardMiddleware(resolver: GuardResolver, module: ParsedModule, options: AnyNode) {
  const middleware = objectProperty(options, "middleware");
  return (
    middleware?.type === "ArrayExpression" &&
    middleware.elements.some((layer: AnyNode) => isGuardLayer(resolver, module, layer, new Set()))
  );
}

// `requireAuth`, `onRequest(requireAdmin)`, `onRequest(async (event) => { ... })`, `authMiddleware()`,
// or a local const bound to one of them.
function isGuardLayer(
  resolver: GuardResolver,
  module: ParsedModule,
  layer: AnyNode,
  visited: Set<string>,
  allowReturn = true,
): boolean {
  if (["ArrowFunctionExpression", "FunctionExpression"].includes(layer?.type))
    return guardFunctionVerdict(resolver, { module, fn: layer }, allowReturn) !== null;
  const references = scriptReferences(module.program);
  if (layer?.type === "CallExpression") {
    const factory = serverImportName(references, layer.callee, GUARD_MIDDLEWARE_SOURCES);
    if (allowReturn && factory && GUARD_MIDDLEWARE_FACTORIES.has(factory))
      return !serverUtilExports(resolver).has(layer.callee.name);
    return (
      serverImportName(references, layer.callee, ON_REQUEST_SOURCES) === "onRequest" &&
      !serverUtilExports(resolver).has("onRequest") &&
      isGuardLayer(resolver, module, layer.arguments[0], visited, false)
    );
  }
  if (layer?.type !== "Identifier" || visited.has(layer.name)) return false;
  visited.add(layer.name);
  if (guardVerdict(resolver, module, layer.name, allowReturn) !== null) return true;
  return isGuardLayer(resolver, module, localConst(references, layer)?.init, visited, allowReturn);
}

function isGuardedHandler(resolver: GuardResolver, module: ParsedModule, handler: AnyNode) {
  if (handler?.type === "Identifier")
    return guardVerdict(resolver, module, handler.name, true) !== null;
  return isGuardedFunction(resolver, module, handler, { inlineSession: true });
}

// `route` marks a route handler rather than server middleware: it may be marked public, and a
// project helper that guards before running the route's code protects it.
function hasGuardOrPublicMarker(ctx: RuleContext, file: string, { route = false } = {}): boolean {
  try {
    const source = readProjectFile(ctx.fs, file);
    const parsed = parseScriptSync(file, source, { astType: "ts", range: true });
    if (parsed.errors.length) return false;
    if (route && isMarkedPublic(source, parsed.comments)) return true;
    const resolver = guardResolver(ctx);
    const module = { file, program: parsed.program };
    const declaration: AnyNode = parsed.program.body.find(
      (node) => node.type === "ExportDefaultDeclaration",
    );
    let factory = declaration?.declaration;
    const visited = new Set<string>();
    while (factory?.type === "Identifier") {
      if (visited.has(factory.name)) return false;
      visited.add(factory.name);
      const binding = parsed.program.body
        .filter((node) => node.type === "VariableDeclaration" && node.kind === "const")
        .flatMap((node: AnyNode) => node.declarations)
        .find((node: AnyNode) => node.id.type === "Identifier" && node.id.name === factory.name);
      factory = binding?.init;
    }
    const definition = routeDefinition(ctx, parsed.program, factory);
    if (definition && isGuardedByMiddleware(resolver, module, definition)) return true;
    const handler = handlerFromFactory(ctx, parsed.program, factory);
    if (handler?.type === "Identifier") return isGuardedHandler(resolver, module, handler);
    if (
      route &&
      handler === undefined &&
      factory?.type === "CallExpression" &&
      factory.callee.type === "Identifier"
    )
      return isGuardedRouteHelper(resolver, module, factory.callee.name);
    return isGuardedFunction(resolver, module, handler, { inlineSession: true });
  } catch {
    return false;
  }
}

// `export default adminRoute(async ({ orgId }) => ...)`: a project helper that returns a handler.
// Its parameters carry the route's own code, so it guards the route when the handler it returns
// awaits a guard before touching them, directly or inside one callback such as
// `withContext(event, async () => { await requireAdmin(event); return handler(...) })`.
function isGuardedRouteHelper(
  resolver: GuardResolver,
  module: ParsedModule,
  name: string,
): boolean {
  const helper = findGuardFunction(resolver, module, name);
  if (!helper?.fn.params || helper.fn.async || helper.fn.generator) return false;
  const params = helper.fn.params.map((param: AnyNode) =>
    param.type === "AssignmentPattern" ? param.left : param,
  );
  if (params.some((param: AnyNode) => param.type !== "Identifier")) return false;
  const names: string[] = params.map((param: AnyNode) => param.name);
  let returned = helper.fn.body;
  if (returned.type === "BlockStatement") {
    const last = returned.body.at(-1);
    const prefix = returned.body.slice(0, -1);
    if (last?.type !== "ReturnStatement" || containsReturn(prefix) || references(prefix, names))
      return false;
    returned = last.argument;
  }
  if (
    returned?.type !== "CallExpression" ||
    returned.callee.type !== "Identifier" ||
    hasFunctionBinding(helper.fn, returned.callee.name) ||
    references(returned.arguments.slice(1), names)
  )
    return false;
  const handler = handlerFromFactory(resolver.ctx, helper.module.program, returned);
  if (!["ArrowFunctionExpression", "FunctionExpression"].includes(handler?.type)) return false;
  const event = handler.params[0];
  if (event?.type !== "Identifier" || hasHandlerBinding(handler, event.name)) return false;
  const guardsFirst = (fn: AnyNode, enclosing: AnyNode[]): boolean => {
    if (fn.body.type !== "BlockStatement") return false;
    const index = guardStatement(resolver, helper.module, fn, event.name, enclosing);
    return index >= 0 && !references(fn.body.body.slice(0, index + 1), names);
  };
  if (guardsFirst(handler, [helper.fn])) return true;
  let body = handler.body;
  if (body.type === "BlockStatement") {
    if (body.body.length !== 1 || body.body[0].type !== "ReturnStatement") return false;
    body = body.body[0].argument;
  }
  if (body?.type === "AwaitExpression") body = body.argument;
  if (
    body?.type !== "CallExpression" ||
    body.callee.type !== "Identifier" ||
    [helper.fn, handler].some((fn) => hasFunctionBinding(fn, body.callee.name)) ||
    body.arguments.some((argument: AnyNode) => argument.type === "SpreadElement")
  )
    return false;
  const callbacks = body.arguments.filter((argument: AnyNode) =>
    ["ArrowFunctionExpression", "FunctionExpression"].includes(argument.type),
  );
  return (
    callbacks.length === 1 &&
    body.arguments.every(
      (argument: AnyNode) => argument === callbacks[0] || !references(argument, names),
    ) &&
    !hasFunctionBinding(callbacks[0], event.name) &&
    guardsFirst(callbacks[0], [handler, helper.fn]) &&
    returnsWrapperCallback(
      resolver,
      helper.module,
      body.callee.name,
      body.arguments.indexOf(callbacks[0]),
    )
  );
}

function containsReturn(node: AnyNode): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(containsReturn);
  if (node.type === "ReturnStatement") return true;
  if (["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node.type))
    return false;
  return Object.entries(node).some(([key, value]) => key !== "parent" && containsReturn(value));
}

function returnsWrapperCallback(
  resolver: GuardResolver,
  module: ParsedModule,
  name: string,
  index: number,
): boolean {
  const wrapper = findGuardFunction(resolver, module, name)?.fn;
  if (
    !wrapper ||
    wrapper.generator ||
    wrapper.params.some((param: AnyNode) => param.type !== "Identifier")
  )
    return false;
  const action = wrapper.params[index]?.name;
  if (!action || hasHandlerBinding(wrapper, action)) return false;
  const returnsAction = (node: AnyNode): boolean => {
    if (node?.type === "BlockStatement") {
      const prefix = node.body.slice(0, -1);
      const last = node.body.at(-1);
      if (containsReturn(prefix) || references(prefix, [action])) return false;
      if (last?.type === "TryStatement" && !last.handler && last.finalizer)
        return (
          !containsReturn(last.finalizer) &&
          !references(last.finalizer, [action]) &&
          returnsAction(last.block)
        );
      if (last?.type !== "ReturnStatement") return false;
      node = last.argument;
    }
    if (node?.type === "AwaitExpression") node = node.argument;
    return (
      node?.type === "CallExpression" &&
      !node.optional &&
      node.callee.type === "Identifier" &&
      node.callee.name === action
    );
  };
  return returnsAction(wrapper.body);
}

function references(node: AnyNode, names: string[]): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((item) => references(item, names));
  if (node.type === "Identifier") return names.includes(node.name);
  if (node.type === "MemberExpression" && !node.computed) return references(node.object, names);
  if (node.type === "Property" && !node.computed) return references(node.value, names);
  return Object.entries(node).some(
    ([key, value]) =>
      key !== "parent" && value && typeof value === "object" && references(value, names),
  );
}

// `inlineSession` is for route handlers only: an app helper's exit just returns to its caller.
function isGuardedFunction(
  resolver: GuardResolver,
  module: ParsedModule,
  fn: AnyNode,
  { inlineSession = false, allowReturn = true } = {},
): boolean {
  if (!["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(fn?.type))
    return false;
  const event = fn.params[0];
  return (
    event?.type === "Identifier" &&
    guardStatement(resolver, module, fn, event.name, [], inlineSession, allowReturn) >= 0
  );
}

// The index of the statement in fn's body that guards with `event` before any control flow, or -1.
function guardStatement(
  resolver: GuardResolver,
  module: ParsedModule,
  fn: AnyNode,
  event: string,
  enclosing: AnyNode[] = [],
  inlineSession = false,
  allowReturn = true,
): number {
  const isGuard = (expression: AnyNode, mustSettle: boolean): boolean => {
    const awaited = expression?.type === "AwaitExpression";
    if (awaited) expression = expression.argument;
    if (
      expression?.type !== "CallExpression" ||
      expression.callee.type !== "Identifier" ||
      expression.arguments[0]?.type !== "Identifier" ||
      expression.arguments[0].name !== event
    )
      return false;
    // A declaration in the handler can shadow an imported or auto-imported guard.
    // Conservatively reject the call when the handler contains any same-named binding.
    if ([fn, ...enclosing].some((scope) => hasFunctionBinding(scope, expression.callee.name)))
      return false;
    const verdict = guardVerdict(
      resolver,
      module,
      expression.callee.name,
      !mustSettle && allowReturn,
    );
    return verdict !== null && (!mustSettle || awaited || verdict.sync);
  };
  // The user bindings (`const { user } = ...`) and whole-session bindings (`const session = ...`) a session read declares.
  const sessionRead = (declarator: AnyNode) => {
    let read = declarator.init;
    if (read?.type === "AwaitExpression") read = read.argument;
    if (
      read?.type !== "CallExpression" ||
      read.callee.type !== "Identifier" ||
      !CALLER_READER.test(read.callee.name) ||
      read.arguments[0]?.type !== "Identifier" ||
      read.arguments[0].name !== event ||
      !read.arguments.every(isPure) ||
      [fn, ...enclosing].some((scope) => hasFunctionBinding(scope, read.callee.name))
    )
      return null;
    if (declarator.id.type === "Identifier") return { users: [], sessions: [declarator.id.name] };
    if (declarator.id.type !== "ObjectPattern") return { users: [], sessions: [] };
    const users = declarator.id.properties.flatMap((property: AnyNode) =>
      property.type === "Property" &&
      !property.computed &&
      SESSION_USER_FIELD.test(property.key.name ?? property.key.value) &&
      property.value.type === "Identifier"
        ? [property.value.name]
        : [],
    );
    return { users, sessions: [] };
  };
  const isExit = (statement: AnyNode, allowReturn: boolean): boolean => {
    const throwing = statement?.type === "ThrowStatement";
    if (
      !throwing &&
      (!allowReturn || statement?.type !== "ReturnStatement" || returnsEmpty(statement))
    )
      return false;
    const value = statement.argument;
    if (isPure(value)) return true;
    if (
      !throwing &&
      value.type === "NewExpression" &&
      value.callee.type === "Identifier" &&
      value.callee.name === "Response" &&
      value.arguments.every(isPure) &&
      !scriptReferences(module.program).get(value.callee)?.resolved
    )
      return true;
    const call = value.type === "AwaitExpression" ? value.argument : value;
    if (call.type !== "CallExpression" || !call.arguments.every(isPure)) return false;
    const name = call.callee.type === "Identifier" ? call.callee.name : null;
    return (
      name !== null &&
      (throwing ? name === "createError" : ["sendRedirect", "navigateTo"].includes(name)) &&
      ![fn, ...enclosing].some((scope) => hasFunctionBinding(scope, name))
    );
  };
  const exits = (node: AnyNode, allowReturn: boolean): boolean => {
    const statements = node.type === "BlockStatement" ? node.body : [node];
    if (!isExit(statements.at(-1), allowReturn)) return false;
    return statements
      .slice(0, -1)
      .every(
        (statement: AnyNode) =>
          statement.type === "EmptyStatement" ||
          (statement.type === "VariableDeclaration" &&
            statement.declarations.every(
              (item: AnyNode) => item.id.type === "Identifier" && isPure(item.init),
            )),
      );
  };
  const identity: SessionIdentity = { users: new Set(), sessions: new Set() };
  // A request can already have written something by the time an inline check rejects it.
  let effects = false;
  if (fn.body.type !== "BlockStatement") return isGuard(fn.body, false) ? 0 : -1;
  for (const [index, statement] of fn.body.body.entries()) {
    if (statement.type === "ReturnStatement")
      return isGuard(statement.argument, false) ? index : -1;
    if (statement.type === "ExpressionStatement") {
      if (isGuard(statement.expression, true)) return index;
      effects = true;
    } else if (statement.type === "VariableDeclaration") {
      if (statement.declarations.some((item: AnyNode) => isGuard(item.init, true))) return index;
      for (const declarator of statement.declarations) {
        const read = sessionRead(declarator);
        for (const name of read?.users ?? []) identity.users.add(name);
        for (const name of read?.sessions ?? []) identity.sessions.add(name);
        if ((!read && !isPure(declarator.init)) || !isPureBinding(declarator.id)) effects = true;
      }
    } else if (statement.type === "IfStatement" && !statement.alternate) {
      if (
        inlineSession &&
        !effects &&
        exits(statement.consequent, allowReturn) &&
        isMissingSessionUser(statement.test, identity)
      )
        return index;
      if (
        !exits(statement.consequent, false) ||
        (!isPure(statement.test) && !readsConfigFlag(statement.test))
      )
        return -1;
    } else if (statement.type !== "EmptyStatement") {
      // Stop before control flow that could bypass or catch a later guard.
      return -1;
    }
  }
  return -1;
}

function guardVerdict(
  resolver: GuardResolver,
  module: ParsedModule,
  name: string,
  allowReturn = false,
): GuardVerdict | null {
  const key = `${module.file}\0${name}\0${allowReturn}`;
  if (resolver.verdicts.has(key)) return resolver.verdicts.get(key)!;
  resolver.verdicts.set(key, null);
  const guard = findGuardFunction(resolver, module, name);
  const proven = guard ? guardFunctionVerdict(resolver, guard, allowReturn) : null;
  const verdict = proven ?? (isKnownGuard(resolver, module, name) ? { sync: false } : null);
  resolver.verdicts.set(key, verdict);
  return verdict;
}

function isKnownGuard(resolver: GuardResolver, module: ParsedModule, name: string): boolean {
  const configured = resolver.configured.has(name);
  for (const statement of module.program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    const specifier = statement.specifiers.find((item: AnyNode) => item.local.name === name);
    if (!specifier) continue;
    if (
      statement.importKind === "type" ||
      specifier.importKind === "type" ||
      specifier.type === "ImportNamespaceSpecifier"
    )
      return false;
    if (configured) return true;
    if (specifier.type !== "ImportSpecifier") return false;
    const imported = specifier.imported.name ?? specifier.imported.value;
    if (statement.source.value === "@vite-hub/auth/server") return imported === "requireAuth";
    return (
      statement.source.value === "#imports" &&
      BUILT_IN_GUARDS.has(imported) &&
      !serverUtilExports(resolver).has(imported)
    );
  }
  return (
    configured ||
    (BUILT_IN_GUARDS.has(name) &&
      localFunction(module, name) === undefined &&
      !serverUtilExports(resolver).has(name))
  );
}

// Evidence that an app function is a guard: it takes the event, throws a 401 or 403 HTTP error on
// a failing branch (or first awaits another guard), and never answers with a missing identity.
function guardFunctionVerdict(
  resolver: GuardResolver,
  guard: GuardFunction,
  allowReturn: boolean,
): GuardVerdict | null {
  const { module, fn } = guard;
  if (fn.type === "CallExpression")
    return isGuardLayer(resolver, module, fn, new Set(), false) ? { sync: false } : null;
  if (fn.generator || fn.params[0]?.type !== "Identifier") return null;
  if (fn.body.type !== "BlockStatement")
    return isGuardedFunction(resolver, module, fn, { allowReturn }) ? { sync: false } : null;
  if (returnsEmpty(fn.body))
    return isGuardedFunction(resolver, module, fn, { allowReturn }) ? { sync: false } : null;
  if (throwsAuthError(fn.body.body) || rejectsWrongRuntimeCredential(guard))
    return { sync: !fn.async };
  return isGuardedFunction(resolver, module, fn, { inlineSession: true, allowReturn })
    ? { sync: false }
    : null;
}

function rejectsWrongRuntimeCredential({ module, fn }: GuardFunction): boolean {
  if (fn.generator) return false;
  const statements: AnyNode[] = fn.body.body;
  const declarations = new Set<AnyNode>();
  const required = new Set<string>();
  const isRuntimeConfig = (references: ScriptReferences, node: AnyNode): boolean =>
    isCurrentRequest(node, fn.params[0].name) &&
    serverImportName(references, node.callee, ["#imports", "#app", "nuxt/app"]) ===
      "useRuntimeConfig";
  const isPrivateKey = (key: string) => key !== "" && key !== "app" && key !== "public";
  const isPrivateConfig = (references: ScriptReferences, node: AnyNode): boolean => {
    const declaration = localConst(references, node);
    if (!declarations.has(declaration)) return false;
    const { id, init } = declaration;
    if (id.type === "ObjectPattern") {
      return (
        isRuntimeConfig(references, init) &&
        id.properties.some(
          (entry: AnyNode) =>
            entry.type === "Property" &&
            entry.value.type === "Identifier" &&
            entry.value.name === node.name &&
            isPrivateKey(staticPropertyName(entry)),
        )
      );
    }
    if (init?.type !== "MemberExpression" || !isPrivateKey(staticPropertyName(init))) return false;
    if (isRuntimeConfig(references, init.object)) return true;
    const config = localConst(references, init.object);
    return (
      declarations.has(config) &&
      config.id.type === "Identifier" &&
      config.start < declaration.start &&
      isRuntimeConfig(references, config.init) &&
      references.get(init.object)?.resolved?.references.filter((ref) => ref.isRead()).length === 1
    );
  };
  const isRequestCredential = (references: ScriptReferences, node: AnyNode): boolean => {
    const declaration = localConst(references, node);
    if (declarations.has(declaration) && declaration.id.type === "Identifier")
      node = declaration.init;
    if (node?.type !== "CallExpression" || node.arguments.length !== 2) return false;
    const [event, field] = node.arguments;
    const eventBinding = references.get(event)?.resolved;
    if (
      eventBinding?.defs[0]?.name !== fn.params[0] ||
      eventBinding?.references.some((ref) => ref.isWrite())
    )
      return false;
    if (field.type !== "Literal" || typeof field.value !== "string") return false;
    const name = serverImportName(references, node.callee, ["h3", "#imports"]);
    return (
      name === "getCookie" ||
      ((name === "getRequestHeader" || name === "getHeader") && CALLER_HEADER.test(field.value))
    );
  };
  for (const statement of statements) {
    if (statement.type === "VariableDeclaration") {
      if (statement.kind === "const") {
        for (const declaration of statement.declarations) declarations.add(declaration);
      }
      continue;
    }
    if (statement.type === "EmptyStatement") continue;
    if (statement.type !== "IfStatement" || statement.alternate) return false;
    const branch = statement.consequent;
    const failure =
      branch.type === "BlockStatement" && branch.body.length === 1 ? branch.body[0] : branch;
    if (failure.type !== "ThrowStatement") return false;
    const test = statement.test;
    if (test.type === "UnaryExpression" && test.operator === "!") {
      const references = scriptReferences(module.program);
      if (isPrivateConfig(references, test.argument)) required.add(test.argument.name);
    } else if (
      test.type === "BinaryExpression" &&
      test.operator === "!==" &&
      isAuthHttpError(failure.argument)
    ) {
      const references = scriptReferences(module.program);
      const matches = (credential: AnyNode, secret: AnyNode) =>
        secret.type === "Identifier" &&
        required.has(secret.name) &&
        isRequestCredential(references, credential);
      if (matches(test.left, test.right) || matches(test.right, test.left)) return true;
    }
  }
  return false;
}

function throwsAuthError(statements: AnyNode[]): boolean {
  for (let index = 0; index < statements.length; index++) {
    const statement = statements[index];
    if (statement?.type === "ThrowStatement" && isAuthHttpError(statement.argument)) return true;
    if (statement?.type === "BlockStatement" && throwsAuthError(statement.body)) return true;
    if (statement?.type !== "IfStatement") continue;
    if (isMissingIdentityCondition(statement.test)) {
      if (throwsAuthError([statement.consequent])) return true;
      continue;
    }
    // Common proven-identity shape: `if (who) return who; throw 401`.
    // The return establishes identity on the truthy branch, while the following
    // auth throw rejects the only path that can continue without it.
    if (
      containsIdentityReturn(statement.consequent) &&
      throwsAuthError(statements.slice(index + 1))
    )
      return true;
  }
  return false;
}

// An early return only proves authentication when it returns the identity being
// checked. Arbitrary truthy values (for example `{ public: true }`) must not
// suppress the route diagnostic.
function containsIdentityReturn(node: AnyNode): boolean {
  if (!node || typeof node !== "object") return false;
  if (node.type === "ReturnStatement") return mentionsIdentity(node.argument);
  if (["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type))
    return false;
  return Object.entries(node).some(
    ([key, value]) =>
      key !== "parent" && value && typeof value === "object" && containsIdentityReturn(value),
  );
}

const SESSION_USER_FIELD = /^(?:user|userId|identity)$/;

interface SessionIdentity {
  /** Bindings that hold the session's user, such as `user` in `const { user } = await getUserSession(event)`. */
  users: Set<string>;
  /** Bindings that hold the whole session, such as `session` in `const session = await getUserSession(event)`. */
  sessions: Set<string>;
}

// `!user`, `user == null`, or a disjunction whose operands all read only the session's user, such
// as `!user || user.role !== "admin"`. Each form is true whenever the session has no user; a strict
// `user === null` is not, because a session without a user leaves it undefined.
function isMissingSessionUser(node: AnyNode, identity: SessionIdentity): boolean {
  if (node?.type === "LogicalExpression" && node.operator === "||") {
    const operands = disjuncts(node);
    return (
      operands.some((operand) => isMissingSessionUser(operand, identity)) &&
      operands.every((operand) => readsOnlySessionUser(operand, identity))
    );
  }
  if (node?.type === "UnaryExpression" && node.operator === "!")
    return isSessionUser(node.argument, identity);
  if (node?.type !== "BinaryExpression" || node.operator !== "==") return false;
  const isNullish = (value: AnyNode) =>
    (value?.type === "Literal" && value.value === null) ||
    (value?.type === "Identifier" && value.name === "undefined");
  return (
    (isNullish(node.right) && isSessionUser(node.left, identity)) ||
    (isNullish(node.left) && isSessionUser(node.right, identity))
  );
}

function disjuncts(node: AnyNode): AnyNode[] {
  return node?.type === "LogicalExpression" && node.operator === "||"
    ? [...disjuncts(node.left), ...disjuncts(node.right)]
    : [node];
}

function isSessionUser(node: AnyNode, identity: SessionIdentity): boolean {
  if (node?.type === "ChainExpression") return isSessionUser(node.expression, identity);
  if (node?.type === "Identifier") return identity.users.has(node.name);
  return (
    node?.type === "MemberExpression" &&
    node.object.type === "Identifier" &&
    identity.sessions.has(node.object.name) &&
    SESSION_USER_FIELD.test(staticPropertyName(node) ?? "")
  );
}

function readsOnlySessionUser(node: AnyNode, identity: SessionIdentity): boolean {
  if (isSessionUser(node, identity)) return true;
  switch (node?.type) {
    case "Literal":
      return true;
    case "ChainExpression":
      return readsOnlySessionUser(node.expression, identity);
    case "MemberExpression":
      return (
        readsOnlySessionUser(node.object, identity) &&
        (!node.computed || readsOnlySessionUser(node.property, identity))
      );
    case "UnaryExpression":
      return node.operator !== "delete" && readsOnlySessionUser(node.argument, identity);
    case "BinaryExpression":
    case "LogicalExpression":
      return [node.left, node.right].every((part) => readsOnlySessionUser(part, identity));
    default:
      return false;
  }
}

function isPureBinding(node: AnyNode): boolean {
  switch (node?.type) {
    case "Identifier":
      return true;
    case "ObjectPattern":
      return node.properties.every((property: AnyNode) =>
        property.type === "RestElement"
          ? isPureBinding(property.argument)
          : (!property.computed || isPure(property.key)) && isPureBinding(property.value),
      );
    case "ArrayPattern":
      return node.elements.every((element: AnyNode) => !element || isPureBinding(element));
    case "RestElement":
      return isPureBinding(node.argument);
    case "AssignmentPattern":
      return isPureBinding(node.left) && isPure(node.right);
    default:
      return false;
  }
}

function readsConfigFlag(node: AnyNode): boolean {
  if (node.type === "UnaryExpression" && node.operator === "!") node = node.argument;
  if (node.type !== "MemberExpression" || node.computed) return false;
  const call = node.object;
  return (
    call.type === "CallExpression" &&
    call.arguments.length === 0 &&
    call.callee.type === "MemberExpression" &&
    !call.callee.computed &&
    call.callee.object.type === "Identifier" &&
    call.callee.property.name === "config"
  );
}

// Values whose evaluation cannot write anything, so a declaration of one is not an earlier effect.
function isPure(node: AnyNode): boolean {
  switch (node?.type) {
    case undefined:
    case "Literal":
    case "Identifier":
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return true;
    case "TemplateLiteral":
      return node.expressions.every(isPure);
    case "ArrayExpression":
      return node.elements.every(isPure);
    case "ObjectExpression":
      return node.properties.every(
        (property: AnyNode) =>
          property.type === "Property" &&
          (!property.computed || isPure(property.key)) &&
          isPure(property.value),
      );
    case "MemberExpression":
      return isPure(node.object) && (!node.computed || isPure(node.property));
    case "ChainExpression":
      return isPure(node.expression);
    case "UnaryExpression":
      return node.operator !== "delete" && isPure(node.argument);
    case "BinaryExpression":
    case "LogicalExpression":
      return isPure(node.left) && isPure(node.right);
    case "ConditionalExpression":
      return isPure(node.test) && isPure(node.consequent) && isPure(node.alternate);
    default:
      return false;
  }
}

function isMissingIdentityCondition(node: AnyNode): boolean {
  if (!node || typeof node !== "object") return false;
  // `!user || user.role !== "admin"` still fails whenever the identity is missing.
  if (node.type === "LogicalExpression")
    return (
      node.operator === "||" &&
      (isMissingIdentityCondition(node.left) || isMissingIdentityCondition(node.right))
    );
  if (node.type === "UnaryExpression" && node.operator === "!")
    return isIdentityRead(node.argument);
  if (node.type === "BinaryExpression") {
    const left = node.left;
    const right = node.right;
    const isNullish = (value: AnyNode) =>
      (value?.type === "Literal" && value.value === null) ||
      (value?.type === "Identifier" && value.name === "undefined");
    if (isNullish(left) || isNullish(right))
      return (
        ["===", "=="].includes(node.operator) && isIdentityRead(isNullish(left) ? right : left)
      );
    const isExpectedSecret = (value: AnyNode) =>
      value?.type === "Literal" && typeof value.value === "string" && value.value.length > 0;
    return (
      (node.operator === "!==" || node.operator === "!=") &&
      ((isCredentialRead(left) && isExpectedSecret(right)) ||
        (isCredentialRead(right) && isExpectedSecret(left)))
    );
  }
  return false;
}

function isIdentityRead(node: AnyNode): boolean {
  if (isCredentialRead(node)) return true;
  const identity = /^(?:user|users|identity|who|session|auth)$/i;
  if (node?.type === "ChainExpression") return isIdentityRead(node.expression);
  if (node?.type === "Identifier") return identity.test(node.name);
  if (node?.type === "MemberExpression")
    return identity.test(staticPropertyName(node)) || isIdentityRead(node.object);
  return false;
}

function mentionsIdentity(node: AnyNode): boolean {
  if (!node || typeof node !== "object") return false;
  if (node.type === "Identifier")
    return /^(?:user|users|identity|who|session|auth)$/i.test(node.name);
  return Object.entries(node).some(
    ([key, value]) =>
      key !== "parent" && value && typeof value === "object" && mentionsIdentity(value),
  );
}

function isCredentialRead(node: AnyNode): boolean {
  if (node?.type === "ChainExpression") return isCredentialRead(node.expression);
  if (node?.type === "Identifier") return CREDENTIAL_NAME.test(node.name);
  if (node?.type === "MemberExpression") return CREDENTIAL_NAME.test(staticPropertyName(node));
  if (node?.type !== "CallExpression") return false;
  const { callee, arguments: args } = node;
  if (callee.type === "Identifier") {
    return (
      /^(?:getCookie|getToken)$/i.test(callee.name) ||
      (/^(?:getHeader|getRequestHeader)$/i.test(callee.name) &&
        args[1]?.type === "Literal" &&
        CALLER_HEADER.test(args[1].value))
    );
  }
  return (
    callee.type === "MemberExpression" &&
    staticPropertyName(callee) === "get" &&
    callee.object.type === "MemberExpression" &&
    staticPropertyName(callee.object) === "headers" &&
    args[0]?.type === "Literal" &&
    CALLER_HEADER.test(args[0].value)
  );
}

function hasFunctionBinding(fn: AnyNode, name: string): boolean {
  return (
    fn.id?.name === name ||
    fn.params.some((param: AnyNode) => bindsName(param, name)) ||
    hasHandlerBinding(fn, name)
  );
}

function hasHandlerBinding(fn: AnyNode, name: string): boolean {
  const visit = (node: AnyNode): boolean => {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray(node)) return node.some(visit);
    if (node.type === "VariableDeclarator" && bindsName(node.id, name)) return true;
    if (["FunctionDeclaration", "ClassDeclaration"].includes(node.type) && node.id?.name === name)
      return true;
    if (node.type === "CatchClause" && bindsName(node.param, name)) return true;
    if (
      ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type)
    )
      return (
        node.params?.some((param: AnyNode) => bindsName(param, name)) ||
        (node.body && visit(node.body))
      );
    if (node.type === "BlockStatement" || node.type === "Program") return node.body.some(visit);
    return Object.entries(node).some(
      ([key, value]) => key !== "parent" && value && typeof value === "object" && visit(value),
    );
  };
  return visit(fn.body);
}

function isAuthHttpError(node: AnyNode): boolean {
  const isAuthStatus = (value: AnyNode) =>
    value?.type === "Literal" && (value.value === 401 || value.value === 403);
  const hasAuthStatus = (argument: AnyNode) =>
    argument?.type === "ObjectExpression" &&
    argument.properties.some(
      (property: AnyNode) =>
        property.type === "Property" &&
        !property.computed &&
        ["status", "statusCode"].includes(property.key.name ?? property.key.value) &&
        isAuthStatus(property.value),
    );
  if (node?.type === "NewExpression" && node.callee.type === "Identifier")
    return (
      ["HTTPError", "H3Error"].includes(node.callee.name) && node.arguments.some(hasAuthStatus)
    );
  if (node?.type !== "CallExpression") return false;
  if (node.callee.type === "Identifier")
    return node.callee.name === "createError" && hasAuthStatus(node.arguments[0]);
  return (
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    node.callee.object.type === "Identifier" &&
    node.callee.object.name === "HTTPError" &&
    node.callee.property.name === "status" &&
    isAuthStatus(node.arguments[0])
  );
}

function returnsEmpty(node: AnyNode): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(returnsEmpty);
  if (
    [
      "FunctionDeclaration",
      "FunctionExpression",
      "ArrowFunctionExpression",
      "ClassDeclaration",
      "ClassExpression",
    ].includes(node.type)
  )
    return false;
  if (node.type === "ReturnStatement") {
    const value = node.argument;
    return (
      !value ||
      (value.type === "Literal" && (value.value === null || value.value === false)) ||
      (value.type === "Identifier" && value.name === "undefined")
    );
  }
  return Object.entries(node).some(
    ([key, value]) => key !== "parent" && value && typeof value === "object" && returnsEmpty(value),
  );
}

function parseModule(resolver: GuardResolver, file: string): ParsedModule | null {
  if (resolver.modules.has(file)) return resolver.modules.get(file)!;
  let module: ParsedModule | null = null;
  try {
    const parsed = parseScriptSync(file, readProjectFile(resolver.ctx.fs, file), {
      astType: "ts",
      range: true,
    });
    if (!parsed.errors.length) module = { file, program: parsed.program };
  } catch {
    module = null;
  }
  resolver.modules.set(file, module);
  return module;
}

function findGuardFunction(
  resolver: GuardResolver,
  module: ParsedModule,
  name: string,
): GuardFunction | undefined {
  const local = localFunction(module, name);
  if (local !== undefined) return local ?? undefined;
  for (const statement of module.program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const specifier = statement.specifiers.find((item: AnyNode) => item.local.name === name);
    if (!specifier) continue;
    if (specifier.type === "ImportNamespaceSpecifier" || specifier.importKind === "type")
      return undefined;
    const exportName =
      specifier.type === "ImportDefaultSpecifier"
        ? "default"
        : (specifier.imported.name ?? specifier.imported.value);
    if (statement.source.value === "#imports") {
      const candidates = serverUtilExports(resolver).get(exportName) ?? [];
      return candidates.length === 1 ? candidates[0] : undefined;
    }
    const target = resolveProjectModule(resolver.ctx, module.file, statement.source.value);
    const imported = target ? parseModule(resolver, target) : null;
    if (!imported) return undefined;
    return exportedFunction(resolver, imported, exportName, new Set());
  }
  // Unbound: Nitro auto-imports server utils, so accept one unambiguous exported definition.
  const candidates = serverUtilExports(resolver).get(name) ?? [];
  return candidates.length === 1 ? candidates[0] : undefined;
}

// undefined when the module does not bind the name, null when it binds something else.
function localFunction(
  module: ParsedModule,
  name: string,
  statements: AnyNode[] = module.program.body,
): GuardFunction | null | undefined {
  for (let statement of statements) {
    if (statement.type === "ExportNamedDeclaration" && statement.declaration)
      statement = statement.declaration;
    if (statement.type === "FunctionDeclaration" && statement.id?.name === name)
      return statement.body ? { module, fn: statement } : null;
    if (statement.type === "ClassDeclaration" && statement.id?.name === name) return null;
    if (statement.type !== "VariableDeclaration") continue;
    for (const declarator of statement.declarations) {
      if (!bindsName(declarator.id, name)) continue;
      const fn = declarator.init;
      const wrapper =
        fn?.type === "CallExpression" &&
        serverImportName(scriptReferences(module.program), fn.callee, ON_REQUEST_SOURCES) ===
          "onRequest";
      return statement.kind === "const" &&
        declarator.id.type === "Identifier" &&
        (wrapper || ["ArrowFunctionExpression", "FunctionExpression"].includes(fn?.type))
        ? { module, fn }
        : null;
    }
  }
  return undefined;
}

function exportedFunction(
  resolver: GuardResolver,
  module: ParsedModule,
  name: string,
  visited: Set<string>,
): GuardFunction | undefined {
  const key = `${module.file}\0${name}`;
  if (visited.has(key)) return undefined;
  visited.add(key);
  for (const statement of module.program.body) {
    if (name === "default" && statement.type === "ExportDefaultDeclaration") {
      const value = statement.declaration;
      if (
        ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
          value.type,
        )
      )
        return value.body ? { module, fn: value } : undefined;
      return value.type === "Identifier"
        ? (localFunction(module, value.name) ?? undefined)
        : undefined;
    }
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    if (statement.declaration) {
      const local = localFunction(module, name, [statement]);
      if (local) return { module, fn: local.fn };
      continue;
    }
    const specifier = statement.specifiers.find(
      (item: AnyNode) =>
        item.exportKind !== "type" && (item.exported.name ?? item.exported.value) === name,
    );
    if (!specifier) continue;
    const local = specifier.local.name ?? specifier.local.value;
    if (!statement.source) return findGuardFunction(resolver, module, local);
    const target = resolveProjectModule(resolver.ctx, module.file, statement.source.value);
    const reexported = target ? parseModule(resolver, target) : null;
    return reexported ? exportedFunction(resolver, reexported, local, visited) : undefined;
  }
  return undefined;
}

function serverUtilExports(resolver: GuardResolver): Map<string, GuardFunction[]> {
  if (resolver.autoImports) return resolver.autoImports;
  const { ctx } = resolver;
  const exports = new Map<string, GuardFunction[]>();
  const directories = new Set([
    resolve(ctx.project.root, "server/utils"),
    ...(ctx.project.nuxt?.layers ?? []).map((layer) =>
      resolve(ctx.project.root, layer.serverDir ?? join(layer.root, "server"), "utils"),
    ),
  ]);
  for (const directory of directories) {
    for (const entry of ctx.fs.readDirRecursive(directory) ?? []) {
      const file = resolve(directory, entry);
      if (!/\.[cm]?[jt]s$/.test(file) || /\.d\.[cm]?ts$/.test(file)) continue;
      const module = parseModule(resolver, file);
      if (!module) continue;
      for (const statement of module.program.body) {
        if (statement.type !== "ExportNamedDeclaration" || !statement.declaration) continue;
        const declaration = statement.declaration;
        const names =
          declaration.type === "FunctionDeclaration"
            ? [declaration.id?.name]
            : declaration.type === "VariableDeclaration"
              ? declaration.declarations.map((item: AnyNode) => item.id.name)
              : [];
        for (const name of names) {
          const fn = name && localFunction(module, name);
          if (!fn) continue;
          exports.set(name, [...(exports.get(name) ?? []), fn]);
        }
      }
    }
  }
  resolver.autoImports = exports;
  return exports;
}

function resolveProjectModule(ctx: RuleContext, file: string, source: string): string | undefined {
  const layer = [...ctx.project.nuxt!.layers]
    .filter((layer) => {
      const root = resolve(ctx.project.root, layer.root);
      return root !== ctx.project.root && file.startsWith(`${root}/`);
    })
    .sort((a, b) => b.root.length - a.root.length)[0];
  const aliases: Record<string, string> = {
    "~~": ctx.project.root,
    "@@": ctx.project.root,
    "~": ctx.project.nuxt!.appDir,
    "@": ctx.project.nuxt!.appDir,
    ...(ctx.project.nuxt?.manifest?.isCurrent ? ctx.project.nuxt.manifest.aliases : {}),
    ...(layer && ctx.project.nuxt!.localLayerAliases === true
      ? {
          "~~": resolve(ctx.project.root, layer.root),
          "@@": resolve(ctx.project.root, layer.root),
          "~": resolve(ctx.project.root, layer.srcDir ?? layer.root),
          "@": resolve(ctx.project.root, layer.srcDir ?? layer.root),
        }
      : {}),
  };
  const alias = Object.keys(aliases)
    .sort((a, b) => b.length - a.length)
    .find((key) => source === key || source.startsWith(`${key}/`));
  const base = source.startsWith(".")
    ? resolve(dirname(file), source)
    : alias
      ? resolve(ctx.project.root, aliases[alias]!, source.slice(alias.length + 1))
      : undefined;
  if (!base) return undefined;
  const candidates = extname(base)
    ? [base]
    : [
        ...["ts", "js", "mts", "mjs", "cts", "cjs"].map((extension) => `${base}.${extension}`),
        ...["ts", "js", "mts", "mjs", "cts", "cjs"].map((extension) =>
          resolve(base, `index.${extension}`),
        ),
      ];
  return candidates.find((candidate) => ctx.fs.exists(candidate));
}

function readProjectFile(fs: RuleFileSystem, file: string): string {
  return fs.readText(file) ?? "";
}
