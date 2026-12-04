import type { AnyNode } from "../../../../../core/rule-authoring.js";

export function staticProperty(node: AnyNode): string | undefined {
  const property = node.computed ? node.property.value : node.property.name;
  return typeof property === "string" || typeof property === "number"
    ? String(property)
    : undefined;
}

export function staticPath(node: AnyNode): { root: AnyNode; parts: string[] } | undefined {
  const parts: string[] = [];
  while (node?.type === "MemberExpression") {
    const property = staticProperty(node);
    if (property === undefined) return undefined;
    parts.unshift(property);
    node = node.object;
  }
  if (node?.type === "Identifier") return { root: node, parts };
}

export function pathKey(name: string, parts: string[]): string {
  return JSON.stringify([name, ...parts]);
}
