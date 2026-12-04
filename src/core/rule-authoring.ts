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

export function nearestFunctionOrProgram(
  node: Node | null | undefined,
): FunctionNode | Program | null {
  for (let current = node; current; current = parentOf(current)) {
    if (current.type === "Program" || isFunctionNode(current)) return current;
  }
  return null;
}

/** Visits every node in `node`, through every own field rather than the parser's child keys. */
export function walkScriptLocal(
  node: Node | readonly Node[] | null | undefined,
  visit: (node: Node) => void,
): void {
  walkFields(node, visit);
}

function walkFields(value: unknown, visit: (node: Node) => void): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const child of value) walkFields(child, visit);
    return;
  }
  if (isNode(value)) visit(value);
  for (const [key, child] of Object.entries(value)) {
    if (key !== "__doctorParent") walkFields(child, visit);
  }
}

/** The source text of a script or template node, or "" when it has no offsets. */
export function sourceForNode(node: unknown, source: string) {
  const offsets = nodeOffsets(node);
  return offsets ? source.slice(offsets.start, offsets.end) : "";
}
