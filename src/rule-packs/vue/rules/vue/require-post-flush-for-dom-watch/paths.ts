import { propertyIdentifier, type Node, type NodeOf } from "../../../../../core/ast.js";

type MemberExpression = NodeOf<"MemberExpression">;
type ObjectProperty = NodeOf<"Property">;

/**
 * The property a member reads: `a.b`, `a.#b`, `a["b"]` and `a[0]` (as `"0"`). Kept apart from core
 * `memberName`, which names no number or private key but names `` a[`b`] ``.
 */
export function staticProperty(node: MemberExpression): string | undefined {
  const { property } = node;
  if (!node.computed) return propertyIdentifier(node);
  return property.type === "Literal" &&
    (typeof property.value === "string" || typeof property.value === "number")
    ? String(property.value)
    : undefined;
}

/** `a.b[0]` as its root identifier `a` and the parts `["b", "0"]`. */
export function staticPath(
  input: Node | null | undefined,
): { root: NodeOf<"Identifier">; parts: string[] } | undefined {
  const parts: string[] = [];
  let node = input;
  while (node?.type === "MemberExpression") {
    const property = staticProperty(node);
    if (property === undefined) return undefined;
    parts.unshift(property);
    node = node.object;
  }
  return node?.type === "Identifier" ? { root: node, parts } : undefined;
}

export function pathKey(name: string, parts: string[]): string {
  return JSON.stringify([name, ...parts]);
}

/**
 * The key an object property spells: an identifier, or a literal written plainly or in `[]`. Kept
 * apart from core `propertyKey`, which names no number key but names `` [`a`] ``.
 */
export function literalKey(property: ObjectProperty) {
  const { key } = property;
  if (key.type === "Literal") return key.value;
  return !property.computed && key.type === "Identifier" ? key.name : undefined;
}
