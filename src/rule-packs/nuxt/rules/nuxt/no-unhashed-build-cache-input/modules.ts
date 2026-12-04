import type { Declaration, ExportSpecifier, ImportDeclarationSpecifier, Program } from "oxc-parser";
import type { TemplateRootNode } from "../../../../../core/index.js";
import { TemplateNodeType, walkTemplate } from "../../../../../core/internal/template.js";
import { isNonReference } from "../nuxt-config-ast.js";
import { walkScriptLocal } from "../shared.js";
import {
  staticString,
  type Node,
  moduleExportName,
  unwrapExpression,
  TYPE_AND_PARENS,
} from "../../../../../core/ast.js";

export const ALL_EXPORTS = "*";

interface ImportUse {
  node: Node;
  specifier: string;
  /** Imported binding names, or null for a side-effect import. */
  names: Set<string> | null;
}

export function importUses(program: Program | null): ImportUse[] {
  const uses: ImportUse[] = [];
  walkScriptLocal(program, (node) => {
    if (
      node.type !== "ImportExpression" &&
      node.type !== "ExportAllDeclaration" &&
      node.type !== "ImportDeclaration" &&
      node.type !== "ExportNamedDeclaration"
    )
      return;
    const source = node.source;
    if (!source) return;
    const specifier = staticString(source);
    if (!specifier) return;
    if (node.type === "ImportExpression") {
      uses.push({ node: source, specifier, names: new Set([ALL_EXPORTS]) });
      return;
    }
    if (node.type === "ExportAllDeclaration") {
      if (node.exportKind !== "type")
        uses.push({ node: source, specifier, names: new Set([ALL_EXPORTS]) });
      return;
    }
    if ((node.type === "ImportDeclaration" ? node.importKind : node.exportKind) === "type") return;
    const specifiers: Array<ImportDeclarationSpecifier | ExportSpecifier> = node.specifiers;
    if (!specifiers.length) {
      uses.push({ node: source, specifier, names: null });
      return;
    }
    const names = new Set<string>();
    for (const item of specifiers) {
      if (item.type === "ImportDefaultSpecifier") names.add("default");
      else if (item.type === "ImportNamespaceSpecifier") names.add(ALL_EXPORTS);
      else {
        if ((item.type === "ImportSpecifier" ? item.importKind : item.exportKind) === "type")
          continue;
        const name = moduleExportName(item.type === "ImportSpecifier" ? item.imported : item.local);
        if (name) names.add(name);
      }
    }
    if (names.size) uses.push({ node: source, specifier, names });
  });
  return uses;
}

export interface ModuleExports {
  values: Set<string>;
  /** `export *` or a re-export whose kind Doctor did not resolve. */
  opaque: boolean;
}

const TYPE_DECLARATIONS = new Set(["TSTypeAliasDeclaration", "TSInterfaceDeclaration"]);

export async function moduleExports(
  program: Program | null,
  resolveExports: (specifier: string) => Promise<ModuleExports | null>,
): Promise<ModuleExports> {
  const body = program?.body ?? [];
  const types = new Set<string>();
  for (const statement of body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    const name = declaration && isTypeDeclaration(declaration) && declarationName(declaration);
    if (name) types.add(name);
    if (statement.type === "ImportDeclaration") {
      for (const item of statement.specifiers) {
        if (
          statement.importKind === "type" ||
          (item.type === "ImportSpecifier" && item.importKind === "type")
        )
          types.add(item.local.name);
      }
    }
  }
  const values = new Set<string>();
  let opaque = false;
  for (const statement of body) {
    if (statement.type === "ExportDefaultDeclaration") {
      const declaration = unwrapExpression(statement.declaration, TYPE_AND_PARENS);
      if (declaration.type === "TSInterfaceDeclaration") continue;
      if (declaration.type === "Identifier" && types.has(declaration.name)) continue;
      values.add("default");
    } else if (statement.type === "TSExportAssignment") {
      values.add("default");
    } else if (statement.type === "ExportAllDeclaration") {
      if (statement.exportKind === "type") continue;
      const source = await resolveExports(statement.source.value);
      if (!source || source.opaque) opaque = true;
      const namespace = statement.exported && moduleExportName(statement.exported);
      if (namespace && source?.values.size) values.add(namespace);
      if (!namespace)
        for (const name of source?.values ?? []) {
          if (name !== "default") values.add(name);
        }
    } else if (statement.type === "ExportNamedDeclaration" && statement.exportKind !== "type") {
      const declaration = statement.declaration;
      if (declaration) {
        if (!isTypeDeclaration(declaration))
          for (const name of declaredValueNames(declaration)) values.add(name);
        continue;
      }
      for (const item of statement.specifiers) {
        if (item.exportKind === "type") continue;
        if (!statement.source && types.has(moduleExportName(item.local))) continue;
        const name = moduleExportName(item.exported);
        if (!name) continue;
        if (statement.source) {
          const source = await resolveExports(statement.source.value);
          if (!source || source.opaque) opaque = true;
          if (!source?.values.has(moduleExportName(item.local))) continue;
        }
        values.add(name);
      }
    }
  }
  return { values, opaque };
}

function isTypeDeclaration(node: Node): boolean {
  return TYPE_DECLARATIONS.has(node.type) || ("declare" in node && node.declare === true);
}

/** The name a declaration's `id` binds; a destructured or string-named `id` has none. */
function declarationName(node: Node): string | undefined {
  const id = "id" in node ? node.id : undefined;
  return id?.type === "Identifier" ? id.name : undefined;
}

function declaredValueNames(declaration: Declaration): string[] {
  if (declaration.type !== "VariableDeclaration") {
    const name = declarationName(declaration);
    return name ? [name] : [];
  }
  const names: string[] = [];
  for (const declarator of declaration.declarations) {
    walkScriptLocal(declarator.id, (node) => {
      if (node.type === "Identifier" && !isNonReference(node)) names.push(node.name);
    });
  }
  return names;
}

/** Names bound by v-for and v-slot, which can shadow an auto-import inside their element. */
export function templateAliases(template: TemplateRootNode): Set<string> {
  const names = new Set<string>();
  walkTemplate(template, (node) => {
    if (node.type !== TemplateNodeType.DIRECTIVE) return;
    const sources =
      node.name === "for"
        ? [node.forParseResult?.value, node.forParseResult?.key, node.forParseResult?.index]
        : node.name === "slot"
          ? [node.exp]
          : [];
    for (const source of sources) {
      for (const match of (source?.content ?? "").matchAll(/[A-Za-z_$][\w$]*/g))
        names.add(match[0]);
    }
  });
  return names;
}
