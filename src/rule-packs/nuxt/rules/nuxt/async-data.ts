import type { ObjectExpression } from "oxc-parser";
import type { RuleContext } from "../../../../core/index.js";
import {
  isFunctionNode as isFunction,
  isNodeOf,
  literalValueOf,
  parentOf,
  coercedPropertyKey,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type FunctionNode,
  type Node,
} from "../../../../core/ast.js";
import { findAncestor, namePattern, resolveLocalCalleeName, sourceForNode } from "./shared.js";
import { isOtherPackageCall } from "./async-data/imports.js";
import { FETCH_ASYNC_DATA_COMPOSABLES } from "./async-data/options.js";
import type { AsyncDataCall } from "./async-data/requests.js";
import {
  getObjectPropertyValue,
  isFalseLiteral,
  objectExpression,
  resolveHttpMethod,
  resolveRequestPath,
  type CallNode,
} from "./async-data/syntax.js";

export {
  asyncDataRuleOptions,
  FETCH_ASYNC_DATA_COMPOSABLES,
  isReadonlyPath,
  isReadonlyRequestPath,
  isWriteLikePath,
  MUTATING_METHODS,
  replayableSeverity,
} from "./async-data/options.js";
export {
  getSameOriginRequestPathname,
  hasReadonlyEvidence,
  type AsyncDataCall,
} from "./async-data/requests.js";
export { collectReplayableSideEffects, type SideEffectMatch } from "./async-data/side-effects.js";
export {
  getObjectPropertyValue,
  hasObjectProperty,
  isFalseLiteral,
  isFunctionNode,
} from "./async-data/syntax.js";

const ASYNC_DATA_COMPOSABLES = new Set([
  "useFetch",
  "useLazyFetch",
  "useAsyncData",
  "useLazyAsyncData",
]);

// getAsyncDataCall only matches a callee, or a local alias initializer, spelled as one of these
// names. Escapes could spell one without the literal text, so they keep the full check.
const ASYNC_DATA_TEXT_RE = namePattern([
  "useFetch",
  "useLazyFetch",
  "useAsyncData",
  "useLazyAsyncData",
]);

export function fileMayCallAsyncData(ctx: RuleContext): boolean {
  return ASYNC_DATA_TEXT_RE.test(ctx.file.text);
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
    if (property.type !== "Property") continue;
    const name = coercedPropertyKey(property.key, property.computed, TYPE_PARENS_CHAIN);
    if (name === "execute" || name === "refresh") names.add(name);
  }
  return names;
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
  const first = unwrapExpression(call.arguments.at(0), TYPE_PARENS_CHAIN);
  if (isFunction(first)) return objectExpression(call.arguments.at(1));
  return objectExpression(call.arguments.at(2));
}

function getAsyncDataHandler(name: string, call: CallNode): FunctionNode | null {
  if (FETCH_ASYNC_DATA_COMPOSABLES.has(name)) return null;
  const first = unwrapExpression(call.arguments.at(0), TYPE_PARENS_CHAIN);
  if (isFunction(first)) return first;
  const second = unwrapExpression(call.arguments.at(1), TYPE_PARENS_CHAIN);
  return isFunction(second) ? second : null;
}

function hasExplicitAsyncDataKey(
  name: string,
  call: CallNode,
  options: ObjectExpression | null,
): boolean {
  if (FETCH_ASYNC_DATA_COMPOSABLES.has(name))
    return Boolean(getObjectPropertyValue(options, "key"));
  const first = unwrapExpression(call.arguments.at(0), TYPE_PARENS_CHAIN);
  return Boolean(first && !isFunction(first));
}

function hasReadonlyMarker(
  ctx: RuleContext,
  call: CallNode,
  options: ObjectExpression | null,
): boolean {
  if (hasNearbyMarker(ctx, call, "nuxt-doctor: async-data-readonly")) return true;
  const meta = getObjectPropertyValue(options, "meta");
  return (
    literalValueOf(
      unwrapExpression(getObjectPropertyValue(meta, "readonly"), TYPE_PARENS_CHAIN),
    ) === true
  );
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
