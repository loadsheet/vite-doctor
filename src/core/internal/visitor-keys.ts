import * as oxcParser from "oxc-parser";

type VisitorKeyMap = Record<string, readonly string[]>;

const parserVisitorKeys = isVisitorKeyMap((oxcParser as { visitorKeys?: unknown }).visitorKeys)
  ? (oxcParser as { visitorKeys: VisitorKeyMap }).visitorKeys
  : {};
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

function isVisitorKeyMap(value: unknown): value is VisitorKeyMap {
  if (!value || typeof value !== "object") return false;
  return Object.values(value).every(
    (keys) => Array.isArray(keys) && keys.every((key) => typeof key === "string"),
  );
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
