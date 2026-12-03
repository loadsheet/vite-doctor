import type { SFCDescriptor } from "@vue/compiler-sfc";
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
  type AnyNode,
} from "./shared.js";
import { parentOf } from "../../../../core/ast.js";

export const ASYNC_DATA_COMPOSABLES = new Set([
  "useFetch",
  "useLazyFetch",
  "useAsyncData",
  "useLazyAsyncData",
]);

export const FETCH_ASYNC_DATA_COMPOSABLES = new Set(["useFetch", "useLazyFetch"]);

export const MUTATING_METHODS = new Set(["PATCH", "PUT", "DELETE"]);
export const WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
export const DEFAULT_WRITE_LIKE_PATH_SEGMENTS = [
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
  node: AnyNode;
  name: string;
  options: AnyNode;
  handler: AnyNode;
  method: string | null;
  path: string | null;
  hasImmediateFalse: boolean;
  hasExplicitKey: boolean;
  readonlyMarked: boolean;
}

export interface SideEffectMatch {
  node: AnyNode;
  kind: "mutating-fetch" | "toast" | "navigation" | "refresh" | "store-write" | "analytics";
  confidence: ReplayableFindingConfidence;
  method?: string | null;
  path?: string | null;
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
  return (ctx.options ?? {}) as AsyncDataRuleOptions;
}

export function replayableSeverity(
  confidence: ReplayableFindingConfidence,
  fallback: "warn" | "error" = "warn",
): "warn" | "error" {
  return confidence === "proven-write" ? "error" : fallback;
}

export function getAsyncDataCall(ctx: RuleContext, node: AnyNode): AsyncDataCall | null {
  if (!ctx.helpers.isCall(node)) return null;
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
    path: getStaticRequestPath(node.arguments?.[0]),
    hasImmediateFalse: isFalseLiteral(getObjectPropertyValue(options, "immediate")),
    hasExplicitKey: hasExplicitAsyncDataKey(name, node, options),
    readonlyMarked: hasReadonlyMarker(ctx, node, options),
  };
}

function importReferences(ctx: RuleContext): Map<number, ScopeReference> {
  return perFile(ctx, "nuxt:async-data-import-references", () => {
    const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
    const program = ctx.file.scriptAst as AnyNode;
    if (!descriptor?.script || !descriptor.scriptSetup) {
      const references = fileScriptScope(ctx)?.references.values() ?? [];
      return new Map(Array.from(references, (ref) => [ref.identifier.range[0], ref]));
    }

    const { start, end } = descriptor.scriptSetup.loc;
    const moduleBody = [];
    const setupBody = [];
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
    const manager = analyzeScriptProgram({ ...program, body: [...moduleBody, setup] }, "module");
    return new Map(
      manager.scopes.flatMap((scope) =>
        scope.references.map((ref) => [ref.identifier.range[0], ref] as const),
      ),
    );
  });
}

function isOtherPackageCall(ctx: RuleContext, call: AnyNode): boolean {
  if (call.callee?.type !== "Identifier" || !hasOtherPackageImports(ctx)) return false;

  const references = importReferences(ctx);
  const seen = new Set<AnyNode>();
  let identifier = call.callee;
  while (identifier?.type === "Identifier" && !seen.has(identifier)) {
    seen.add(identifier);
    const definition = references.get(identifier.start ?? identifier.range?.[0])?.resolved?.defs[0];
    if (definition?.type === "ImportBinding") {
      const { node, parent } = definition as { node: AnyNode; parent: AnyNode };
      return (
        parent.importKind !== "type" &&
        node.importKind !== "type" &&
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
  const hasImports = ((ctx.file.scriptAst as AnyNode)?.body ?? []).some(
    (statement: AnyNode) =>
      statement.type === "ImportDeclaration" &&
      statement.importKind !== "type" &&
      isOtherPackageSource(statement.source.value) &&
      statement.specifiers?.some((specifier: AnyNode) => specifier.importKind !== "type"),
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

export function getFetchOptions(call: AnyNode): AnyNode {
  return objectExpression(call?.arguments?.[1]);
}

export function resolveHttpMethod(node: AnyNode): string | null {
  const value = getStaticString(node);
  return value ? value.toUpperCase() : null;
}

export function getStaticString(node: AnyNode): string | null {
  const unwrapped = unwrapExpression(node);
  return unwrapped && isMemberExpression(unwrapped)
    ? staticMemberPropertyName(unwrapped)
    : getStaticStringValue(unwrapped);
}

function getStaticStringValue(node: AnyNode): string | null {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) return null;
  if (
    (unwrapped.type === "Literal" || unwrapped.type === "StringLiteral") &&
    typeof unwrapped.value === "string"
  )
    return unwrapped.value;
  if (unwrapped.type === "TemplateLiteral" && (unwrapped.expressions?.length ?? 0) === 0) {
    const quasi = unwrapped.quasis?.[0];
    return quasi?.value?.cooked ?? quasi?.value?.raw ?? null;
  }
  return null;
}

export function getStaticRequestPath(node: AnyNode): string | null {
  return resolveRequestPath(node);
}

function resolveRequestPath(node: AnyNode, requireValueEvidence = false): string | null {
  const unwrapped = unwrapExpression(node);
  if (!unwrapped) return null;
  if (isFunctionNode(unwrapped))
    return getReturnedStaticRequestPath(unwrapped, requireValueEvidence);
  if (unwrapped.type === "TemplateLiteral" && (unwrapped.expressions?.length ?? 0) > 0)
    return templateLiteralPattern(unwrapped);
  return requireValueEvidence
    ? getStaticStringValue(unwrapped) || null
    : getStaticString(unwrapped);
}

export function getObjectPropertyValue(objectNode: AnyNode, key: string): AnyNode {
  if (!objectNode || objectNode.type !== "ObjectExpression") return null;
  for (const property of objectNode.properties ?? []) {
    if (property.type === "SpreadElement" || property.type === "SpreadProperty") continue;
    if (propertyKeyName(property) === key) return property.value ?? property.argument ?? null;
  }
  return null;
}

export function hasObjectProperty(objectNode: AnyNode, key: string): boolean {
  return Boolean(getObjectPropertyValue(objectNode, key));
}

export function isFalseLiteral(node: AnyNode): boolean {
  const unwrapped = unwrapExpression(node);
  return (
    (unwrapped?.type === "Literal" || unwrapped?.type === "BooleanLiteral") &&
    unwrapped.value === false
  );
}

export function hasGlobalRefreshIntentionalMarker(ctx: RuleContext, node: AnyNode): boolean {
  return (
    hasNearbyMarker(ctx, node, "nuxt-doctor: global-refresh-intentional") ||
    hasNearbyGlobalRefreshJustification(ctx, node)
  );
}

export function getDestructuredAsyncDataCommands(call: AnyNode): Set<string> {
  const parent = parentOf(call) ?? call.parent;
  if (parent?.type !== "VariableDeclarator" || parent.id?.type !== "ObjectPattern")
    return new Set();
  const names = new Set<string>();
  for (const property of parent.id.properties ?? []) {
    const name = propertyKeyName(property);
    if (name === "execute" || name === "refresh") names.add(name);
  }
  return names;
}

export function isQueryLikePath(path: string | null): boolean {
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

function handlerFetchRequests(ctx: RuleContext, handler: AnyNode) {
  const requests: Array<ReturnType<typeof readonlyRequest>> = [];
  walkScriptLocal(handler, (node) => {
    if (ctx.helpers.isCall(node) && ctx.helpers.getCalleeName(node) === "$fetch")
      requests.push(readonlyRequest(node));
  });
  return requests;
}

// The method is the last static `method` after any spread or computed key; otherwise unknown (null).
function readonlyRequest(call: AnyNode) {
  const path = resolveRequestPath(call.arguments?.[0], true);
  const optionsArgument = call.arguments?.[1];
  if (!optionsArgument) return { path, method: "GET" };
  const options = objectExpression(optionsArgument);
  if (!options) return { path, method: null };
  let method: string | null = "GET";
  for (const property of options.properties ?? []) {
    const name = propertyKeyName(property);
    if (name === "method") method = getStaticStringValue(property.value)?.toUpperCase() || null;
    else if (!name) method = null;
  }
  return { path, method };
}

/**
 * The pathname a `$fetch()` call requests from this app's own server: a root-relative URL, or one
 * built on `useRequestURL().origin`. `null` when the request may leave the app or is not static.
 */
export function getSameOriginRequestPathname(ctx: RuleContext, call: AnyNode): string | null {
  if (!isNuxtRequestBinding(ctx, call.callee, "$fetch")) return null;
  const options = unwrapExpression(call.arguments?.[1]);
  if (
    options &&
    (options.type !== "ObjectExpression" ||
      options.properties.some(
        (property: AnyNode) =>
          property.type !== "Property" ||
          property.kind !== "init" ||
          property.computed ||
          ["baseURL", "baseUrl", "onRequest", "__proto__"].includes(
            propertyKeyName(property) ?? "",
          ),
      ))
  )
    return null;
  const request = unwrapExpression(call.arguments?.[0]);
  let path: string | null = null;
  if (request?.type === "TemplateLiteral" && request.expressions.length) {
    const [head, tail] = request.quasis.map((quasi: AnyNode) => quasi.value.cooked ?? "");
    if (
      request.expressions.length === 1 &&
      head === "" &&
      isRequestOrigin(ctx, request.expressions[0])
    )
      path = tail;
  } else if (request && !isMemberExpression(request)) {
    path = getStaticStringValue(request);
  }
  if (!path?.startsWith("/") || path.startsWith("//") || path.includes("\\")) return null;
  const url = URL.parse(path, REQUEST_URL_BASE);
  return url?.origin === new URL(REQUEST_URL_BASE).origin ? url.pathname : null;
}

function isRequestOrigin(ctx: RuleContext, node: AnyNode): boolean {
  const member = unwrapExpression(node);
  if (!member || !isMemberExpression(member) || staticMemberPropertyName(member) !== "origin")
    return false;
  let value = unwrapExpression(member.object);
  if (value?.type === "Identifier") {
    const variable = importReferences(ctx).get(value.start ?? value.range?.[0])?.resolved;
    const definition = variable?.defs.length === 1 ? variable.defs[0] : undefined;
    if (
      definition?.type !== "Variable" ||
      (definition.parent as AnyNode)?.kind !== "const" ||
      (definition.node as AnyNode).id !== definition.name
    )
      return false;
    value = unwrapExpression((definition.node as AnyNode).init);
  }
  return (
    value?.type === "CallExpression" &&
    !value.arguments.length &&
    isNuxtRequestBinding(ctx, value.callee, "useRequestURL")
  );
}

function isNuxtRequestBinding(ctx: RuleContext, callee: AnyNode, name: string): boolean {
  if (callee?.type !== "Identifier") return false;
  const reference = importReferences(ctx).get(callee.start ?? callee.range?.[0]);
  if (!reference) return false;
  let exposed = callee.name;
  if (reference.resolved) {
    const definition = reference.resolved.defs[0];
    if (reference.resolved.defs.length !== 1 || definition?.type !== "ImportBinding") return false;
    const specifier = definition.node as AnyNode;
    if (specifier.type !== "ImportSpecifier") return false;
    exposed = specifier.imported.name ?? specifier.imported.value;
    const source = (definition.parent as AnyNode).source.value;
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
    const from = entry!.from.split("/node_modules/").at(-1)!;
    return (
      name === "useRequestURL" &&
      entries.length === 1 &&
      entry!.name === name &&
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
  node: AnyNode,
  options: AsyncDataRuleOptions,
): string | null {
  const request = unwrapExpression(node);
  if (!request || isMemberExpression(request)) return null;
  const prefix =
    request.type === "TemplateLiteral" && request.expressions?.length
      ? getKnownTemplatePrefix(ctx, request, options)
      : getStaticString(request);
  return prefix ? (URL.parse(prefix, REQUEST_URL_BASE)?.pathname ?? null) : null;
}

function getKnownTemplatePrefix(
  ctx: RuleContext,
  request: AnyNode,
  options: AsyncDataRuleOptions,
): string | undefined {
  const quasis: string[] = request.quasis.map((quasi: AnyNode) =>
    (quasi.value.cooked ?? "").replace(/[\t\n\r]/g, ""),
  );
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
    if (!isEncodedURIComponent(ctx, expression)) return undefined;
    const argument = unwrapExpression(unwrapExpression(expression)?.arguments?.[0]);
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

function isEncodedURIComponent(ctx: RuleContext, expression: AnyNode): boolean {
  const call = unwrapExpression(expression);
  const callee = unwrapExpression(call?.callee);
  if (
    call?.type !== "CallExpression" ||
    call.optional ||
    callee?.type !== "Identifier" ||
    callee.name !== "encodeURIComponent"
  )
    return false;
  const globalReferences = perFile(ctx, "nuxt:global-encode-uri-component", () => {
    const offsets = new Set<number>();
    for (const reference of fileScriptScope(ctx)?.references.values() ?? []) {
      if (!reference.resolved && reference.identifier.name === "encodeURIComponent")
        offsets.add(reference.identifier.range[0]);
    }
    return offsets;
  });
  return globalReferences.has(callee.start);
}

export function collectReplayableSideEffects(ctx: RuleContext, root: AnyNode): SideEffectMatch[] {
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
    if (!ctx.helpers.isCall(node)) return;

    const callee = ctx.helpers.getCalleeName(node) ?? "";
    if (callee === "$fetch") {
      const method = resolveHttpMethod(getObjectPropertyValue(getFetchOptions(node), "method"));
      if (method && WRITE_METHODS.has(method)) {
        const path = getStaticRequestPath(node.arguments?.[0]);
        matches.push({
          node,
          kind: "mutating-fetch",
          method,
          path,
          confidence:
            method !== "POST" ||
            isWriteLikePath(getStaticRequestPathname(ctx, node.arguments?.[0], options), options)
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

export function isInsideRouteHook(ctx: RuleContext, node: AnyNode): boolean {
  return (
    findAncestor(node, (parent) => {
      if (!ctx.helpers.isCall(parent)) return false;
      const name = ctx.helpers.getCalleeName(parent) ?? "";
      return /(?:^|\.)afterEach$|(?:^|\.)beforeEach$|(?:^|\.)beforeResolve$/.test(name);
    }) !== null
  );
}

function getAsyncDataOptions(name: string, call: AnyNode): AnyNode {
  if (FETCH_ASYNC_DATA_COMPOSABLES.has(name)) return objectExpression(call.arguments?.[1]);
  const first = unwrapExpression(call.arguments?.[0]);
  if (isFunctionNode(first)) return objectExpression(call.arguments?.[1]);
  return objectExpression(call.arguments?.[2]);
}

function getAsyncDataHandler(name: string, call: AnyNode): AnyNode {
  if (FETCH_ASYNC_DATA_COMPOSABLES.has(name)) return null;
  const first = unwrapExpression(call.arguments?.[0]);
  if (isFunctionNode(first)) return first;
  const second = unwrapExpression(call.arguments?.[1]);
  return isFunctionNode(second) ? second : null;
}

function hasExplicitAsyncDataKey(name: string, call: AnyNode, options: AnyNode): boolean {
  if (FETCH_ASYNC_DATA_COMPOSABLES.has(name))
    return Boolean(getObjectPropertyValue(options, "key"));
  const first = unwrapExpression(call.arguments?.[0]);
  return Boolean(first && !isFunctionNode(first));
}

function hasReadonlyMarker(ctx: RuleContext, call: AnyNode, options: AnyNode): boolean {
  if (hasNearbyMarker(ctx, call, "nuxt-doctor: async-data-readonly")) return true;
  const meta = getObjectPropertyValue(options, "meta");
  return isTrueLiteral(getObjectPropertyValue(meta, "readonly"));
}

function hasNearbyMarker(ctx: RuleContext, node: AnyNode, marker: string): boolean {
  const source = sourceForNode(node, ctx.file.text);
  if (source.includes(marker)) return true;
  const start = node.start ?? node.range?.[0] ?? 0;
  const previousLineStart = ctx.file.text.lastIndexOf("\n", Math.max(0, start - 2)) + 1;
  const before = ctx.file.text.slice(previousLineStart, start);
  return before.includes(marker);
}

function hasNearbyGlobalRefreshJustification(ctx: RuleContext, node: AnyNode): boolean {
  const start = node.start ?? node.range?.[0] ?? 0;
  const nearbyLines = ctx.file.text.slice(0, start).split(/\r?\n/).slice(-12);
  const comments = nearbyLines
    .map((line) => line.match(/^\s*\/\/\s?(.*)$/)?.[1] ?? "")
    .filter(Boolean)
    .join(" ");
  return /(?:refresh|refetch)\s+(?:all|every|global)[\w\s-]{0,80}(?:async[-\s]?data|data)|(?:global|all|every)[\w\s-]{0,80}(?:async[-\s]?data|data)[\w\s-]{0,80}(?:refresh|refetch)/i.test(
    comments,
  );
}

function objectExpression(node: AnyNode): AnyNode {
  const unwrapped = unwrapExpression(node);
  return unwrapped?.type === "ObjectExpression" ? unwrapped : null;
}

export function unwrapExpression(node: AnyNode): AnyNode {
  let current = node;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ParenthesizedExpression" ||
      current.type === "ChainExpression")
  ) {
    current = current.expression;
  }
  return current ?? null;
}

export function propertyKeyName(property: AnyNode): string | null {
  const key = unwrapExpression(property?.key);
  if (!key) return null;
  if (!property.computed && key.type === "Identifier") return key.name;
  if (key.type === "Literal" || key.type === "StringLiteral") return String(key.value);
  if (key.type === "TemplateLiteral" && (key.expressions?.length ?? 0) === 0) {
    const quasi = key.quasis?.[0];
    return quasi?.value?.cooked ?? quasi?.value?.raw ?? null;
  }
  return null;
}

function isMemberExpression(node: AnyNode): boolean {
  return node.type === "MemberExpression" || node.type === "StaticMemberExpression";
}

function staticMemberPropertyName(node: AnyNode): string | null {
  const property = node.property;
  if (!property) return null;
  if (!node.computed && property.type === "Identifier") return property.name;
  if (property.type === "Literal" || property.type === "StringLiteral")
    return String(property.value);
  return null;
}

export function isFunctionNode(node: AnyNode): boolean {
  return (
    node?.type === "ArrowFunctionExpression" ||
    node?.type === "FunctionExpression" ||
    node?.type === "FunctionDeclaration"
  );
}

function getReturnedStaticRequestPath(node: AnyNode, requireValueEvidence: boolean): string | null {
  const body = unwrapExpression(node.body);
  if (!body) return null;
  if (body.type !== "BlockStatement") return resolveRequestPath(body, requireValueEvidence);
  const returns = (body.body ?? []).filter((item: AnyNode) => item.type === "ReturnStatement");
  if (returns.length !== 1) return null;
  const directReturn = returns[0];
  if (requireValueEvidence) {
    let hasOtherReturn = false;
    walkScriptLocal(body, (item) => {
      if (
        item.type === "ReturnStatement" &&
        item !== directReturn &&
        findAncestor(item, isFunctionNode) === node
      ) {
        hasOtherReturn = true;
      }
    });
    if (hasOtherReturn) return null;
  }
  return resolveRequestPath(directReturn?.argument, requireValueEvidence);
}

function templateLiteralPattern(node: AnyNode): string | null {
  const quasis = node.quasis ?? [];
  if (!quasis.length) return null;
  let pattern = "";
  for (let index = 0; index < quasis.length; index += 1) {
    const quasi = quasis[index];
    pattern += quasi?.value?.cooked ?? quasi?.value?.raw ?? "";
    if (index < (node.expressions?.length ?? 0)) pattern += "*";
  }
  return pattern || null;
}

function isTrueLiteral(node: AnyNode): boolean {
  const unwrapped = unwrapExpression(node);
  return (
    (unwrapped?.type === "Literal" || unwrapped?.type === "BooleanLiteral") &&
    unwrapped.value === true
  );
}

function isStoreMember(node: AnyNode, storeIdentifiers: Set<string>): boolean {
  if (!isMemberExpression(node)) return false;
  const object = node.object;
  return object?.type === "Identifier" && storeIdentifiers.has(object.name);
}

function isInsideUninvokedNestedFunction(
  root: AnyNode,
  node: AnyNode,
  syncInvokedFunctions: Set<AnyNode>,
): boolean {
  let current = parentOf(node) ?? node.parent;
  while (current && current !== root) {
    if (isFunctionNode(current)) {
      const parent = parentOf(current) ?? current.parent;
      if (parent?.type === "CallExpression" && parent.callee !== current) return true;
      return !syncInvokedFunctions.has(current);
    }
    current = parentOf(current) ?? current.parent;
  }
  return false;
}

function isInsideDeferredCallback(root: AnyNode, node: AnyNode): boolean {
  return (
    findAncestor(node, (parent) => {
      if (parent === root || !isFunctionNode(parent)) return false;
      const call = parentOf(parent) ?? parent.parent;
      return call?.type === "CallExpression" && call.callee !== parent;
    }) !== null
  );
}

function hasDeferredCallbackPrefix(ctx: RuleContext, node: AnyNode): boolean {
  const start = node.start ?? node.range?.[0];
  if (typeof start !== "number") return false;
  const before = ctx.file.text.slice(Math.max(0, start - 160), start);
  return /(?:onMounted|onBeforeMount|watch|watchEffect|useEventListener|addEventListener)\s*\([^;\n]*=>\s*$/s.test(
    before,
  );
}

function collectLocalStoreIdentifiers(ctx: RuleContext): Set<string> {
  const names = new Set<string>();
  walkScriptLocal(ctx.file.scriptAst, (node) => {
    if (node.type !== "VariableDeclarator" || node.id?.type !== "Identifier") return;
    const init = unwrapExpression(node.init);
    const callee = ctx.helpers.getCalleeName(init) ?? "";
    if (/^use[A-Z]\w*Store$/.test(callee)) names.add(node.id.name);
  });
  return names;
}

function collectSyncInvokedNestedFunctions(root: AnyNode): Set<AnyNode> {
  const functionsByName = new Map<string, AnyNode>();
  const invoked = new Set<AnyNode>();

  walkScriptLocal(root, (node) => {
    if (node === root || isInsideUninvokedNestedFunction(root, node, new Set())) return;
    if (node.type === "FunctionDeclaration" && node.id?.name)
      functionsByName.set(node.id.name, node);
    if (
      node.type === "VariableDeclarator" &&
      node.id?.type === "Identifier" &&
      isFunctionNode(node.init)
    ) {
      functionsByName.set(node.id.name, node.init);
    }
  });

  walkScriptLocal(root, (node) => {
    if (node === root || isInsideUninvokedNestedFunction(root, node, new Set())) return;
    if (node.type !== "CallExpression") return;
    if (node.callee?.type === "Identifier") {
      const fn = functionsByName.get(node.callee.name);
      if (fn) invoked.add(fn);
    }
    if (isFunctionNode(node.callee)) invoked.add(node.callee);
  });

  return invoked;
}

function pathMatches(pattern: string, path: string): boolean {
  if (pattern === path) return true;
  let regex = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]!;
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
    const key = `${match.kind}:${match.node.start ?? ""}:${match.node.end ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
