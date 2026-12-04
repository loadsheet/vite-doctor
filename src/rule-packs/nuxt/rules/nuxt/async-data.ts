import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { ObjectExpression, Program, TemplateLiteral } from "oxc-parser";
import type { RuleContext } from "../../../../core/index.js";
import {
  analyzeScriptProgram,
  fileScriptScope,
  perFile,
  type ScopeReference,
} from "../../../../core/internal/script-scope.js";
import {
  findAncestor,
  namePattern,
  resolveLocalCalleeName,
  sourceForNode,
  walkScriptLocal,
} from "./shared.js";
import {
  isFunctionNode as isFunction,
  isNode,
  isNodeOf,
  literalValueOf,
  parentOf,
  TYPE_PARENS_CHAIN,
  unwrapExpression as unwrapWrappers,
  type FunctionNode,
  type Node,
  type NodeOf,
  type TypedOr,
} from "../../../../core/ast.js";

type CallNode = NodeOf<"CallExpression">;
type MemberNode = NodeOf<"MemberExpression">;

const ASYNC_DATA_COMPOSABLES = new Set([
  "useFetch",
  "useLazyFetch",
  "useAsyncData",
  "useLazyAsyncData",
]);

export const FETCH_ASYNC_DATA_COMPOSABLES = new Set(["useFetch", "useLazyFetch"]);

export const MUTATING_METHODS = new Set(["PATCH", "PUT", "DELETE"]);
const WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
const DEFAULT_WRITE_LIKE_PATH_SEGMENTS = [
  "create",
  "save",
  "update",
  "delete",
  "send",
  "submit",
  "trigger",
  "run",
  "job",
  "recalculate",
  "settings",
];

export type ReplayableFindingConfidence =
  | "proven-write"
  | "explicit-replay-risk"
  | "heuristic-side-effect";

export interface AsyncDataRuleOptions {
  readonlyPaths?: string[];
  writeLikePathSegments?: string[];
  sideEffectCallees?: string[];
  allowPreviewBroadEnablementWithExplicitCallbacks?: boolean;
}

export interface AsyncDataCall {
  node: CallNode;
  name: string;
  options: ObjectExpression | null;
  handler: FunctionNode | null;
  method: string | null;
  path: string | null;
  hasImmediateFalse: boolean;
  hasExplicitKey: boolean;
  readonlyMarked: boolean;
}

export interface SideEffectMatch {
  node: Node;
  kind: "mutating-fetch" | "toast" | "navigation" | "refresh" | "store-write" | "analytics";
  confidence: ReplayableFindingConfidence;
  method?: string | null;
  path?: string | null;
}

interface FetchRequest {
  path: string | null;
  method: string | null;
}

// getAsyncDataCall only matches a callee, or a local alias initializer, spelled as one of these
// names. Escapes could spell one without the literal text, so they keep the full check.
const ASYNC_DATA_TEXT_RE = namePattern([
  "useFetch",
  "useLazyFetch",
  "useAsyncData",
  "useLazyAsyncData",
]);
const REQUEST_URL_BASE = "https://example.invalid/";

export function fileMayCallAsyncData(ctx: RuleContext): boolean {
  return ASYNC_DATA_TEXT_RE.test(ctx.file.text);
}

export function asyncDataRuleOptions(ctx: RuleContext): AsyncDataRuleOptions {
  return ctx.options ?? {};
}

export function replayableSeverity(
  confidence: ReplayableFindingConfidence,
  fallback: "warn" | "error" = "warn",
): "warn" | "error" {
  return confidence === "proven-write" ? "error" : fallback;
}

export function getAsyncDataCall(ctx: RuleContext, node: unknown): AsyncDataCall | null {
  if (!isNodeOf(node, "CallExpression")) return null;
  const name = resolveLocalCalleeName(ctx, node);
  if (!name || !ASYNC_DATA_COMPOSABLES.has(name)) return null;
  if (isOtherPackageCall(ctx, node)) return null;
  const options = getAsyncDataOptions(name, node);
  return {
    node,
    name,
    options,
    handler: getAsyncDataHandler(name, node),
    method: resolveHttpMethod(getObjectPropertyValue(options, "method")),
    path: resolveRequestPath(node.arguments.at(0)),
    hasImmediateFalse: isFalseLiteral(getObjectPropertyValue(options, "immediate")),
    hasExplicitKey: hasExplicitAsyncDataKey(name, node, options),
    readonlyMarked: hasReadonlyMarker(ctx, node, options),
  };
}

function importReferences(ctx: RuleContext): Map<number, ScopeReference> {
  return perFile(ctx, "nuxt:async-data-import-references", () => {
    // Boundary: SfcHandle types its descriptor as unknown; @vue/compiler-sfc parsed it.
    const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
    const program = ctx.file.scriptAst;
    if (!descriptor?.script || !descriptor.scriptSetup || !isNodeOf(program, "Program")) {
      const references = fileScriptScope(ctx)?.references.values() ?? [];
      return new Map(Array.from(references, (ref) => [ref.identifier.range[0], ref]));
    }

    const { start, end } = descriptor.scriptSetup.loc;
    const moduleBody: unknown[] = [];
    const setupBody: unknown[] = [];
    for (const statement of program.body) {
      if (
        statement.start >= start.offset &&
        statement.start < end.offset &&
        statement.type !== "ImportDeclaration"
      ) {
        setupBody.push(statement);
      } else {
        moduleBody.push(statement);
      }
    }
    const range = [start.offset, end.offset];
    const setup = {
      type: "FunctionDeclaration",
      id: null,
      params: [],
      range,
      body: { type: "BlockStatement", body: setupBody, range },
    };
    // Boundary: scope analysis reads only the fields this synthetic setup function sets.
    const scoped = { ...program, body: [...moduleBody, setup] } as Program;
    const manager = analyzeScriptProgram(scoped, "module");
    return new Map(
      manager.scopes.flatMap((scope) =>
        scope.references.map((ref) => [ref.identifier.range[0], ref] as const),
      ),
    );
  });
}

function isOtherPackageCall(ctx: RuleContext, call: CallNode): boolean {
  if (call.callee.type !== "Identifier" || !hasOtherPackageImports(ctx)) return false;

  const references = importReferences(ctx);
  const seen = new Set<unknown>();
  let identifier: unknown = call.callee;
  while (isNodeOf(identifier, "Identifier") && !seen.has(identifier)) {
    seen.add(identifier);
    const definition = references.get(identifier.start)?.resolved?.defs.at(0);
    if (definition?.type === "ImportBinding") {
      const { node, parent } = definition;
      return (
        parent.type === "ImportDeclaration" &&
        parent.importKind !== "type" &&
        !(node.type === "ImportSpecifier" && node.importKind === "type") &&
        isOtherPackageSource(parent.source.value)
      );
    }
    if (definition?.type !== "Variable" || definition.node.id.type !== "Identifier") break;
    identifier = definition.node.init;
  }
  return false;
}

function hasOtherPackageImports(ctx: RuleContext): boolean {
  const key = `nuxt:other-package-imports:${ctx.file.hash}`;
  const cached = ctx.cache.get<boolean>(key);
  if (cached !== undefined) return cached;
  const program = ctx.file.scriptAst;
  const hasImports =
    isNodeOf(program, "Program") &&
    program.body.some(
      (statement) =>
        statement.type === "ImportDeclaration" &&
        statement.importKind !== "type" &&
        isOtherPackageSource(statement.source.value) &&
        statement.specifiers.some(
          (specifier) => specifier.type !== "ImportSpecifier" || specifier.importKind !== "type",
        ),
    );
  ctx.cache.set(key, hasImports);
  return hasImports;
}

// `vue`, `@vueuse/core`, `ofetch/node`; not `./x`, `/x`, `~/x`, `@/x`, `#x` or `node:x`.
const PACKAGE_SPECIFIER = /^(?:@[\w.-]+\/)?[\w][\w.-]*(?:\/.*)?$/;
const NUXT_PACKAGE = /^nuxt(?:\/|$)/;

function isOtherPackageSource(source: string): boolean {
  return PACKAGE_SPECIFIER.test(source) && !NUXT_PACKAGE.test(source);
}

function resolveHttpMethod(node: Node | null): string | null {
  const value = getStaticString(node);
  return value ? value.toUpperCase() : null;
}

export function getStaticString(node: unknown): string | null {
  const unwrapped = unwrapExpression(node);
  return unwrapped && isMemberExpression(unwrapped)
    ? staticMemberPropertyName(unwrapped)
    : getStaticStringValue(unwrapped);
}

function getStaticStringValue(node: Node | null): string | null {
  const unwrapped = unwrapExpression(node);
  if (unwrapped?.type === "Literal" && typeof unwrapped.value === "string") return unwrapped.value;
  if (unwrapped?.type === "TemplateLiteral" && unwrapped.expressions.length === 0)
    return templateText(unwrapped);
  return null;
}

/** The text of a template literal without expressions. */
function templateText(node: TemplateLiteral): string | null {
  const quasi = node.quasis.at(0);
  return quasi?.value.cooked ?? quasi?.value.raw ?? null;
}

function resolveRequestPath(node: Node | null | undefined, requireValueEvidence = false) {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) return null;
  if (isFunction(unwrapped)) return getReturnedStaticRequestPath(unwrapped, requireValueEvidence);
  if (unwrapped.type === "TemplateLiteral" && unwrapped.expressions.length > 0)
    return templateLiteralPattern(unwrapped);
  return requireValueEvidence
    ? getStaticStringValue(unwrapped) || null
    : getStaticString(unwrapped);
}

export function getObjectPropertyValue<T>(objectNode: T, key: string): TypedOr<T, Node | null>;
export function getObjectPropertyValue(objectNode: unknown, key: string): Node | null {
  if (!isNodeOf(objectNode, "ObjectExpression")) return null;
  for (const property of objectNode.properties) {
    if (property.type === "SpreadElement") continue;
    if (propertyKeyName(property) === key) return property.value;
  }
  return null;
}

export function hasObjectProperty(objectNode: unknown, key: string): boolean {
  return Boolean(getObjectPropertyValue(objectNode, key));
}

export function isFalseLiteral(node: unknown): boolean {
  return literalValueOf(unwrapExpression(node)) === false;
}

export function hasGlobalRefreshIntentionalMarker(ctx: RuleContext, node: Node): boolean {
  return (
    hasNearbyMarker(ctx, node, "nuxt-doctor: global-refresh-intentional") ||
    hasNearbyGlobalRefreshJustification(ctx, node)
  );
}

export function getDestructuredAsyncDataCommands(call: Node): Set<string> {
  const parent = parentOf(call) ?? call.parent;
  if (parent?.type !== "VariableDeclarator" || parent.id.type !== "ObjectPattern") return new Set();
  const names = new Set<string>();
  for (const property of parent.id.properties) {
    const name = propertyKeyName(property);
    if (name === "execute" || name === "refresh") names.add(name);
  }
  return names;
}

function isQueryLikePath(path: string | null): boolean {
  if (!path) return false;
  return /(?:^|\/)(query|search)(?:\/|$)|\/details\/query(?:\/|$)/i.test(path);
}

export function isReadonlyPath(path: string | null, options: AsyncDataRuleOptions): boolean {
  return Boolean(
    path && (options.readonlyPaths ?? []).some((pattern) => pathMatches(pattern, path)),
  );
}

export function isReadonlyRequestPath(path: string | null, options: AsyncDataRuleOptions): boolean {
  return (
    isReadonlyPath(path, options) || (isQueryLikePath(path) && !isWriteLikePath(path, options))
  );
}

export function hasReadonlyEvidence(
  ctx: RuleContext,
  call: AsyncDataCall,
  options: AsyncDataRuleOptions,
): boolean {
  const requests = FETCH_ASYNC_DATA_COMPOSABLES.has(call.name)
    ? [readonlyRequest(call.node)]
    : handlerFetchRequests(ctx, call.handler);
  if (requests.some(({ method }) => method && MUTATING_METHODS.has(method))) return false;
  if (call.readonlyMarked) return true;
  return (
    requests.length > 0 &&
    requests.every(
      ({ path, method }) =>
        method &&
        (isReadonlyPath(path, options) ||
          (hasKnownPathname(path) &&
            (method === "GET" || isQueryLikePath(path)) &&
            !isWriteLikePath(path, options))),
    )
  );
}

function hasKnownPathname(path: string | null): boolean {
  const pathname = path?.split(/[?#]/, 1)[0] ?? "";
  return pathname === "/" || /[^*/]/.test(pathname);
}

function handlerFetchRequests(ctx: RuleContext, handler: FunctionNode | null): FetchRequest[] {
  const requests: FetchRequest[] = [];
  walkScriptLocal(handler, (node) => {
    if (node.type === "CallExpression" && ctx.helpers.getCalleeName(node) === "$fetch")
      requests.push(readonlyRequest(node));
  });
  return requests;
}

// The method is the last static `method` after any spread or computed key; otherwise unknown (null).
function readonlyRequest(call: CallNode): FetchRequest {
  const path = resolveRequestPath(call.arguments.at(0), true);
  const optionsArgument = call.arguments.at(1);
  if (!optionsArgument) return { path, method: "GET" };
  const options = objectExpression(optionsArgument);
  if (!options) return { path, method: null };
  let method: string | null = "GET";
  for (const property of options.properties) {
    const name = propertyKeyName(property);
    if (!name) method = null;
    else if (name === "method" && property.type === "Property")
      method = getStaticStringValue(property.value)?.toUpperCase() || null;
  }
  return { path, method };
}

/**
 * The pathname a `$fetch()` call requests from this app's own server: a root-relative URL, or one
 * built on `useRequestURL().origin`. `null` when the request may leave the app or is not static.
 */
export function getSameOriginRequestPathname(ctx: RuleContext, call: Node): string | null {
  if (call.type !== "CallExpression" || !isNuxtRequestBinding(ctx, call.callee, "$fetch"))
    return null;
  const options = unwrapExpression(call.arguments.at(1));
  if (
    options &&
    (options.type !== "ObjectExpression" ||
      options.properties.some(
        (property) =>
          property.type !== "Property" ||
          property.kind !== "init" ||
          property.computed ||
          ["baseURL", "baseUrl", "onRequest", "__proto__"].includes(
            propertyKeyName(property) ?? "",
          ),
      ))
  )
    return null;
  const request = unwrapExpression(call.arguments.at(0));
  let path: string | null = null;
  if (request?.type === "TemplateLiteral" && request.expressions.length) {
    const [head, tail] = request.quasis.map((quasi) => quasi.value.cooked ?? "");
    if (
      request.expressions.length === 1 &&
      head === "" &&
      isRequestOrigin(ctx, request.expressions.at(0))
    )
      path = tail;
  } else if (request && !isMemberExpression(request)) {
    path = getStaticStringValue(request);
  }
  if (!path?.startsWith("/") || path.startsWith("//") || path.includes("\\")) return null;
  const url = URL.parse(path, REQUEST_URL_BASE);
  return url?.origin === new URL(REQUEST_URL_BASE).origin ? url.pathname : null;
}

function isRequestOrigin(ctx: RuleContext, node: Node | undefined): boolean {
  const member = unwrapExpression(node);
  if (!member || !isMemberExpression(member) || staticMemberPropertyName(member) !== "origin")
    return false;
  let value = unwrapExpression(member.object);
  if (value?.type === "Identifier") {
    const variable = importReferences(ctx).get(value.start)?.resolved;
    const definition = variable?.defs.length === 1 ? variable.defs.at(0) : undefined;
    if (
      definition?.type !== "Variable" ||
      definition.parent.kind !== "const" ||
      definition.node.id !== definition.name
    )
      return false;
    value = unwrapExpression(definition.node.init);
  }
  return (
    value?.type === "CallExpression" &&
    !value.arguments.length &&
    isNuxtRequestBinding(ctx, value.callee, "useRequestURL")
  );
}

function isNuxtRequestBinding(ctx: RuleContext, callee: Node, name: string): boolean {
  if (callee.type !== "Identifier") return false;
  const reference = importReferences(ctx).get(callee.start);
  if (!reference) return false;
  let exposed = callee.name;
  if (reference.resolved) {
    const definition = reference.resolved.defs.at(0);
    if (reference.resolved.defs.length !== 1 || definition?.type !== "ImportBinding") return false;
    const { node: specifier, parent } = definition;
    if (specifier.type !== "ImportSpecifier" || parent.type !== "ImportDeclaration") return false;
    exposed =
      specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;
    const source = parent.source.value;
    if (source !== "#imports")
      return name === "useRequestURL" && exposed === name && /^(?:#app|nuxt\/app)$/.test(source);
  }
  if (exposed !== name) return false;
  const nuxt = ctx.project.nuxt;
  if (nuxt?.runtimeAutoImportHasResolver) return false;
  const entries = nuxt?.runtimeAutoImportEntries?.filter(
    (entry) => !entry.type && (entry.as ?? entry.name) === name,
  );
  if (entries?.length) {
    const [entry] = entries;
    // split() returns at least one part.
    const from = entry.from.split("/node_modules/").at(-1)!;
    return (
      name === "useRequestURL" &&
      entries.length === 1 &&
      entry.name === name &&
      /^(?:#app(?:\/composables\/url)?|nuxt\/(?:app|dist\/app\/composables\/url(?:\.js)?))$/.test(
        from,
      )
    );
  }
  if (name === "useRequestURL" && nuxt?.autoImportEnabled === false) return false;
  return !reference.resolved;
}

export function isWriteLikePath(path: string | null, options: AsyncDataRuleOptions): boolean {
  if (!path) return false;
  const segments = options.writeLikePathSegments ?? DEFAULT_WRITE_LIKE_PATH_SEGMENTS;
  return path
    .split(/[/?#]+/)
    .flatMap((part) => part.split("-"))
    .some((part) => segments.some((segment) => part.toLowerCase() === segment.toLowerCase()));
}

function getStaticRequestPathname(
  ctx: RuleContext,
  node: Node | undefined,
  options: AsyncDataRuleOptions,
): string | null {
  const request = unwrapExpression(node);
  if (!request || isMemberExpression(request)) return null;
  const prefix =
    request.type === "TemplateLiteral" && request.expressions.length
      ? getKnownTemplatePrefix(ctx, request, options)
      : getStaticString(request);
  return prefix ? (URL.parse(prefix, REQUEST_URL_BASE)?.pathname ?? null) : null;
}

function getKnownTemplatePrefix(
  ctx: RuleContext,
  request: TemplateLiteral,
  options: AsyncDataRuleOptions,
): string | undefined {
  const quasis = request.quasis.map((quasi) => (quasi.value.cooked ?? "").replace(/[\t\n\r]/g, ""));
  let prefix = quasis[0];
  const segments = options.writeLikePathSegments ?? DEFAULT_WRITE_LIKE_PATH_SEGMENTS;
  let placeholder = "^" + "_".repeat(segments.reduce((max, part) => Math.max(max, part.length), 0));
  while (quasis.some((quasi) => quasi.includes(placeholder))) placeholder += "_";
  for (const [index, expression] of request.expressions.entries()) {
    const queryOrFragment = prefix.search(/[?#]/);
    if (queryOrFragment >= 0) {
      prefix = prefix.slice(0, queryOrFragment + 1);
      break;
    }
    const call = encodeURIComponentCall(ctx, expression);
    if (!call) return undefined;
    const argument = unwrapExpression(call.arguments.at(0));
    const value = !argument
      ? "undefined"
      : isMemberExpression(argument)
        ? null
        : getStaticString(argument);
    if (value !== null && value.isWellFormed()) {
      prefix += encodeURIComponent(value) + quasis[index + 1];
      continue;
    }
    const completePrefix = prefix.match(/^.*[/\\]/s)?.[0];
    if (
      !completePrefix ||
      completePrefix.trim() === "/" ||
      completePrefix.trim() === "\\" ||
      !URL.parse(completePrefix, REQUEST_URL_BASE)
    ) {
      return undefined;
    }
    prefix += placeholder + quasis[index + 1];
  }
  return prefix.replace(/^[^?#]*/, (path) =>
    path.replace(/[^/\\]+/g, (segment) => {
      if (!segment.includes(placeholder)) return segment;
      const parts = segment.split(placeholder);
      const literal = parts.join("");
      if (literal.length > 6 || /[^.%2e]/i.test(literal)) return segment;
      const pattern = new RegExp(
        `^${parts
          .filter((part, index) => part || index === 0 || index === parts.length - 1)
          .map((part) => part.replaceAll(".", "\\."))
          .join("[.2e]*")}$`,
        "i",
      );
      if (["..", ".%2e", "%2e.", "%2e%2e"].some((dots) => pattern.test(dots))) return "..";
      if ([".", "%2e"].some((dots) => pattern.test(dots))) return ".";
      return segment;
    }),
  );
}

/** The call when `expression` calls the global `encodeURIComponent`. */
function encodeURIComponentCall(ctx: RuleContext, expression: Node): CallNode | undefined {
  const call = unwrapExpression(expression);
  if (call?.type !== "CallExpression" || call.optional) return undefined;
  const callee = unwrapExpression(call.callee);
  if (callee?.type !== "Identifier" || callee.name !== "encodeURIComponent") return undefined;
  const globalReferences = perFile(ctx, "nuxt:global-encode-uri-component", () => {
    const offsets = new Set<number>();
    for (const reference of fileScriptScope(ctx)?.references.values() ?? []) {
      if (!reference.resolved && reference.identifier.name === "encodeURIComponent")
        offsets.add(reference.identifier.range[0]);
    }
    return offsets;
  });
  return globalReferences.has(callee.start) ? call : undefined;
}

export function collectReplayableSideEffects(
  ctx: RuleContext,
  root: Node | null,
): SideEffectMatch[] {
  if (!root) return [];
  const matches: SideEffectMatch[] = [];
  const options = asyncDataRuleOptions(ctx);
  const extraSideEffectCallees = new Set(options.sideEffectCallees ?? []);
  const storeIdentifiers = collectLocalStoreIdentifiers(ctx);
  const syncInvokedFunctions = collectSyncInvokedNestedFunctions(root);
  walkScriptLocal(root, (node) => {
    if (node === root) return;
    if (isInsideDeferredCallback(root, node)) return;
    if (isInsideUninvokedNestedFunction(root, node, syncInvokedFunctions)) return;
    if (hasDeferredCallbackPrefix(ctx, node)) return;

    if (node.type === "AssignmentExpression" && isStoreMember(node.left, storeIdentifiers)) {
      matches.push({ node, kind: "store-write", confidence: "heuristic-side-effect" });
      return;
    }
    if (node.type !== "CallExpression") return;

    const callee = ctx.helpers.getCalleeName(node) ?? "";
    if (callee === "$fetch") {
      const fetchOptions = objectExpression(node.arguments.at(1));
      const method = resolveHttpMethod(getObjectPropertyValue(fetchOptions, "method"));
      if (method && WRITE_METHODS.has(method)) {
        const request = node.arguments.at(0);
        matches.push({
          node,
          kind: "mutating-fetch",
          method,
          path: resolveRequestPath(request),
          confidence:
            method !== "POST" ||
            isWriteLikePath(getStaticRequestPathname(ctx, request, options), options)
              ? "proven-write"
              : "heuristic-side-effect",
        });
      }
      return;
    }
    if (callee === "toast.add") {
      matches.push({ node, kind: "toast", confidence: "heuristic-side-effect" });
      return;
    }
    if (callee === "navigateTo") {
      matches.push({ node, kind: "navigation", confidence: "heuristic-side-effect" });
      return;
    }
    if (callee === "refreshNuxtData") {
      matches.push({ node, kind: "refresh", confidence: "explicit-replay-risk" });
      return;
    }
    if (callee === "analytics.track" || callee === "trackEvent" || callee === "eventBus.emit") {
      matches.push({ node, kind: "analytics", confidence: "heuristic-side-effect" });
      return;
    }
    if (callee.endsWith(".$patch"))
      matches.push({ node, kind: "store-write", confidence: "heuristic-side-effect" });
    if (extraSideEffectCallees.has(callee))
      matches.push({ node, kind: "analytics", confidence: "heuristic-side-effect" });
  });
  return dedupeSideEffects(matches);
}

export function isInsideRouteHook(ctx: RuleContext, node: Node): boolean {
  return (
    findAncestor(node, (parent) => {
      if (parent.type !== "CallExpression") return false;
      const name = ctx.helpers.getCalleeName(parent) ?? "";
      return /(?:^|\.)afterEach$|(?:^|\.)beforeEach$|(?:^|\.)beforeResolve$/.test(name);
    }) !== null
  );
}

function getAsyncDataOptions(name: string, call: CallNode): ObjectExpression | null {
  if (FETCH_ASYNC_DATA_COMPOSABLES.has(name)) return objectExpression(call.arguments.at(1));
  const first = unwrapExpression(call.arguments.at(0));
  if (isFunction(first)) return objectExpression(call.arguments.at(1));
  return objectExpression(call.arguments.at(2));
}

function getAsyncDataHandler(name: string, call: CallNode): FunctionNode | null {
  if (FETCH_ASYNC_DATA_COMPOSABLES.has(name)) return null;
  const first = unwrapExpression(call.arguments.at(0));
  if (isFunction(first)) return first;
  const second = unwrapExpression(call.arguments.at(1));
  return isFunction(second) ? second : null;
}

function hasExplicitAsyncDataKey(
  name: string,
  call: CallNode,
  options: ObjectExpression | null,
): boolean {
  if (FETCH_ASYNC_DATA_COMPOSABLES.has(name))
    return Boolean(getObjectPropertyValue(options, "key"));
  const first = unwrapExpression(call.arguments.at(0));
  return Boolean(first && !isFunction(first));
}

function hasReadonlyMarker(
  ctx: RuleContext,
  call: CallNode,
  options: ObjectExpression | null,
): boolean {
  if (hasNearbyMarker(ctx, call, "nuxt-doctor: async-data-readonly")) return true;
  const meta = getObjectPropertyValue(options, "meta");
  return literalValueOf(unwrapExpression(getObjectPropertyValue(meta, "readonly"))) === true;
}

function hasNearbyMarker(ctx: RuleContext, node: Node, marker: string): boolean {
  const source = sourceForNode(node, ctx.file.text);
  if (source.includes(marker)) return true;
  const previousLineStart = ctx.file.text.lastIndexOf("\n", Math.max(0, node.start - 2)) + 1;
  const before = ctx.file.text.slice(previousLineStart, node.start);
  return before.includes(marker);
}

function hasNearbyGlobalRefreshJustification(ctx: RuleContext, node: Node): boolean {
  const nearbyLines = ctx.file.text.slice(0, node.start).split(/\r?\n/).slice(-12);
  const comments = nearbyLines
    .map((line) => line.match(/^\s*\/\/\s?(.*)$/)?.[1] ?? "")
    .filter(Boolean)
    .join(" ");
  return /(?:refresh|refetch)\s+(?:all|every|global)[\w\s-]{0,80}(?:async[-\s]?data|data)|(?:global|all|every)[\w\s-]{0,80}(?:async[-\s]?data|data)[\w\s-]{0,80}(?:refresh|refetch)/i.test(
    comments,
  );
}

function objectExpression(node: Node | undefined): ObjectExpression | null {
  const unwrapped = unwrapExpression(node);
  return unwrapped?.type === "ObjectExpression" ? unwrapped : null;
}

/** Strips type syntax, parentheses and optional chains. Anything that is not a node gives `null`. */
export function unwrapExpression<T>(node: T): TypedOr<T, Node | null>;
export function unwrapExpression(node: unknown): Node | null {
  return isNode(node) ? unwrapWrappers(node, TYPE_PARENS_CHAIN) : null;
}

export function propertyKeyName(property: Node): string | null {
  if (property.type !== "Property") return null;
  const key = unwrapExpression(property.key);
  if (!property.computed && key?.type === "Identifier") return key.name;
  if (key?.type === "Literal") return String(key.value);
  if (key?.type === "TemplateLiteral" && key.expressions.length === 0) return templateText(key);
  return null;
}

function isMemberExpression(node: Node): node is MemberNode {
  return node.type === "MemberExpression";
}

function staticMemberPropertyName(node: MemberNode): string | null {
  const { property } = node;
  if (!node.computed && property.type === "Identifier") return property.name;
  if (property.type === "Literal") return String(property.value);
  return null;
}

export function isFunctionNode(node: unknown): boolean {
  return isNode(node) && isFunction(node);
}

function getReturnedStaticRequestPath(
  node: FunctionNode,
  requireValueEvidence: boolean,
): string | null {
  const body = unwrapExpression(node.body);
  if (!body) return null;
  if (body.type !== "BlockStatement") return resolveRequestPath(body, requireValueEvidence);
  const returns = body.body.flatMap((item) => (item.type === "ReturnStatement" ? [item] : []));
  if (returns.length !== 1) return null;
  const [directReturn] = returns;
  if (requireValueEvidence && hasOtherReturn(node, body, directReturn)) return null;
  return resolveRequestPath(directReturn.argument, requireValueEvidence);
}

/** Whether `fn` returns anywhere in `body` other than `directReturn`. */
function hasOtherReturn(fn: FunctionNode, body: Node, directReturn: Node): boolean {
  let found = false;
  walkScriptLocal(body, (item) => {
    if (
      item.type === "ReturnStatement" &&
      item !== directReturn &&
      findAncestor(item, isFunction) === fn
    )
      found = true;
  });
  return found;
}

function templateLiteralPattern(node: TemplateLiteral): string | null {
  if (!node.quasis.length) return null;
  let pattern = "";
  for (const [index, quasi] of node.quasis.entries()) {
    pattern += quasi.value.cooked ?? quasi.value.raw;
    if (index < node.expressions.length) pattern += "*";
  }
  return pattern || null;
}

function isStoreMember(node: Node, storeIdentifiers: ReadonlySet<string>): boolean {
  return (
    isMemberExpression(node) &&
    node.object.type === "Identifier" &&
    storeIdentifiers.has(node.object.name)
  );
}

function isInsideUninvokedNestedFunction(
  root: Node,
  node: Node,
  syncInvokedFunctions: ReadonlySet<Node>,
): boolean {
  let current = parentOf(node) ?? node.parent;
  while (current && current !== root) {
    if (isFunction(current)) {
      const parent = parentOf(current) ?? current.parent;
      if (parent?.type === "CallExpression" && parent.callee !== current) return true;
      return !syncInvokedFunctions.has(current);
    }
    current = parentOf(current) ?? current.parent;
  }
  return false;
}

function isInsideDeferredCallback(root: Node, node: Node): boolean {
  return (
    findAncestor(node, (parent) => {
      if (parent === root || !isFunction(parent)) return false;
      const call = parentOf(parent) ?? parent.parent;
      return call?.type === "CallExpression" && call.callee !== parent;
    }) !== null
  );
}

function hasDeferredCallbackPrefix(ctx: RuleContext, node: Node): boolean {
  const before = ctx.file.text.slice(Math.max(0, node.start - 160), node.start);
  return /(?:onMounted|onBeforeMount|watch|watchEffect|useEventListener|addEventListener)\s*\([^;\n]*=>\s*$/s.test(
    before,
  );
}

function collectLocalStoreIdentifiers(ctx: RuleContext): Set<string> {
  const names = new Set<string>();
  walkScriptLocal(ctx.file.scriptAst, (node) => {
    if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier") return;
    const init = unwrapExpression(node.init);
    const callee = ctx.helpers.getCalleeName(init) ?? "";
    if (/^use[A-Z]\w*Store$/.test(callee)) names.add(node.id.name);
  });
  return names;
}

function collectSyncInvokedNestedFunctions(root: Node): Set<Node> {
  const functionsByName = new Map<string, Node>();
  const invoked = new Set<Node>();

  walkScriptLocal(root, (node) => {
    if (node === root || isInsideUninvokedNestedFunction(root, node, new Set())) return;
    if (node.type === "FunctionDeclaration" && node.id?.name)
      functionsByName.set(node.id.name, node);
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      isFunction(node.init)
    )
      functionsByName.set(node.id.name, node.init);
  });

  walkScriptLocal(root, (node) => {
    if (node === root || isInsideUninvokedNestedFunction(root, node, new Set())) return;
    if (node.type !== "CallExpression") return;
    if (node.callee.type === "Identifier") {
      const fn = functionsByName.get(node.callee.name);
      if (fn) invoked.add(fn);
    }
    if (isFunction(node.callee)) invoked.add(node.callee);
  });

  return invoked;
}

function pathMatches(pattern: string, path: string): boolean {
  if (pattern === path) return true;
  let regex = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === "*" && pattern[i + 1] === "*") {
      regex += ".*";
      i += 1;
      continue;
    }
    if (char === "*") {
      regex += "[^/]*";
      continue;
    }
    regex += char.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${regex}$`).test(path);
}

function dedupeSideEffects(matches: SideEffectMatch[]): SideEffectMatch[] {
  const seen = new Set<string>();
  return matches.filter((match) => {
    const key = `${match.kind}:${match.node.start}:${match.node.end}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
