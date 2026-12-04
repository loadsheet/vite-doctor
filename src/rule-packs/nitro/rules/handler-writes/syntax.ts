import {
  importedName as coreImportedName,
  memberName,
  AWAIT,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type Node,
  type WrapperSet,
} from "../../../../core/ast.js";

export const HANDLER_SYNC_WRAPPERS: WrapperSet = new Set([
  ...TYPE_PARENS_CHAIN,
  "TSInstantiationExpression",
]);
export const HANDLER_WRAPPERS: WrapperSet = new Set([...HANDLER_SYNC_WRAPPERS, ...AWAIT]);

export function importSource(declaration: Node): string {
  return declaration.type === "ImportDeclaration" ? declaration.source.value : "";
}

/** The name an import specifier reads. A namespace import has none. */
export function importedExport(specifier: Node): string | undefined {
  return specifier.type === "ImportSpecifier" || specifier.type === "ImportDefaultSpecifier"
    ? coreImportedName(specifier)
    : undefined;
}

export function globalName(input: Node | null | undefined): string | undefined {
  const node = unwrapExpression(input, HANDLER_WRAPPERS);
  return node?.type === "Identifier" ? node.name : undefined;
}

/** A short label for the receiver of a call, such as `db.users`. */
export function describe(input: Node | null | undefined): string {
  const node = unwrapExpression(input, HANDLER_WRAPPERS);
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "MemberExpression")
    return `${describe(node.object)}.${memberName(node, HANDLER_WRAPPERS) ?? "[…]"}`;
  if (node?.type === "CallExpression") return `${describe(node.callee)}()`;
  return "…";
}
