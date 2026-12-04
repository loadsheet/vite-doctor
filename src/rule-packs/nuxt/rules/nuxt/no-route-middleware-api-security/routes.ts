import type { RuleContext } from "../../../../../core/primitives.js";
import type {
  Argument,
  Expression,
  ObjectExpression,
  ObjectPropertyKind,
  Program,
} from "oxc-parser";
import {
  defaultExportOf,
  isFunctionNode,
  isNode,
  type FunctionNode,
  type Node,
} from "../../../../../core/ast.js";
import { parseScriptSync } from "../../../../../core/internal/script.js";
import { exportedName } from "../../../../../core/internal/shared-state-sources.js";
import { guardFunctionVerdict, guardStatement, guardVerdict, isGuardedFunction } from "./guards.js";
import { FUNCTION_TYPES, hasFunctionBinding, hasHandlerBinding } from "./identity.js";
import {
  ON_REQUEST_SOURCES,
  findGuardFunction,
  guardResolver,
  localConst,
  readProjectFile,
  scriptReferences,
  serverImportName,
  serverUtilExports,
  staticPropertyName,
  type GuardResolver,
  type ParsedModule,
} from "./modules.js";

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
      return before < 0 || LINE_BREAK.test(source.charAt(before));
    }),
  );
}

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

// Middleware factories that answer 401 or 403 when the request has no allowed session.
const GUARD_MIDDLEWARE_FACTORIES = new Set(["authMiddleware"]);

const GUARD_MIDDLEWARE_SOURCES = ["@vite-hub/auth/server", "#imports"];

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
  argument: Argument | undefined;
  endpoint: boolean;
  middleware: boolean;
}

function routeDefinition(
  ctx: RuleContext,
  program: Program,
  factory: Node | null | undefined,
): RouteDefinition | undefined {
  if (factory?.type !== "CallExpression" || factory.callee.type !== "Identifier") return undefined;
  const callee = factory.callee;
  const references = scriptReferences(program);
  if (serverImportName(references, callee, ENDPOINT_SOURCES) === "defineEndpoint")
    return { argument: factory.arguments.at(0), endpoint: true, middleware: true };
  const imported = program.body
    .flatMap((node) =>
      node.type === "ImportDeclaration"
        ? node.specifiers.map((specifier) => ({ source: node.source.value, specifier }))
        : [],
    )
    .find(({ specifier }) => specifier.local.name === callee.name);
  const named =
    imported?.specifier.type === "ImportSpecifier"
      ? { source: imported.source, name: exportedName(imported.specifier.imported) }
      : undefined;
  const directFrameworkImport =
    named !== undefined && HANDLER_FACTORY_SOURCES.includes(named.source);
  const name =
    named && (directFrameworkImport || named.source === "#imports") ? named.name : callee.name;
  if (!(directFrameworkImport ? ALL_HANDLER_FACTORIES : handlerFactories(ctx)).has(name))
    return undefined;
  const nativeName = serverImportName(references, callee, ON_REQUEST_SOURCES);
  const middleware =
    nativeName !== undefined &&
    (H3_V1_HANDLER_FACTORIES.includes(nativeName) ||
      H3_V2_HANDLER_FACTORIES.includes(nativeName)) &&
    (runtimeMajor(ctx, "h3") ?? 0) >= 2 &&
    (!ctx.project.runtimeGraph?.nuxtH3MayBeShimmed || imported?.source === "nitro/h3");
  return { argument: factory.arguments.at(0), endpoint: false, middleware };
}

function handlerFromFactory(
  ctx: RuleContext,
  program: Program,
  factory: Node | null | undefined,
): Argument | undefined {
  const argument = routeDefinition(ctx, program, factory)?.argument;
  if (argument?.type !== "ObjectExpression") return argument;
  // Object form: defineHandler({ handler }), defineValidatedHandler({ validate, handler }).
  return objectProperty(argument, "handler");
}

function objectProperty(object: ObjectExpression, name: string): Expression | undefined {
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index];
    if (unknownProperty(property)) return undefined;
    if (property.type === "Property" && staticPropertyName(property) === name)
      return property.kind === "init" ? property.value : undefined;
  }
  return undefined;
}

function unknownProperty(property: ObjectPropertyKind): boolean {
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
      (value) =>
        value.type === "ObjectExpression" &&
        (hasGuardMiddleware(resolver, module, value) ||
          isGuardedHandler(resolver, module, objectProperty(value, "handler"))),
    )
  );
}

function hasGuardMiddleware(
  resolver: GuardResolver,
  module: ParsedModule,
  options: ObjectExpression,
): boolean {
  const middleware = objectProperty(options, "middleware");
  return (
    middleware?.type === "ArrayExpression" &&
    middleware.elements.some((layer) => isGuardLayer(resolver, module, layer, new Set()))
  );
}

// `requireAuth`, `onRequest(requireAdmin)`, `onRequest(async (event) => { ... })`, `authMiddleware()`,
// or a local const bound to one of them.
export function isGuardLayer(
  resolver: GuardResolver,
  module: ParsedModule,
  layer: Node | null | undefined,
  visited: Set<string>,
  allowReturn = true,
): boolean {
  if (layer?.type === "ArrowFunctionExpression" || layer?.type === "FunctionExpression")
    return guardFunctionVerdict(resolver, { module, fn: layer }, allowReturn) !== null;
  const references = scriptReferences(module.program);
  if (layer?.type === "CallExpression") {
    const factory = serverImportName(references, layer.callee, GUARD_MIDDLEWARE_SOURCES);
    // serverImportName names only identifier callees.
    if (
      allowReturn &&
      factory &&
      GUARD_MIDDLEWARE_FACTORIES.has(factory) &&
      layer.callee.type === "Identifier"
    )
      return !serverUtilExports(resolver).has(layer.callee.name);
    return (
      serverImportName(references, layer.callee, ON_REQUEST_SOURCES) === "onRequest" &&
      !serverUtilExports(resolver).has("onRequest") &&
      isGuardLayer(resolver, module, layer.arguments.at(0), visited, false)
    );
  }
  if (layer?.type !== "Identifier" || visited.has(layer.name)) return false;
  visited.add(layer.name);
  if (guardVerdict(resolver, module, layer.name, allowReturn) !== null) return true;
  return isGuardLayer(resolver, module, localConst(references, layer)?.init, visited, allowReturn);
}

function isGuardedHandler(
  resolver: GuardResolver,
  module: ParsedModule,
  handler: Node | null | undefined,
): boolean {
  if (handler?.type === "Identifier")
    return guardVerdict(resolver, module, handler.name, true) !== null;
  return isGuardedFunction(resolver, module, handler, { inlineSession: true });
}

// `route` marks a route handler rather than server middleware: it may be marked public, and a
// project helper that guards before running the route's code protects it.
export function hasGuardOrPublicMarker(
  ctx: RuleContext,
  file: string,
  { route = false } = {},
): boolean {
  try {
    const source = readProjectFile(ctx.fs, file);
    const parsed = parseScriptSync(file, source, { astType: "ts", range: true });
    if (parsed.errors.length) return false;
    if (route && isMarkedPublic(source, parsed.comments)) return true;
    const resolver = guardResolver(ctx);
    const module = { file, program: parsed.program };
    let factory: Node | null | undefined = defaultExportOf(parsed.program);
    const visited = new Set<string>();
    while (factory?.type === "Identifier") {
      const name: string = factory.name;
      if (visited.has(name)) return false;
      visited.add(name);
      const binding = parsed.program.body
        .flatMap((node) =>
          node.type === "VariableDeclaration" && node.kind === "const" ? node.declarations : [],
        )
        .find((node) => node.id.type === "Identifier" && node.id.name === name);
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
  if (!helper || helper.fn.type === "CallExpression" || helper.fn.async || helper.fn.generator)
    return false;
  const fn = helper.fn;
  const names: string[] = [];
  for (const param of fn.params) {
    const binding = param.type === "AssignmentPattern" ? param.left : param;
    if (binding.type !== "Identifier") return false;
    names.push(binding.name);
  }
  let returned: Node | null | undefined = fn.body;
  if (returned?.type === "BlockStatement") {
    const last = returned.body.at(-1);
    const prefix = returned.body.slice(0, -1);
    if (last?.type !== "ReturnStatement" || containsReturn(prefix) || references(prefix, names))
      return false;
    returned = last.argument;
  }
  if (
    returned?.type !== "CallExpression" ||
    returned.callee.type !== "Identifier" ||
    hasFunctionBinding(fn, returned.callee.name) ||
    references(returned.arguments.slice(1), names)
  )
    return false;
  const handler = handlerFromFactory(resolver.ctx, helper.module.program, returned);
  if (handler?.type !== "ArrowFunctionExpression" && handler?.type !== "FunctionExpression")
    return false;
  const event = handler.params.at(0);
  if (event?.type !== "Identifier" || hasHandlerBinding(handler, event.name)) return false;
  const guardsFirst = (scope: FunctionNode, enclosing: FunctionNode[]): boolean => {
    if (scope.body?.type !== "BlockStatement") return false;
    const index = guardStatement(resolver, helper.module, scope, event.name, enclosing);
    return index >= 0 && !references(scope.body.body.slice(0, index + 1), names);
  };
  if (guardsFirst(handler, [fn])) return true;
  let body: Node | null | undefined = handler.body;
  if (body?.type === "BlockStatement") {
    const only = body.body.at(0);
    if (body.body.length !== 1 || only?.type !== "ReturnStatement") return false;
    body = only.argument;
  }
  if (body?.type === "AwaitExpression") body = body.argument;
  if (body?.type !== "CallExpression" || body.callee.type !== "Identifier") return false;
  const call = body;
  const wrapper = body.callee.name;
  if (
    [fn, handler].some((scope) => hasFunctionBinding(scope, wrapper)) ||
    call.arguments.some((argument) => argument.type === "SpreadElement")
  )
    return false;
  // An argument is never a declaration, so this keeps arrow and function expressions.
  const callbacks = call.arguments.filter(isFunctionNode);
  const callback = callbacks.at(0);
  return (
    callbacks.length === 1 &&
    callback !== undefined &&
    call.arguments.every((argument) => argument === callback || !references(argument, names)) &&
    !hasFunctionBinding(callback, event.name) &&
    guardsFirst(callback, [handler, fn]) &&
    returnsWrapperCallback(resolver, helper.module, wrapper, call.arguments.indexOf(callback))
  );
}

function containsReturn(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(containsReturn);
  if (isNode(node)) {
    if (node.type === "ReturnStatement") return true;
    if (FUNCTION_TYPES.has(node.type)) return false;
  }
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
    wrapper.type === "CallExpression" ||
    wrapper.generator ||
    wrapper.params.some((param) => param.type !== "Identifier")
  )
    return false;
  const param = wrapper.params.at(index);
  const action = param?.type === "Identifier" ? param.name : undefined;
  if (!action || hasHandlerBinding(wrapper, action)) return false;
  const returnsAction = (node: Node | null | undefined): boolean => {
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

function references(node: unknown, names: string[]): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((item) => references(item, names));
  if (isNode(node)) {
    if (node.type === "Identifier") return names.includes(node.name);
    if (node.type === "MemberExpression" && !node.computed) return references(node.object, names);
    if (node.type === "Property" && !node.computed) return references(node.value, names);
  }
  return Object.entries(node).some(
    ([key, value]) =>
      key !== "parent" && value && typeof value === "object" && references(value, names),
  );
}
