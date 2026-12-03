import { nodeOffsets } from "./internal/utils.js";
import type { Program } from "oxc-parser";
import { type FunctionNode, isFunctionNode, isNode, type Node, parentOf } from "./ast.js";

export { namePattern } from "./internal/name-pattern.js";
export {
  findTemplateAttribute,
  findTemplateDirective,
  startTagEnd,
  templateDirectiveBindings,
  templateExpressionReferences,
  TemplateNodeType,
  walkTemplate,
} from "./internal/template.js";

export type AnyNode = any;

/**
 * `R` for a typed argument. An untyped (`AnyNode`) argument keeps `any`, so packs that still use
 * `AnyNode` keep compiling until they are typed.
 */
type TypedOr<T, R> = 0 extends 1 & T ? T : R;

export function findAncestor<T extends Node | null | undefined>(
  node: T,
  predicate: (current: TypedOr<T, Node>) => boolean,
): TypedOr<T, Node | null>;
export function findAncestor(
  node: Node | null | undefined,
  predicate: (current: Node) => boolean,
): Node | null {
  let current = parentOf(node) ?? node?.parent;
  while (current) {
    if (predicate(current)) return current;
    current = parentOf(current) ?? current.parent;
  }
  return null;
}

export function nearestFunctionOrProgram<T extends Node | null | undefined>(
  node: T,
): TypedOr<T, FunctionNode | Program | null>;
export function nearestFunctionOrProgram(
  node: Node | null | undefined,
): FunctionNode | Program | null {
  for (let current = node; current; current = parentOf(current)) {
    if (current.type === "Program" || isFunctionNode(current)) return current;
  }
  return null;
}

/** Visits every node in `node`, through every own field rather than the parser's child keys. */
export function walkScriptLocal<T>(node: T, visit: (node: TypedOr<T, Node>) => void): void;
export function walkScriptLocal(node: unknown, visit: (node: Node) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkScriptLocal(child, visit);
    return;
  }
  if (isNode(node)) visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key !== "__doctorParent") walkScriptLocal(value, visit);
  }
}

/** The source text of a script or template node, or "" when it has no offsets. */
export function sourceForNode(node: unknown, source: string) {
  const offsets = nodeOffsets(node);
  return offsets ? source.slice(offsets.start, offsets.end) : "";
}
