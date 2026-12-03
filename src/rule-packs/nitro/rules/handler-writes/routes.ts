import { join, resolve } from "pathe";
import { createRouter } from "radix3";
import type { RuleContext } from "../../../../core/index.js";
import { resolvedRouteRulesForPath } from "../../../../core/internal/route-rules.js";
import {
  hasCustomScanIgnore,
  hasUnresolvedNitroConfig,
  nitroFileRoutePath,
  nitroRouteFile,
  nitroServerDirs,
  runtimeMajor,
} from "../server-layout.js";
import { readStaticConfigOptions } from "../nitro-static-config.js";

export interface RouteHandler {
  file: string;
  method?: string;
  env?: string;
  catchAll?: boolean;
}

type AddRoute = (route: string, handler: RouteHandler) => void;
type ResolvedServerHandlers = NonNullable<
  NonNullable<NonNullable<RuleContext["project"]["nuxt"]>["manifest"]>["resolvedServerHandlers"]
>;

const ROUTE_SUFFIX =
  /(?:\.(connect|delete|get|head|options|patch|post|put|query|trace))?(?:\.(dev|prod|prerender))?\.[^./]+$/;
// Config options that register handlers or move the server directories.
const ROUTE_OPTIONS = new Set([
  "handlers",
  "devHandlers",
  "serverHandlers",
  "devServerHandlers",
  "routes",
  "modules",
  "baseURL",
  "scanDirs",
  "scanSuffixes",
  "middlewareDir",
  "apiDir",
  "routesDir",
]);

/** The one handler that serves `method` on `pathname`, or undefined when Doctor cannot tell. */
export function handlersForRequest(
  ctx: RuleContext,
  pathname: string,
  method: string,
): RouteHandler[] | undefined {
  const router = routeHandlerRouter(ctx);
  if (!router) return undefined;
  if (router.resolved) {
    const rules = resolvedRouteRulesForPath(ctx.project, pathname);
    if (!rules || rules.proxy || rules.redirect) return undefined;
  }
  const match = router.routes.lookup(pathname);
  if (!match) return undefined;
  const { handlers } = match;
  // h3 prefers a handler registered for the method over one that serves every method.
  const exact = handlers.filter((handler) => handler.method === method);
  const selected = exact.length ? exact : handlers.filter((handler) => !handler.method);
  if (selected.length !== 1 || handlers.some((handler) => handler.env || handler.catchAll))
    return undefined;
  return selected;
}

function routeHandlerRouter(ctx: RuleContext) {
  const key = "nitro:route-handler-router";
  let entry = ctx.cache.get<{ router: ReturnType<typeof buildRouter> }>(key);
  if (!entry) {
    entry = { router: buildRouter(ctx) };
    ctx.cache.set(key, entry);
  }
  return entry.router;
}

function buildRouter(ctx: RuleContext) {
  const routes = new Map<string, RouteHandler[]>();
  const add: AddRoute = (route, handler) => {
    route = route.replace(/:[^/]+/g, ":param").replace(/\/$/, "") || "/";
    const list = routes.get(route);
    if (list) list.push(handler);
    else routes.set(route, [handler]);
  };
  const manifest = ctx.project.nuxt?.manifest;
  const resolvedHandlers = manifest?.resolvedServerHandlers;
  if (resolvedHandlers) {
    if (!manifest.isCurrent || !manifest.serverDispatchCaptured) return undefined;
    if (!addResolvedRoutes(ctx, resolvedHandlers, add)) return undefined;
  } else if (!addFileRoutes(ctx, add)) return undefined;
  return {
    routes: createRouter<{ handlers: RouteHandler[] }>({
      routes: Object.fromEntries([...routes].map(([route, handlers]) => [route, { handlers }])),
    }),
    resolved: !!resolvedHandlers,
  };
}

/** Adds the routes of the handlers Nitro resolved; false when one cannot be routed by path. */
function addResolvedRoutes(
  ctx: RuleContext,
  handlers: ResolvedServerHandlers,
  add: AddRoute,
): boolean {
  for (const handler of handlers) {
    if (handler.synthetic) continue;
    if (handler.middleware || !handler.route) return false;
    if (
      handler.method &&
      (typeof handler.method !== "string" || handler.method !== handler.method.toLowerCase())
    )
      return false;
    add(handler.route, {
      file: resolve(ctx.project.root, handler.file),
      method: handler.method?.toLowerCase() === "all" ? undefined : handler.method?.toUpperCase(),
    });
  }
  return true;
}

/**
 * Without Nitro's resolved handlers, only the file routes of a plain Nuxt server directory are
 * known. Modules and config can register more handlers, so those projects stay unknown (false).
 */
function addFileRoutes(ctx: RuleContext, add: AddRoute): boolean {
  if (
    ctx.project.framework !== "nuxt" ||
    runtimeMajor(ctx.project, "nitro") === 3 ||
    hasCustomScanIgnore(ctx)
  )
    return false;
  const options = staticServerOptions(ctx);
  if (
    hasUnresolvedNitroConfig(ctx, options) ||
    hasServerFiles(ctx, join(ctx.project.root, "modules")) ||
    options.some(({ path, routeRules }) => {
      const name = path.at(-1);
      if (name === undefined) return false;
      return (
        ROUTE_OPTIONS.has(name) ||
        (name === "routeRules" && (!routeRules || Object.keys(routeRules).length > 0))
      );
    })
  )
    return false;
  for (const serverDir of nitroServerDirs(ctx)) {
    if (hasServerFiles(ctx, join(serverDir, "middleware"))) return false;
    for (const dir of ["api", "routes"]) {
      const root = join(serverDir, dir);
      for (const entry of ctx.fs.readDirRecursive(root) ?? []) {
        const file = join(root, entry);
        const routeFile = nitroRouteFile(ctx, file);
        if (!routeFile || !ctx.fs.stat(file)?.isFile()) continue;
        const suffix = entry.match(ROUTE_SUFFIX);
        const route = nitroFileRoutePath(ctx, routeFile);
        add(route, {
          file,
          method: suffix?.at(1)?.toUpperCase(),
          env: suffix?.at(2),
          catchAll: route.includes("**"),
        });
      }
    }
  }
  return true;
}

export function staticServerOptions(ctx: RuleContext) {
  return [...readStaticConfigOptions(ctx, "nuxt"), ...readStaticConfigOptions(ctx, "nitro-file")];
}

export function hasServerFiles(ctx: RuleContext, dir: string): boolean {
  return (ctx.fs.readDirRecursive(dir) ?? []).some(
    (file) => !file.endsWith(".d.ts") && ctx.fs.stat(join(dir, file))?.isFile(),
  );
}
