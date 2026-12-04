import type { ObjectExpression, TemplateLiteral } from "oxc-parser";
import {
  isFunctionNode as isFunction,
  isNode,
  isNodeOf,
  literalValueOf,
  TYPE_PARENS_CHAIN,
  unwrapExpression as unwrapWrappers,
  type FunctionNode,
  type Node,
  type NodeOf,
  type TypedOr,
} from "../../../../../core/ast.js";
import { findAncestor, walkScriptLocal } from "../shared.js";

export type CallNode = NodeOf<"CallExpression">;
export type MemberNode = NodeOf<"MemberExpression">;

export function resolveHttpMethod(node: Node | null): string | null {
  const value = getStaticString(node);
  return value ? value.toUpperCase() : null;
}

export function getStaticString(node: unknown): string | null {
  const unwrapped = unwrapExpression(node);
  return unwrapped && isMemberExpression(unwrapped)
    ? staticMemberPropertyName(unwrapped)
    : getStaticStringValue(unwrapped);
}

export function getStaticStringValue(node: Node | null): string | null {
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

export function resolveRequestPath(node: Node | null | undefined, requireValueEvidence = false) {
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

export function objectExpression(node: Node | undefined): ObjectExpression | null {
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

export function isMemberExpression(node: Node): node is MemberNode {
  return node.type === "MemberExpression";
}

export function staticMemberPropertyName(node: MemberNode): string | null {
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
