import { visitorKeys } from "oxc-parser";

// Partial: a node type oxc does not list reads as `undefined`, which the fallback below handles.
const parserVisitorKeys: Partial<Record<string, readonly string[]>> = visitorKeys;
/** Every script node type the walker dispatches to Rule visitors. */
export const scriptNodeTypes: ReadonlySet<string> = new Set(Object.keys(parserVisitorKeys));
const ignoredFallbackKeys = new Set([
  "__doctorParent",
  "comments",
  "end",
  "loc",
  "parent",
  "range",
  "start",
  "tokens",
]);

export function getNodeVisitorKeys(node: object): readonly string[] {
  const type: unknown = Reflect.get(node, "type");
  const keys = typeof type === "string" ? parserVisitorKeys[type] : undefined;
  if (keys) return keys;
  return Object.entries(node)
    .filter(([key, value]) => !ignoredFallbackKeys.has(key) && isTraversableChild(value))
    .map(([key]) => key);
}

function isTraversableChild(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(isAstNode);
  return isAstNode(value);
}

function isAstNode(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return typeof (value as { type?: unknown }).type === "string";
}
