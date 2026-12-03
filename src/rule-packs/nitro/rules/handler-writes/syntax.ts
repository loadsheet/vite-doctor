import type { ArrowFunctionExpression, Function as FunctionNode, ObjectProperty } from "oxc-parser";
import {
  propertyKey,
  staticString as coreStaticString,
  TYPE_PARENS_CHAIN,
  TYPE_PARENS_CHAIN_AWAIT,
  unwrapExpression,
  type Node,
  type NodeOf,
  type WrapperSet,
} from "../../../../core/ast.js";

export type FunctionLike = FunctionNode | ArrowFunctionExpression;

// Every wrapper that leaves the value as it is for this walk, including `await` and `f<T>`.
const WRAPPERS: WrapperSet = new Set([...TYPE_PARENS_CHAIN_AWAIT, "TSInstantiationExpression"]);
// The same wrappers without `await`, for telling whether an argument is `undefined`.
const SYNC_WRAPPERS: WrapperSet = new Set([...TYPE_PARENS_CHAIN, "TSInstantiationExpression"]);

export function isFunctionLike(node: Node | null | undefined): node is FunctionLike {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

export function unwrap<T extends Node | null | undefined>(node: T) {
  return unwrapExpression(node, WRAPPERS);
}

export function unwrapSync<T extends Node | null | undefined>(node: T) {
  return unwrapExpression(node, SYNC_WRAPPERS);
}

export function staticString(node: Node | null | undefined): string | undefined {
  return coreStaticString(node, WRAPPERS);
}

/**
 * The name of an object property: its identifier or string key, or a computed constant. Unlike
 * vite-server-runtime's copy, computed keys are read through `WRAPPERS`; unlike
 * no-runtime-config-in-response's, number and boolean keys have no name.
 */
export function staticKey(property: ObjectProperty): string | undefined {
  return property.computed ? staticString(property.key) : propertyKey(property.key, false);
}

/**
 * `b` for `a.b`, `a["b" as const]` and `a.#b`. Kept apart from core `memberName`, which neither
 * unwraps computed keys nor names private fields.
 */
export function memberName(node: NodeOf<"MemberExpression">): string | undefined {
  return node.computed ? staticString(node.property) : node.property.name;
}

export function importSource(declaration: Node): string {
  return declaration.type === "ImportDeclaration" ? declaration.source.value : "";
}

export function importedName(specifier: Node): string | undefined {
  if (specifier.type === "ImportDefaultSpecifier") return "default";
  if (specifier.type !== "ImportSpecifier") return undefined;
  const { imported } = specifier;
  return imported.type === "Identifier" ? imported.name : imported.value;
}

export function globalName(input: Node | null | undefined): string | undefined {
  const node = unwrap(input);
  return node?.type === "Identifier" ? node.name : undefined;
}

/** A short label for the receiver of a call, such as `db.users`. */
export function describe(input: Node | null | undefined): string {
  const node = unwrap(input);
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "MemberExpression")
    return `${describe(node.object)}.${memberName(node) ?? "[…]"}`;
  if (node?.type === "CallExpression") return `${describe(node.callee)}()`;
  return "…";
}
