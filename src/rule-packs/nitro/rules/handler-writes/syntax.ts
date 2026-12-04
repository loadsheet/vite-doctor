import {
  importedName as coreImportedName,
  memberName,
  TYPE_PARENS_CHAIN_AWAIT,
  unwrapExpression,
  type Node,
} from "../../../../core/ast.js";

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
  const node = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
  return node?.type === "Identifier" ? node.name : undefined;
}

/** A short label for the receiver of a call, such as `db.users`. */
export function describe(input: Node | null | undefined): string {
  const node = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "MemberExpression")
    return `${describe(node.object)}.${memberName(node, TYPE_PARENS_CHAIN_AWAIT) ?? "[…]"}`;
  if (node?.type === "CallExpression") return `${describe(node.callee)}()`;
  return "…";
}
