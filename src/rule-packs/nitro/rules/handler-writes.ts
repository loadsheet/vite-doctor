import { join, relative, resolve } from "pathe";
import { createRouter } from "radix3";
import type { RuleContext } from "../../../core/index.js";
import { resolvedRouteRulesForPath } from "../../../core/internal/route-rules.js";
import {
  analyzeScript,
  scopeDialect,
  type ScopeVariable,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import {
  hasCustomScanIgnore,
  hasUnresolvedNitroConfig,
  nitroFileRoutePath,
  nitroRouteFile,
  nitroServerDirs,
  readStaticConfigOptions,
  runtimeMajor,
} from "./server-layout.js";
import type { AnyNode } from "../../../core/rule-authoring.js";

/**
 * What the server handlers behind one request do: they only read, at least one of them writes
 * through an API Doctor recognizes, or Doctor cannot tell. `files` are project-relative.
 */
export type RequestHandlerWrites =
  | { kind: "reads"; files: string[] }
  | { kind: "writes"; file: string; label: string }
  | { kind: "unknown" };

interface RouteHandler {
  file: string;
  method?: string;
  env?: string;
  catchAll?: boolean;
}

const UNKNOWN: RequestHandlerWrites = { kind: "unknown" };
const ROUTE_SUFFIX =
  /(?:\.(connect|delete|get|head|options|patch|post|put|query|trace))?(?:\.(dev|prod|prerender))?\.[^./]+$/;
const EXTRA_HANDLER_OPTIONS = new Set([
  "handlers",
  "devHandlers",
  "serverHandlers",
  "devServerHandlers",
  "routes",
]);

/** The server handlers that serve `method` on `pathname`, and whether they write. */
export function requestHandlerWrites(
  ctx: RuleContext,
  pathname: string,
  method: string,
): RequestHandlerWrites {
  const handlers = handlersForRequest(ctx, pathname, method);
  if (!handlers) return UNKNOWN;
  const files: string[] = [];
  for (const handler of handlers) {
    const file = relative(ctx.project.root, handler.file);
    const writes = handlerFileWrites(ctx, handler.file);
    if (writes.kind === "writes") return { kind: "writes", file, label: writes.label };
    if (writes.kind === "unknown") return UNKNOWN;
    files.push(file);
  }
  return { kind: "reads", files };
}

function handlersForRequest(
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
  const add = (route: string, handler: RouteHandler) => {
    route = route.replace(/:[^/]+/g, ":param").replace(/\/$/, "") || "/";
    const list = routes.get(route);
    if (list) list.push(handler);
    else routes.set(route, [handler]);
  };
  const manifest = ctx.project.nuxt?.manifest;
  const resolved = !!manifest?.resolvedServerHandlers;
  if (resolved) {
    if (!manifest?.isCurrent || !manifest.serverDispatchCaptured) return undefined;
    for (const handler of manifest.resolvedServerHandlers!) {
      if (handler.synthetic) continue;
      if (handler.middleware || !handler.route) return undefined;
      if (
        handler.method &&
        (typeof handler.method !== "string" || handler.method !== handler.method.toLowerCase())
      )
        return undefined;
      add(handler.route, {
        file: resolve(ctx.project.root, handler.file),
        method: handler.method?.toLowerCase() === "all" ? undefined : handler.method?.toUpperCase(),
      });
    }
  } else {
    // Without Nitro's resolved handlers, only the file routes of a plain Nuxt server directory
    // are known. Modules and config can register more handlers, so those projects stay unknown.
    if (
      ctx.project.framework !== "nuxt" ||
      runtimeMajor(ctx.project, "nitro") === 3 ||
      hasCustomScanIgnore(ctx)
    )
      return undefined;
    const options = staticServerOptions(ctx);
    if (
      hasUnresolvedNitroConfig(ctx, options) ||
      hasServerFiles(ctx, join(ctx.project.root, "modules")) ||
      options.some(
        ({ path, routeRules }) =>
          EXTRA_HANDLER_OPTIONS.has(path.at(-1)!) ||
          [
            "modules",
            "baseURL",
            "scanDirs",
            "scanSuffixes",
            "middlewareDir",
            "apiDir",
            "routesDir",
          ].includes(path.at(-1)!) ||
          (path.at(-1) === "routeRules" && (!routeRules || Object.keys(routeRules).length > 0)),
      )
    )
      return undefined;
    for (const serverDir of nitroServerDirs(ctx)) {
      if (hasServerFiles(ctx, join(serverDir, "middleware"))) return undefined;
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
            method: suffix?.[1]?.toUpperCase(),
            env: suffix?.[2],
            catchAll: route.includes("**"),
          });
        }
      }
    }
  }
  return {
    routes: createRouter<{ handlers: RouteHandler[] }>({
      routes: Object.fromEntries([...routes].map(([route, handlers]) => [route, { handlers }])),
    }),
    resolved,
  };
}

function staticServerOptions(ctx: RuleContext) {
  return [...readStaticConfigOptions(ctx, "nuxt"), ...readStaticConfigOptions(ctx, "nitro-file")];
}

function hasServerFiles(ctx: RuleContext, dir: string): boolean {
  return (ctx.fs.readDirRecursive(dir) ?? []).some(
    (file) => !file.endsWith(".d.ts") && ctx.fs.stat(join(dir, file))?.isFile(),
  );
}

type FileWrites = { kind: "reads" } | { kind: "writes"; label: string } | { kind: "unknown" };

function handlerFileWrites(ctx: RuleContext, file: string): FileWrites {
  const key = `nitro:handler-writes:${file}`;
  const cached = ctx.cache.get<FileWrites>(key);
  if (cached) return cached;
  const text = ctx.fs.readText(file);
  const scope = text === undefined ? null : analyzeScript(text, scopeDialect(file));
  const result: FileWrites = scope ? new HandlerWrites(scope, ctx).run() : { kind: "unknown" };
  ctx.cache.set(key, result);
  return result;
}

// What a value is, as far as the handler's effects go. `data` is request input or a value the
// handler built; methods on it change nothing outside the request. Storage, database and file
// system handles are where writes happen. `pure` is a schema or helper library without effects.
type OriginKind =
  | "data"
  | "event"
  | "global"
  | "pure"
  | "record"
  | "storage"
  | "db"
  | "db-query"
  | "statement"
  | "fs";
interface Origin {
  kind: OriginKind | "unknown";
  label?: string;
  properties?: Map<string, Origin>;
  statement?: "read" | "write" | "unknown";
}

interface Effect {
  effect: "read" | "write" | "unknown";
  origin: Origin;
  label?: string;
  callee?: AnyNode;
}

const DATA: Origin = { kind: "data" };
const UNKNOWN_ORIGIN: Origin = { kind: "unknown" };
const UNKNOWN_EFFECT: Effect = { effect: "unknown", origin: UNKNOWN_ORIGIN };
const READ: Effect = { effect: "read", origin: DATA };

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ParenthesizedExpression",
  "ChainExpression",
  "AwaitExpression",
]);
const HANDLER_FACTORIES = new Set([
  "defineEventHandler",
  "eventHandler",
  "defineCachedEventHandler",
  "cachedEventHandler",
  "defineHandler",
]);
const HANDLER_HOOKS = new Set(["onRequest", "onBeforeResponse"]);
const RUNTIME_SOURCES =
  /^(?:h3|#nitro|(?:nitropack|nitro)\/(?:dist\/)?runtime(?:\/.*)?|#internal\/nitro(?:\/.*)?|@nuxthub\/core(?:\/.*)?)$/;
const HEADER_SETTERS = /^(?:set|append)(?:Response)?Headers?$/;
const BODY_VALIDATORS = new Set([
  "readValidatedBody",
  "getValidatedQuery",
  "getValidatedRouterParams",
]);
const PURE_SOURCES =
  /^(?:zod(?:\/.*)?|valibot|@valibot\/.*|arktype|yup|superstruct|@sinclair\/typebox(?:\/.*)?|pathe|(?:node:)?path|ufo|defu|destr|scule|drizzle-orm)$/;
const FS_SOURCES = /^(?:(?:node:)?fs(?:\/promises)?|fs-extra)$/;
// h3 and Nitro helpers that read the request, shape the response, or read config.
const RUNTIME_READERS = new Set([
  "readBody",
  "readValidatedBody",
  "readRawBody",
  "readFormData",
  "readMultipartFormData",
  "getQuery",
  "getValidatedQuery",
  "getRouterParam",
  "getRouterParams",
  "getValidatedRouterParams",
  "getHeader",
  "getHeaders",
  "getRequestHeader",
  "getRequestHeaders",
  "getRequestURL",
  "getRequestHost",
  "getRequestProtocol",
  "getRequestPath",
  "getRequestIP",
  "getMethod",
  "isMethod",
  "assertMethod",
  "getCookie",
  "parseCookies",
  "getResponseStatus",
  "getResponseHeader",
  "getResponseHeaders",
  "setResponseStatus",
  "setResponseHeader",
  "setResponseHeaders",
  "setHeader",
  "setHeaders",
  "appendResponseHeader",
  "appendResponseHeaders",
  "appendHeader",
  "appendHeaders",
  "defaultContentType",
  "sendRedirect",
  "sendNoContent",
  "createError",
  "useRuntimeConfig",
  "useAppConfig",
  "useEvent",
  "getUserSession",
  "requireUserSession",
  "queryCollection",
]);
const RUNTIME_WRITERS = new Set([
  "setCookie",
  "deleteCookie",
  "setUserSession",
  "replaceUserSession",
  "clearUserSession",
  "updateSession",
  "clearSession",
]);
const STORAGE_FACTORIES = new Set(["useStorage", "hubKV", "hubBlob"]);
const DB_FACTORIES = new Set(["hubDatabase", "useDatabase", "useDrizzle", "useDB", "useDb"]);
const FETCHERS = new Set(["$fetch", "ofetch", "fetch"]);
const BUILTIN_FUNCTIONS = new Set([
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "encodeURIComponent",
  "decodeURIComponent",
  "encodeURI",
  "decodeURI",
  "String",
  "Number",
  "Boolean",
  "BigInt",
  "Symbol",
  "Array",
  "Object",
  "Date",
  "RegExp",
  "structuredClone",
  "atob",
  "btoa",
]);
const BUILTIN_CONSTRUCTORS = new Set([
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Date",
  "URL",
  "URLSearchParams",
  "Error",
  "TypeError",
  "RangeError",
  "Response",
  "Headers",
  "Array",
  "Object",
  "RegExp",
  "TextEncoder",
  "TextDecoder",
  "Blob",
  "FormData",
  "AbortController",
  "Uint8Array",
  "ArrayBuffer",
  "Promise",
]);
const GLOBAL_NAMESPACES = new Set([
  "JSON",
  "Math",
  "Number",
  "String",
  "Array",
  "Object",
  "Date",
  "Promise",
  "console",
  "crypto",
  "Intl",
  "URL",
  "Symbol",
  "BigInt",
  "Boolean",
  "Buffer",
  "Response",
]);
const GLOBAL_VALUES = new Set(["undefined", "NaN", "Infinity"]);
const OBJECT_MUTATORS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf"]);
const DATA_METHODS = new Set([
  "at",
  "charAt",
  "concat",
  "endsWith",
  "includes",
  "indexOf",
  "join",
  "lastIndexOf",
  "match",
  "matchAll",
  "normalize",
  "padEnd",
  "padStart",
  "repeat",
  "replace",
  "replaceAll",
  "search",
  "slice",
  "split",
  "startsWith",
  "substring",
  "toLowerCase",
  "toString",
  "toUpperCase",
  "trim",
  "trimEnd",
  "trimStart",
]);
const STORAGE_READS = new Set([
  "getItem",
  "getItems",
  "getItemRaw",
  "hasItem",
  "getKeys",
  "getMeta",
  "get",
  "has",
  "keys",
  "list",
  "head",
  "serve",
]);
const STORAGE_WRITES = new Set([
  "setItem",
  "setItems",
  "setItemRaw",
  "removeItem",
  "setMeta",
  "removeMeta",
  "clear",
  "set",
  "del",
  "delete",
  "remove",
  "put",
  "mount",
  "unmount",
  "handleUpload",
  "handleMultipartUpload",
  "createMultipartUpload",
]);
const DB_READS = new Set([
  "select",
  "selectDistinct",
  "query",
  "$count",
  "findFirst",
  "findMany",
  "findUnique",
  "count",
]);
const DB_WRITES = new Set(["insert", "update", "delete", "upsert", "replace"]);
const SQL_EXECUTORS = new Set(["exec", "run", "execute", "all", "get", "first", "raw", "values"]);
const FS_READS = new Set([
  "readFile",
  "readFileSync",
  "readdir",
  "readdirSync",
  "stat",
  "statSync",
  "lstat",
  "lstatSync",
  "access",
  "accessSync",
  "existsSync",
  "realpath",
  "realpathSync",
  "readJson",
  "readJsonSync",
  "pathExists",
]);
const FS_WRITES = new Set([
  "writeFile",
  "writeFileSync",
  "appendFile",
  "appendFileSync",
  "mkdir",
  "mkdirSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "unlink",
  "unlinkSync",
  "rename",
  "renameSync",
  "copyFile",
  "copyFileSync",
  "cp",
  "cpSync",
  "symlink",
  "truncate",
  "createWriteStream",
  "outputFile",
  "outputJson",
  "writeJson",
  "remove",
  "ensureDir",
  "move",
]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const MUTATING_METHODS = new Set(["PUT", "PATCH", "DELETE"]);
const WRITE_SQL =
  /^\s*(?:insert\s+(?:or\s+\w+\s+)?into|update\s+\S+\s+set|delete\s+from|replace\s+into|truncate\s|(?:create|drop|alter)\s+(?:table|index|view|trigger))\b/i;
const READ_SQL = /^\s*select\b/i;

/**
 * Walks the exported event handler, and the same-file functions it calls, for effects. A write
 * needs an API Doctor recognizes; anything it cannot follow makes the answer unknown.
 */
class HandlerWrites {
  private readonly roots = new Set<AnyNode>();
  private readonly functions: AnyNode[] = [];
  private readonly followed = new Set<AnyNode>();
  private readonly pending = new Set<AnyNode>();
  private readonly conditional = new Set<AnyNode>();
  private readonly effects = new WeakMap<AnyNode, Effect>();
  private readonly variableOrigins = new Map<ScopeVariable, Origin>();
  private write: string | undefined;
  private unknown = false;

  constructor(
    private readonly scope: ScriptScope,
    private readonly ctx: RuleContext,
  ) {}

  run(): FileWrites {
    const roots = this.handlerRoots();
    if (!roots) return { kind: "unknown" };
    for (const root of roots) {
      this.roots.add(root);
      this.follow(root, false);
    }
    for (const node of this.pending) this.walk(node, false);
    for (const node of this.conditional) if (!this.pending.has(node)) this.walk(node, true);
    if (this.write) return { kind: "writes", label: this.write };
    return this.unknown ? { kind: "unknown" } : { kind: "reads" };
  }

  private handlerRoots(): AnyNode[] | undefined {
    const exported = this.scope.ast.body.find(
      (statement: AnyNode) => statement.type === "ExportDefaultDeclaration",
    );
    const value = this.constValue(exported?.declaration);
    if (FUNCTION_TYPES.has(value?.type)) return [value];
    if (value?.type !== "CallExpression") return undefined;
    const factory = this.runtimeName(value.callee);
    if (!factory || !HANDLER_FACTORIES.has(factory)) return undefined;
    const argument = this.constValue(value.arguments[0]);
    if (FUNCTION_TYPES.has(argument?.type)) return [argument];
    if (argument?.type !== "ObjectExpression") return undefined;
    const roots: AnyNode[] = [];
    for (const property of argument.properties) {
      const name = property.type === "Property" && !property.computed && keyName(property.key);
      if (!name || property.kind !== "init") return undefined;
      if (name !== "handler" && !HANDLER_HOOKS.has(name)) continue;
      const hook = this.constValue(property.value);
      const hooks = hook?.type === "ArrayExpression" ? hook.elements : [hook];
      for (const item of hooks) {
        const fn = this.constValue(item);
        if (!FUNCTION_TYPES.has(fn?.type)) return undefined;
        roots.push(fn);
      }
    }
    return roots.length ? roots : undefined;
  }

  private walk(node: AnyNode, conditional: boolean) {
    if (!node || typeof node.type !== "string" || this.write || FUNCTION_TYPES.has(node.type))
      return;
    if (node.type === "AssignmentPattern") {
      this.walk(node.left, conditional);
      this.conditional.add(node.right);
      return;
    }
    this.visit(node, conditional);
    for (const key of this.scope.visitorKeys[node.type] ?? []) {
      const child = node[key];
      if (Array.isArray(child)) for (const item of child) this.walk(item, conditional);
      else this.walk(child, conditional);
    }
  }

  private visit(node: AnyNode, conditional: boolean) {
    switch (node.type) {
      case "CallExpression":
      case "NewExpression":
      case "TaggedTemplateExpression":
        const { effect, label, callee } = this.effect(node);
        if (effect === "write" && !conditional) this.write ??= label;
        else if (effect !== "read") this.unknown = true;
        if (callee) this.follow(callee, conditional, node.arguments);
        for (const [index, arg] of (node.arguments ?? []).entries()) {
          const fn = this.constValue(arg);
          if (!FUNCTION_TYPES.has(fn?.type)) continue;
          if (index === 1 && BODY_VALIDATORS.has(this.runtimeName(node.callee) ?? ""))
            this.follow(fn, conditional);
          else this.unknown = true;
        }
        return;
      case "AssignmentExpression":
        this.mutate(node.left);
        return;
      case "UpdateExpression":
        this.mutate(node.argument);
        return;
      case "UnaryExpression":
        if (node.operator === "delete") this.mutate(node.argument);
        return;
      case "ImportExpression":
        this.unknown = true;
    }
  }

  /** Assigning to request data or the event is local to the request; anything else is shared. */
  private mutate(target: AnyNode) {
    target = unwrap(target);
    if (target?.type === "Identifier") {
      const variable = this.variable(target);
      if (!variable || !this.isLocal(variable)) this.unknown = true;
      return;
    }
    if (target?.type === "MemberExpression") {
      const { kind } = this.origin(target.object);
      if (kind !== "data") this.unknown = true;
      return;
    }
    if (target?.type === "ObjectPattern")
      for (const property of target.properties)
        this.mutate(property.type === "RestElement" ? property.argument : property.value);
    else if (target?.type === "ArrayPattern")
      for (const element of target.elements) this.mutate(element);
    else if (target?.type === "AssignmentPattern") this.mutate(target.left);
    else if (target?.type === "RestElement") this.mutate(target.argument);
    else if (target) this.unknown = true;
  }

  private effect(node: AnyNode): Effect {
    let effect = this.effects.get(node);
    if (!effect) {
      this.effects.set(node, UNKNOWN_EFFECT);
      effect = this.computeEffect(node);
      this.effects.set(node, effect);
    }
    return effect;
  }

  private computeEffect(node: AnyNode): Effect {
    if (node.type === "NewExpression") {
      const callee = unwrap(node.callee);
      return callee?.type === "Identifier" &&
        !this.variable(callee) &&
        BUILTIN_CONSTRUCTORS.has(callee.name)
        ? READ
        : UNKNOWN_EFFECT;
    }
    if (node.type === "TaggedTemplateExpression") {
      const tag = this.origin(node.tag);
      if (tag.kind === "pure") return { effect: "read", origin: tag };
      return UNKNOWN_EFFECT;
    }
    const callee = unwrap(node.callee);
    if (FUNCTION_TYPES.has(callee?.type)) return this.localCall(callee);
    if (callee?.type === "Identifier") return this.identifierCall(node, callee);
    if (callee?.type === "MemberExpression") return this.memberCall(node, callee);
    return UNKNOWN_EFFECT;
  }

  private identifierCall(node: AnyNode, callee: AnyNode): Effect {
    const variable = this.variable(callee);
    const runtime = this.runtimeName(callee);
    if (runtime) return this.runtimeCall(runtime, node);
    if (!variable) return UNKNOWN_EFFECT;
    const def = variable.defs[0];
    if (def?.type === "ImportBinding") {
      const source = importSource(def.parent);
      const imported = importedName(def.node);
      if (source === "ofetch" && imported && FETCHERS.has(imported)) return this.fetchCall(node);
      if (PURE_SOURCES.test(source)) return { effect: "read", origin: { kind: "pure" } };
      if (FS_SOURCES.test(source) && imported) {
        if (FS_WRITES.has(imported))
          return { effect: "write", origin: DATA, label: `${callee.name}()` };
        if (FS_READS.has(imported)) return READ;
      }
      if (source.startsWith("drizzle-orm/") && imported === "drizzle")
        return { effect: "read", origin: { kind: "db", label: `${callee.name}()` } };
      return UNKNOWN_EFFECT;
    }
    const fn = this.functionValue(variable);
    return fn ? this.localCall(fn) : UNKNOWN_EFFECT;
  }

  private localCall(callee: AnyNode): Effect {
    // What a same-file helper returns is not traced, so its result is not request data.
    return { effect: "read", origin: UNKNOWN_ORIGIN, callee };
  }

  private follow(fn: AnyNode, conditional: boolean, args?: AnyNode[]) {
    if (fn.generator) {
      this.unknown = true;
      return;
    }
    if (!this.followed.has(fn)) {
      this.followed.add(fn);
      this.functions.push(fn);
    }
    const queue = conditional ? this.conditional : this.pending;
    const spread = args?.findIndex((arg) => arg.type === "SpreadElement") ?? -1;
    for (const [position, param] of fn.params.entries()) {
      if (param.type !== "AssignmentPattern") {
        queue.add(param);
        continue;
      }
      queue.add(param.left);
      if (this.roots.has(fn) && !args && position === 0) continue;
      const state =
        args && (spread === -1 || position < spread)
          ? this.argumentState(args[position])
          : "unknown";
      if (state === "undefined") queue.add(param.right);
      else if (state === "unknown") this.conditional.add(param.right);
    }
    queue.add(fn.body);
  }

  private argumentState(arg: AnyNode): "undefined" | "supplied" | "unknown" {
    if (!arg) return "undefined";
    while (WRAPPERS.has(arg.type) && arg.type !== "AwaitExpression") arg = arg.expression;
    if (
      (arg.type === "Identifier" && arg.name === "undefined" && !this.variable(arg)) ||
      (arg.type === "UnaryExpression" && arg.operator === "void")
    )
      return "undefined";
    if (
      FUNCTION_TYPES.has(arg.type) ||
      arg.type === "Literal" ||
      arg.type === "ObjectExpression" ||
      arg.type === "ArrayExpression" ||
      arg.type === "TemplateLiteral"
    )
      return "supplied";
    return "unknown";
  }

  private runtimeCall(name: string, node: AnyNode): Effect {
    if (HEADER_SETTERS.test(name)) return this.headerEffect(name, node.arguments[1]);
    if (RUNTIME_READERS.has(name) || BUILTIN_FUNCTIONS.has(name)) return READ;
    if (RUNTIME_WRITERS.has(name)) return { effect: "write", origin: DATA, label: `${name}()` };
    if (STORAGE_FACTORIES.has(name))
      return { effect: "read", origin: { kind: "storage", label: `${name}()` } };
    if (DB_FACTORIES.has(name))
      return { effect: "read", origin: { kind: "db", label: `${name}()` } };
    if (FETCHERS.has(name)) return this.fetchCall(node, name);
    return UNKNOWN_EFFECT;
  }

  private headerEffect(name: string, value: AnyNode): Effect {
    const options = this.constValue(value);
    const headers: Array<string | undefined> = [];
    if (name.endsWith("Headers")) {
      if (options?.type !== "ObjectExpression") return UNKNOWN_EFFECT;
      for (const property of options.properties)
        headers.push(
          property.type !== "Property"
            ? undefined
            : property.computed
              ? staticString(property.key)
              : keyName(property.key),
        );
    } else headers.push(staticString(options));
    if (headers.some((header) => header?.toLowerCase() === "set-cookie"))
      return { effect: "write", origin: DATA, label: `${name}()` };
    return headers.includes(undefined) ? UNKNOWN_EFFECT : READ;
  }

  private fetchCall(node: AnyNode, name = "$fetch"): Effect {
    const options = unwrap(node.arguments[1]);
    if (options && options.type !== "ObjectExpression") return UNKNOWN_EFFECT;
    let method: string | undefined;
    for (const property of options?.properties ?? []) {
      if (property.type !== "Property" || property.computed) return UNKNOWN_EFFECT;
      if (keyName(property.key) !== "method") continue;
      const value = staticString(property.value);
      if (value === undefined) return UNKNOWN_EFFECT;
      method = value.toUpperCase();
    }
    if (!method) {
      const request = unwrap(node.arguments[0]);
      return staticString(request) !== undefined || request?.type === "TemplateLiteral"
        ? READ
        : UNKNOWN_EFFECT;
    }
    if (SAFE_METHODS.has(method)) return READ;
    if (MUTATING_METHODS.has(method))
      return { effect: "write", origin: DATA, label: `a ${method} ${name}()` };
    return UNKNOWN_EFFECT;
  }

  private memberCall(node: AnyNode, callee: AnyNode): Effect {
    const property = memberName(callee);
    if (property === undefined) return UNKNOWN_EFFECT;
    const object = unwrap(callee.object);
    if (
      object?.type === "Identifier" &&
      FETCHERS.has(this.runtimeName(object) ?? "") &&
      (property === "raw" || property === "native")
    )
      return this.fetchCall(node, `${object.name}.${property}`);
    const origin = this.origin(object);
    const label = `${origin.label ?? describe(object)}.${property}()`;
    switch (origin.kind) {
      case "data":
        return DATA_METHODS.has(property) ? READ : UNKNOWN_EFFECT;
      case "event":
        return property === "$fetch" || property === "fetch"
          ? this.fetchCall(node, `event.${property}`)
          : UNKNOWN_EFFECT;
      case "pure":
        return { effect: "read", origin };
      case "global":
        if (globalName(object) === "Object" && OBJECT_MUTATORS.has(property))
          return this.origin(node.arguments[0]).kind === "data" ? READ : UNKNOWN_EFFECT;
        return READ;
      case "storage":
        if (STORAGE_WRITES.has(property)) return { effect: "write", origin: DATA, label };
        return STORAGE_READS.has(property) ? READ : UNKNOWN_EFFECT;
      case "db":
        if (DB_WRITES.has(property))
          return { effect: "write", origin: { kind: "db-query" }, label };
        if (DB_READS.has(property)) return { effect: "read", origin: { kind: "db-query" } };
        if (property === "prepare")
          return {
            effect: "read",
            origin: { kind: "statement", statement: sqlKind(node.arguments[0]), label },
          };
        if (SQL_EXECUTORS.has(property)) return this.sqlEffect(sqlKind(node.arguments[0]), label);
        return UNKNOWN_EFFECT;
      case "statement":
        if (property === "bind") return { effect: "read", origin };
        return SQL_EXECUTORS.has(property)
          ? this.sqlEffect(origin.statement, label)
          : UNKNOWN_EFFECT;
      case "db-query":
        return { effect: "read", origin };
      case "fs":
        if (FS_WRITES.has(property)) return { effect: "write", origin: DATA, label };
        return FS_READS.has(property) ? READ : UNKNOWN_EFFECT;
      default:
        return UNKNOWN_EFFECT;
    }
  }

  private sqlEffect(kind: Origin["statement"], label: string): Effect {
    if (kind === "write") return { effect: "write", origin: DATA, label };
    return kind === "read" ? READ : UNKNOWN_EFFECT;
  }

  private origin(node: AnyNode): Origin {
    node = unwrap(node);
    switch (node?.type) {
      case undefined:
        return UNKNOWN_ORIGIN;
      case "Literal":
      case "TemplateLiteral":
      case "BinaryExpression":
      case "UnaryExpression":
      case "UpdateExpression":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return DATA;
      case "ObjectExpression": {
        const properties = new Map<string, Origin>();
        for (const property of node.properties) {
          if (property.type !== "Property" || property.kind !== "init") return UNKNOWN_ORIGIN;
          const name = property.computed ? staticString(property.key) : keyName(property.key);
          if (name === undefined) return UNKNOWN_ORIGIN;
          properties.set(name, property.method ? UNKNOWN_ORIGIN : this.origin(property.value));
        }
        return { kind: "record", properties };
      }
      case "ArrayExpression":
        return UNKNOWN_ORIGIN;
      case "LogicalExpression":
        return combine(this.origin(node.left), this.origin(node.right));
      case "ConditionalExpression":
        return combine(this.origin(node.consequent), this.origin(node.alternate), "conditional");
      case "SequenceExpression":
        return this.origin(node.expressions.at(-1));
      case "CallExpression":
      case "NewExpression":
      case "TaggedTemplateExpression":
        return this.effect(node).origin;
      case "MemberExpression": {
        const object = this.origin(node.object);
        if (object.kind === "record")
          return object.properties?.get(memberName(node) ?? "") ?? UNKNOWN_ORIGIN;
        if (
          object.kind === "event" ||
          object.kind === "storage" ||
          object.kind === "fs" ||
          object.kind === "db" ||
          object.kind === "statement"
        )
          return UNKNOWN_ORIGIN;
        if (object.kind === "global" && node.object.type !== "Identifier") return DATA;
        return object;
      }
      case "Identifier":
        return this.identifierOrigin(node);
      default:
        return UNKNOWN_ORIGIN;
    }
  }

  private identifierOrigin(node: AnyNode): Origin {
    const variable = this.variable(node);
    if (!variable) {
      if (GLOBAL_VALUES.has(node.name)) return DATA;
      return GLOBAL_NAMESPACES.has(node.name) ? { kind: "global" } : UNKNOWN_ORIGIN;
    }
    let origin = this.variableOrigins.get(variable);
    if (!origin) {
      this.variableOrigins.set(variable, UNKNOWN_ORIGIN);
      origin = this.computeVariableOrigin(variable);
      this.variableOrigins.set(variable, origin);
    }
    return origin;
  }

  private computeVariableOrigin(variable: ScopeVariable): Origin {
    const def = variable.defs[0];
    if (!def) return UNKNOWN_ORIGIN;
    switch (def.type) {
      case "ImportBinding": {
        const source = importSource(def.parent);
        const imported = importedName(def.node);
        if (PURE_SOURCES.test(source)) return { kind: "pure" };
        if (FS_SOURCES.test(source) && (imported === undefined || imported === "promises"))
          return { kind: "fs", label: def.name.name };
        if (source === "hub:kv" || source === "hub:blob")
          return { kind: "storage", label: def.name.name };
        if (source === "hub:db") return { kind: "db", label: def.name.name };
        return UNKNOWN_ORIGIN;
      }
      case "Parameter": {
        if (this.roots.has(def.node)) {
          const event = def.node.params[0];
          return event?.type === "Identifier" && event === def.name
            ? { kind: "event" }
            : UNKNOWN_ORIGIN;
        }
        // Parameters of a followed helper come from its callers, which are not traced.
        return UNKNOWN_ORIGIN;
      }
      case "CatchClause":
        return DATA;
      case "FunctionName":
        return DATA;
      case "Variable":
        break;
      default:
        return UNKNOWN_ORIGIN;
    }
    if (this.functionValue(variable)) return DATA;
    if (!this.isLocal(variable)) {
      // Module state is shared between requests; only constant schemas and literals stay safe.
      if (def.parent?.kind !== "const") return UNKNOWN_ORIGIN;
      const init = unwrap(def.node.init);
      if (init?.type === "Literal") return DATA;
      const origin = this.origin(init);
      return origin.kind === "pure" ? origin : UNKNOWN_ORIGIN;
    }
    const writes = variable.references.filter((reference) => reference.isWrite());
    let origin: Origin | undefined;
    for (const reference of writes) {
      const value = this.origin(reference.writeExpr);
      origin = origin ? combine(origin, value) : value;
    }
    return origin ?? DATA;
  }

  private variable(node: AnyNode): ScopeVariable | undefined {
    return this.scope.references.get(node)?.resolved ?? this.declared(node);
  }

  /** Declarations are not references, so look their identifiers up in the scope that owns them. */
  private declared(node: AnyNode): ScopeVariable | undefined {
    for (const scope of this.scope.scopeManager.scopes)
      for (const variable of scope.variables)
        if (variable.identifiers.includes(node)) return variable;
    return undefined;
  }

  private isLocal(variable: ScopeVariable): boolean {
    const [start] = variable.defs[0]?.name.range ?? [-1];
    return this.functions.some((fn) => fn.range[0] <= start && start < fn.range[1]);
  }

  private functionValue(variable: ScopeVariable): AnyNode {
    const def = variable.defs[0];
    if (variable.defs.length !== 1 || !def) return null;
    if (def.type === "FunctionName") return def.node;
    if (def.type !== "Variable" || def.parent?.kind !== "const" || def.node.id !== def.name)
      return null;
    const init = unwrap(def.node.init);
    return FUNCTION_TYPES.has(init?.type) ? init : null;
  }

  private constValue(node: AnyNode): AnyNode {
    node = unwrap(node);
    if (node?.type !== "Identifier") return node;
    const variable = this.variable(node);
    if (!variable) return null;
    const def = variable.defs[0];
    if (def?.type === "FunctionName") return def.node;
    return variable.defs.length === 1 &&
      def?.type === "Variable" &&
      def.parent?.kind === "const" &&
      def.node.id === def.name
      ? unwrap(def.node.init)
      : null;
  }

  private runtimeName(callee: AnyNode): string | undefined {
    callee = unwrap(callee);
    if (callee?.type !== "Identifier") return undefined;
    const variable = this.variable(callee);
    if (!variable) return this.autoImportName(callee.name, false);
    const def = variable.defs[0];
    if (variable.defs.length !== 1 || def?.type !== "ImportBinding") return undefined;
    const name = importedName(def.node);
    if (!name) return undefined;
    const source = importSource(def.parent);
    if (source === "#imports") return this.autoImportName(name, true);
    return RUNTIME_SOURCES.test(source) ? name : undefined;
  }

  private autoImportName(name: string, explicit: boolean): string | undefined {
    const nitro = this.ctx.project.nuxt?.nitroAutoImports;
    if (nitro?.authoritative && nitro.enabled && !nitro.customResolver && nitro.entries) {
      const entries = nitro.entries.filter(
        (entry) => !entry.type && (entry.as ?? entry.name) === name,
      );
      if (entries.length) {
        const source = entries[0]!.from.split("/node_modules/").at(-1)!;
        return entries.length === 1 && RUNTIME_SOURCES.test(source) ? entries[0]!.name : undefined;
      }
    }
    if (explicit) return undefined;
    if (BUILTIN_FUNCTIONS.has(name) || name === "fetch" || name === "$fetch") {
      if (!nitro?.enabled || (nitro.authoritative && nitro.entries && !nitro.customResolver))
        return nitro || this.usesDefaultAutoImports() ? name : undefined;
    }
    if (nitro?.entries || !this.usesDefaultAutoImports()) return undefined;
    return HANDLER_FACTORIES.has(name) ||
      ((RUNTIME_READERS.has(name) || RUNTIME_WRITERS.has(name)) &&
        !/UserSession$|^queryCollection$/.test(name)) ||
      name === "useStorage"
      ? name
      : undefined;
  }

  private usesDefaultAutoImports(): boolean {
    const key = "nitro:default-handler-auto-imports";
    const cached = this.ctx.cache.get<boolean>(key);
    if (cached !== undefined) return cached;
    const ctx = this.ctx;
    const options = staticServerOptions(ctx);
    const plain =
      !ctx.project.nuxt?.manifest?.resolvedServerHandlers &&
      !hasUnresolvedNitroConfig(ctx, options) &&
      !options.some(({ path }) =>
        path.some((part) =>
          ["modules", "imports", "nitroAutoImports", "scanDirs", "shared"].includes(part),
        ),
      ) &&
      !hasServerFiles(ctx, join(ctx.project.root, "shared", "utils")) &&
      !nitroServerDirs(ctx).some((dir) => hasServerFiles(ctx, join(dir, "utils")));
    ctx.cache.set(key, plain);
    return plain;
  }
}

function combine(first: Origin, second: Origin, selection?: "conditional"): Origin {
  if (first.kind !== second.kind) return UNKNOWN_ORIGIN;
  if (first.kind === "statement") {
    const statement =
      first.statement === second.statement
        ? first.statement
        : selection === "conditional" &&
            (first.statement === "write" || second.statement === "write")
          ? "write"
          : "unknown";
    return { ...first, statement };
  }
  return first;
}

function unwrap(node: AnyNode): AnyNode {
  while (node && WRAPPERS.has(node.type)) node = node.expression ?? node.argument;
  return node;
}

function keyName(key: AnyNode): string | undefined {
  if (key?.type === "Identifier") return key.name;
  return typeof key?.value === "string" ? key.value : undefined;
}

function memberName(node: AnyNode): string | undefined {
  if (!node.computed) return node.property?.name;
  return staticString(node.property);
}

function staticString(node: AnyNode): string | undefined {
  node = unwrap(node);
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

function sqlText(node: AnyNode): string | undefined {
  node = unwrap(node);
  if (node?.type === "TemplateLiteral")
    return node.quasis.map((quasi: AnyNode) => quasi.value.cooked ?? "").join("?");
  return staticString(node);
}

function sqlKind(node: AnyNode): Origin["statement"] {
  const text = sqlText(node);
  if (text !== undefined) {
    if (WRITE_SQL.test(text)) return "write";
    if (READ_SQL.test(text) && !text.trim().replace(/;$/, "").includes(";")) return "read";
  }
  return "unknown";
}

function importSource(declaration: AnyNode): string {
  return typeof declaration?.source?.value === "string" ? declaration.source.value : "";
}

function importedName(specifier: AnyNode): string | undefined {
  if (specifier.type === "ImportDefaultSpecifier") return "default";
  if (specifier.type !== "ImportSpecifier") return undefined;
  return keyName(specifier.imported);
}

function globalName(node: AnyNode): string | undefined {
  node = unwrap(node);
  return node?.type === "Identifier" ? node.name : undefined;
}

function describe(node: AnyNode): string {
  node = unwrap(node);
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "MemberExpression")
    return `${describe(node.object)}.${memberName(node) ?? "[…]"}`;
  if (node?.type === "CallExpression") return `${describe(node.callee)}()`;
  return "…";
}
