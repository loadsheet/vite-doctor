/** `a`, `a and b`, `a, b and c`. */
export function formatList(items: string[]) {
  if (items.length <= 1) return items.at(0) ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
