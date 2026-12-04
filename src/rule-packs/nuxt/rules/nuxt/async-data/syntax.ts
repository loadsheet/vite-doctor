import type { ObjectExpression, TemplateLiteral } from "oxc-parser";
import {
  isFunctionNode as isFunction,
  isNode,
  literalValueOf,
  coercedPropertyKey,
  staticString,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import { findAncestor, walkScriptLocal } from "../shared.js";

export type CallNode = NodeOf<"CallExpression">;
export type MemberNode = NodeOf<"MemberExpression">;

export function resolveHttpMethod(node: Node | null): string | null {
  const value = stringOrMemberName(node);
  return value ? value.toUpperCase() : null;
}

/** A static string, or the static property name of a member expression: `Method.POST` gives `POST`. */
function stringOrMemberName(node: Node | null | undefined): string | undefined {
  const unwrapped = unwrapExpression(node, TYPE_PARENS_CHAIN);
  return unwrapped?.type === "MemberExpression"
    ? coercedPropertyKey(unwrapped.property, unwrapped.computed)
    : staticString(unwrapped);
}

export function resolveRequestPath(node: Node | null | undefined, requireValueEvidence = false) {
  const unwrapped = unwrapExpression(node, TYPE_PARENS_CHAIN);
  if (!unwrapped) return null;
  if (isFunction(unwrapped)) return getReturnedStaticRequestPath(unwrapped, requireValueEvidence);
  if (unwrapped.type === "TemplateLiteral" && unwrapped.expressions.length > 0)
    return templateLiteralPattern(unwrapped);
  return (requireValueEvidence ? staticString(unwrapped) : stringOrMemberName(unwrapped)) || null;
}

export function getObjectPropertyValue(
  objectNode: Node | null | undefined,
  key: string,
): Node | null {
  if (objectNode?.type !== "ObjectExpression") return null;
  for (const property of objectNode.properties) {
    if (property.type === "SpreadElement") continue;
    if (coercedPropertyKey(property.key, property.computed, TYPE_PARENS_CHAIN) === key)
      return property.value;
  }
  return null;
}

export function hasObjectProperty(objectNode: Node | null | undefined, key: string): boolean {
  return Boolean(getObjectPropertyValue(objectNode, key));
}

export function isFalseLiteral(node: Node | null | undefined): boolean {
  return literalValueOf(unwrapExpression(node, TYPE_PARENS_CHAIN)) === false;
}

export function objectExpression(node: Node | undefined): ObjectExpression | null {
  const unwrapped = unwrapExpression(node, TYPE_PARENS_CHAIN);
  return unwrapped?.type === "ObjectExpression" ? unwrapped : null;
}

export function isMemberExpression(node: Node): node is MemberNode {
  return node.type === "MemberExpression";
}

export function isFunctionNode(node: unknown): boolean {
  return isNode(node) && isFunction(node);
}

function getReturnedStaticRequestPath(
  node: FunctionNode,
  requireValueEvidence: boolean,
): string | null {
  const body = unwrapExpression(node.body, TYPE_PARENS_CHAIN);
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
