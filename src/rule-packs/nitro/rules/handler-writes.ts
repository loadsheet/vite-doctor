import { join, relative, resolve } from "pathe";
import { createRouter } from "radix3";
import type { RuleContext } from "../../../core/index.js";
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
} from "./server-layout.js";

type AnyNode = any;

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
  const handlers = router?.lookup(pathname)?.handlers as RouteHandler[] | undefined;
  if (!handlers) return undefined;
  // h3 prefers a handler registered for the method over one that serves every method.
  const exact = handlers.filter((handler) => handler.method === method);
  const selected = exact.length ? exact : handlers.filter((handler) => !handler.method);
  if (!selected.length || selected.some((handler) => handler.env)) return undefined;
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
    const list = routes.get(route);
    if (list) list.push(handler);
    else routes.set(route, [handler]);
  };
  const manifest = ctx.project.nuxt?.manifest;
  if (manifest?.isCurrent && manifest.resolvedServerHandlers) {
    for (const handler of manifest.resolvedServerHandlers) {
      if (handler.middleware || !handler.route) continue;
      add(handler.route, {
        file: resolve(ctx.project.root, handler.file),
        method: handler.method?.toUpperCase(),
      });
    }
  } else {
    // Without Nitro's resolved handlers, only the file routes of a plain Nuxt server directory
    // are known. Modules and config can register more handlers, so those projects stay unknown.
    if (ctx.project.framework !== "nuxt" || hasCustomScanIgnore(ctx)) return undefined;
    const options = readStaticConfigOptions(ctx, "nuxt");
    if (
      hasUnresolvedNitroConfig(ctx, options) ||
      options.some(({ path }) => EXTRA_HANDLER_OPTIONS.has(path.at(-1)!))
    )
      return undefined;
    for (const serverDir of nitroServerDirs(ctx)) {
      for (const dir of ["api", "routes"]) {
        const root = join(serverDir, dir);
        for (const entry of ctx.fs.readDirRecursive(root) ?? []) {
          const file = join(root, entry);
          const routeFile = nitroRouteFile(ctx, file);
          if (!routeFile || !ctx.fs.stat(file)?.isFile()) continue;
          const suffix = entry.match(ROUTE_SUFFIX);
          const route = nitroFileRoutePath(ctx, routeFile);
          // Handlers that modules register can outrank a catch-all route file.
          if (route.includes("**")) continue;
          add(route, {
            file,
            method: suffix?.[1]?.toUpperCase(),
            env: suffix?.[2],
          });
        }
      }
    }
  }
  return createRouter<{ handlers: RouteHandler[] }>({
    routes: Object.fromEntries([...routes].map(([route, handlers]) => [route, { handlers }])),
  });
}

type FileWrites = { kind: "reads" } | { kind: "writes"; label: string } | { kind: "unknown" };

function handlerFileWrites(ctx: RuleContext, file: string): FileWrites {
  const key = `nitro:handler-writes:${file}`;
  const cached = ctx.cache.get<FileWrites>(key);
  if (cached) return cached;
  const text = ctx.fs.readText(file);
  const scope = text === undefined ? null : analyzeScript(text, scopeDialect(file));
  const result: FileWrites = scope ? new HandlerWrites(scope).run() : { kind: "unknown" };
  ctx.cache.set(key, result);
  return result;
}

// What a value is, as far as the handler's effects go. `data` is request input or a value the
// handler built; methods on it change nothing outside the request. Storage, database and file
// system handles are where writes happen. `pure` is a schema or helper library without effects.
type OriginKind = "data" | "event" | "global" | "pure" | "storage" | "db" | "db-query" | "fs";
interface Origin {
  kind: OriginKind | "unknown";
  label?: string;
}

interface Effect {
  effect: "read" | "write" | "unknown";
  origin: Origin;
  label?: string;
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
  /^(?:h3|#imports|#nitro|nitropack(?:\/runtime)?|nitro(?:\/runtime)?|nitropack\/runtime\/.*|#internal\/nitro.*|@nuxthub\/core.*)$/;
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
const DB_STATEMENTS = new Set(["prepare", "exec", "run", "execute", "all", "first", "raw", "sql"]);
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
  private readonly effects = new WeakMap<AnyNode, Effect>();
  private readonly variableOrigins = new Map<ScopeVariable, Origin>();
  private write: string | undefined;
  private unknown = false;

  constructor(private readonly scope: ScriptScope) {}

  run(): FileWrites {
    const roots = this.handlerRoots();
    if (!roots) return { kind: "unknown" };
    for (const root of roots) {
      this.roots.add(root);
      this.functions.push(root);
    }
    for (let index = 0; index < this.functions.length && !this.write; index++)
      this.walk(this.functions[index].body);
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

  private walk(node: AnyNode) {
    if (!node || typeof node.type !== "string" || this.write) return;
    this.visit(node);
    for (const key of this.scope.visitorKeys[node.type] ?? []) {
      const child = node[key];
      if (Array.isArray(child)) for (const item of child) this.walk(item);
      else this.walk(child);
    }
  }

  private visit(node: AnyNode) {
    switch (node.type) {
      case "CallExpression":
      case "NewExpression":
      case "TaggedTemplateExpression":
        this.record(this.effect(node));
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

  private record({ effect, label }: Effect) {
    if (effect === "write") this.write ??= label;
    else if (effect === "unknown") this.unknown = true;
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
      if (kind !== "data" && kind !== "event") this.unknown = true;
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
      const text = node.quasi.quasis.map((quasi: AnyNode) => quasi.value.cooked ?? "").join("?");
      if (WRITE_SQL.test(text)) return { effect: "write", origin: DATA, label: "a SQL write" };
      const tag = this.origin(node.tag);
      if (tag.kind === "pure") return { effect: "read", origin: tag };
      return tag.kind === "db" && READ_SQL.test(text)
        ? { effect: "read", origin: { kind: "db-query" } }
        : UNKNOWN_EFFECT;
    }
    const callee = unwrap(node.callee);
    if (FUNCTION_TYPES.has(callee?.type)) return READ;
    if (callee?.type === "Identifier") return this.identifierCall(node, callee);
    if (callee?.type === "MemberExpression") return this.memberCall(node, callee);
    return UNKNOWN_EFFECT;
  }

  private identifierCall(node: AnyNode, callee: AnyNode): Effect {
    const variable = this.variable(callee);
    if (!variable) return this.runtimeCall(callee.name, node);
    const def = variable.defs[0];
    if (def?.type === "ImportBinding") {
      const source = importSource(def.parent);
      const imported = importedName(def.node);
      if (RUNTIME_SOURCES.test(source) && imported) return this.runtimeCall(imported, node);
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
    if (!fn) return UNKNOWN_EFFECT;
    if (this.isLocal(variable)) return READ;
    if (!this.followed.has(fn)) {
      this.followed.add(fn);
      this.functions.push(fn);
    }
    // What a same-file helper returns is not traced, so its result is not request data.
    return { effect: "read", origin: UNKNOWN_ORIGIN };
  }

  private runtimeCall(name: string, node: AnyNode): Effect {
    if (RUNTIME_READERS.has(name) || BUILTIN_FUNCTIONS.has(name)) return READ;
    if (RUNTIME_WRITERS.has(name)) return { effect: "write", origin: DATA, label: `${name}()` };
    if (STORAGE_FACTORIES.has(name))
      return { effect: "read", origin: { kind: "storage", label: `${name}()` } };
    if (DB_FACTORIES.has(name))
      return { effect: "read", origin: { kind: "db", label: `${name}()` } };
    if (FETCHERS.has(name)) return this.fetchCall(node, name);
    return UNKNOWN_EFFECT;
  }

  private fetchCall(node: AnyNode, name = "$fetch"): Effect {
    const options = unwrap(node.arguments[1]);
    if (!options) return READ;
    if (options.type !== "ObjectExpression") return UNKNOWN_EFFECT;
    let method = "GET";
    for (const property of options.properties) {
      if (property.type !== "Property" || property.computed) return UNKNOWN_EFFECT;
      if (keyName(property.key) !== "method") continue;
      const value = staticString(property.value);
      if (value === undefined) return UNKNOWN_EFFECT;
      method = value.toUpperCase();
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
      FETCHERS.has(object.name) &&
      !this.variable(object) &&
      (property === "raw" || property === "native")
    )
      return this.fetchCall(node, `${object.name}.${property}`);
    const origin = this.origin(object);
    const label = `${origin.label ?? describe(object)}.${property}()`;
    if (origin.kind !== "global" && node.arguments.some((arg: AnyNode) => isWriteSql(arg)))
      return { effect: "write", origin: { kind: "db-query" }, label };
    switch (origin.kind) {
      case "data":
      case "event":
        return READ;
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
        if (DB_STATEMENTS.has(property) && isReadSql(node.arguments[0]))
          return { effect: "read", origin: { kind: "db-query" } };
        return UNKNOWN_EFFECT;
      case "db-query":
        return { effect: "read", origin };
      case "fs":
        if (FS_WRITES.has(property)) return { effect: "write", origin: DATA, label };
        return FS_READS.has(property) ? READ : UNKNOWN_EFFECT;
      default:
        return UNKNOWN_EFFECT;
    }
  }

  private origin(node: AnyNode): Origin {
    node = unwrap(node);
    switch (node?.type) {
      case undefined:
        return UNKNOWN_ORIGIN;
      case "Literal":
      case "TemplateLiteral":
      case "ObjectExpression":
      case "ArrayExpression":
      case "BinaryExpression":
      case "UnaryExpression":
      case "UpdateExpression":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return DATA;
      case "LogicalExpression":
        return combine(this.origin(node.left), this.origin(node.right));
      case "ConditionalExpression":
        return combine(this.origin(node.consequent), this.origin(node.alternate));
      case "SequenceExpression":
        return this.origin(node.expressions.at(-1));
      case "CallExpression":
      case "NewExpression":
      case "TaggedTemplateExpression":
        return this.effect(node).origin;
      case "MemberExpression": {
        const object = this.origin(node.object);
        if (object.kind === "event")
          return memberName(node) === "context" ? UNKNOWN_ORIGIN : object;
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
        return this.followed.has(def.node) ? UNKNOWN_ORIGIN : DATA;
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

  /** The h3 or Nitro name a callee spells: an auto-import, or an import from a runtime package. */
  private runtimeName(callee: AnyNode): string | undefined {
    callee = unwrap(callee);
    if (callee?.type !== "Identifier") return undefined;
    const variable = this.variable(callee);
    if (!variable) return callee.name;
    const def = variable.defs[0];
    return def?.type === "ImportBinding" && RUNTIME_SOURCES.test(importSource(def.parent))
      ? importedName(def.node)
      : undefined;
  }
}

function combine(first: Origin, second: Origin): Origin {
  return first.kind === second.kind ? first : UNKNOWN_ORIGIN;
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

function isWriteSql(node: AnyNode): boolean {
  const text = sqlText(node);
  return text !== undefined && WRITE_SQL.test(text);
}

function isReadSql(node: AnyNode): boolean {
  const text = sqlText(node);
  return text !== undefined && READ_SQL.test(text);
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
