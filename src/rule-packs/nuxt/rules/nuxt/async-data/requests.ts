import type { ObjectExpression, TemplateLiteral } from "oxc-parser";
import type { RuleContext } from "../../../../../core/index.js";
import { fileScriptScope, perFile } from "../../../../../core/internal/script-scope.js";
import {
  coercedPropertyKey,
  memberName,
  propertyName,
  scopeNode,
  staticString,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type FunctionNode,
  type Node,
} from "../../../../../core/ast.js";
import { walkScriptLocal } from "../shared.js";
import { importReferences, isNuxtRequestBinding } from "./imports.js";
import {
  DEFAULT_WRITE_LIKE_PATH_SEGMENTS,
  FETCH_ASYNC_DATA_COMPOSABLES,
  hasKnownPathname,
  isQueryLikePath,
  isReadonlyPath,
  isWriteLikePath,
  MUTATING_METHODS,
  type AsyncDataRuleOptions,
} from "./options.js";
import {
  isMemberExpression,
  objectExpression,
  resolveRequestPath,
  type CallNode,
} from "./syntax.js";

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

interface FetchRequest {
  path: string | null;
  method: string | null;
}

const REQUEST_URL_BASE = "https://example.invalid/";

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
    if (property.type !== "Property") {
      method = null;
      continue;
    }
    const name = coercedPropertyKey(property.key, property.computed, TYPE_PARENS_CHAIN);
    if (name === undefined) method = null;
    else if (name === "method")
      method = staticString(property.value, TYPE_PARENS_CHAIN)?.toUpperCase() || null;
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
  const options = unwrapExpression(call.arguments.at(1), TYPE_PARENS_CHAIN);
  if (
    options &&
    (options.type !== "ObjectExpression" ||
      options.properties.some(
        (property) =>
          property.type !== "Property" ||
          property.kind !== "init" ||
          property.computed ||
          ["baseURL", "baseUrl", "onRequest", "__proto__"].includes(propertyName(property) ?? ""),
      ))
  )
    return null;
  const request = unwrapExpression(call.arguments.at(0), TYPE_PARENS_CHAIN);
  let path: string | undefined;
  if (request?.type === "TemplateLiteral" && request.expressions.length) {
    const [head, tail] = request.quasis.map((quasi) => quasi.value.cooked ?? "");
    if (
      request.expressions.length === 1 &&
      head === "" &&
      isRequestOrigin(ctx, request.expressions.at(0))
    )
      path = tail;
  } else if (request && !isMemberExpression(request)) {
    path = staticString(request);
  }
  if (!path?.startsWith("/") || path.startsWith("//") || path.includes("\\")) return null;
  const url = URL.parse(path, REQUEST_URL_BASE);
  return url?.origin === new URL(REQUEST_URL_BASE).origin ? url.pathname : null;
}

function isRequestOrigin(ctx: RuleContext, node: Node | undefined): boolean {
  const member = unwrapExpression(node, TYPE_PARENS_CHAIN);
  if (!member || !isMemberExpression(member) || memberName(member) !== "origin") return false;
  let value: Node | undefined = unwrapExpression(member.object, TYPE_PARENS_CHAIN);
  if (value.type === "Identifier") {
    const variable = importReferences(ctx).get(value.start)?.resolved;
    const definition = variable?.defs.length === 1 ? variable.defs.at(0) : undefined;
    if (
      definition?.type !== "Variable" ||
      definition.parent.kind !== "const" ||
      definition.node.id !== definition.name
    )
      return false;
    value = unwrapExpression(scopeNode(definition.node.init), TYPE_PARENS_CHAIN);
  }
  return (
    value?.type === "CallExpression" &&
    !value.arguments.length &&
    isNuxtRequestBinding(ctx, value.callee, "useRequestURL")
  );
}

export function getStaticRequestPathname(
  ctx: RuleContext,
  node: Node | undefined,
  options: AsyncDataRuleOptions,
): string | null {
  const request = unwrapExpression(node, TYPE_PARENS_CHAIN);
  if (!request || isMemberExpression(request)) return null;
  const prefix =
    request.type === "TemplateLiteral" && request.expressions.length
      ? getKnownTemplatePrefix(ctx, request, options)
      : staticString(request);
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
    const argument = unwrapExpression(call.arguments.at(0), TYPE_PARENS_CHAIN);
    const value = !argument
      ? "undefined"
      : isMemberExpression(argument)
        ? undefined
        : staticString(argument);
    if (value !== undefined && value.isWellFormed()) {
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
  const call = unwrapExpression(expression, TYPE_PARENS_CHAIN);
  if (call.type !== "CallExpression" || call.optional) return undefined;
  const callee = unwrapExpression(call.callee, TYPE_PARENS_CHAIN);
  if (callee.type !== "Identifier" || callee.name !== "encodeURIComponent") return undefined;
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
