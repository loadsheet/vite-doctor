import type { RuleContext } from "../primitives.js";
import { walkAstFacts } from "./facts.js";
import { parseScriptSync } from "./script.js";
import type { ModuleExportName, ObjectProperty } from "oxc-parser";
import { unwrapExpression, TYPE_AND_PARENS, type Node } from "../ast.js";

export function preservesNuxtRoutes(ctx: RuleContext, file: string): boolean {
  const text = ctx.fs.readText(file);
  if (text === undefined) return false;
  const { program, errors } = parseScriptSync(file, text, { sourceType: "module" });
  if (errors.length) return false;
  let options: Node | null = null;
  for (const statement of program.body) {
    if (statement.type === "ExportDefaultDeclaration")
      options = unwrapExpression(statement.declaration, TYPE_AND_PARENS);
    if (statement.type !== "ExportNamedDeclaration") continue;
    const defaultExport = statement.specifiers.find(
      (specifier) => exportName(specifier.exported) === "default",
    );
    if (!defaultExport) continue;
    if (statement.source || defaultExport.local.type !== "Identifier") return false;
    const name = defaultExport.local.name;
    const references = new Set<number>();
    walkAstFacts(program, (node) => {
      if (node.type === "Identifier" && node.name === name) references.add(node.start);
    });
    if (references.size !== 2) return false;
    for (const declaration of program.body) {
      if (declaration.type !== "VariableDeclaration") continue;
      for (const binding of declaration.declarations) {
        if (binding.id.type === "Identifier" && binding.id.name === name)
          options = unwrapExpression(binding.init, TYPE_AND_PARENS);
      }
    }
  }
  return (
    options?.type === "ObjectExpression" &&
    options.properties.every((property) => {
      const key = property.type === "Property" && property.kind === "init" && keyName(property);
      return key && key !== "routes" && key !== "__proto__";
    })
  );
}

function exportName(name: ModuleExportName): string {
  return name.type === "Literal" ? name.value : name.name;
}

function keyName(property: ObjectProperty): string | null {
  if (property.computed) return null;
  const key = property.key;
  if (key.type === "Identifier") return key.name;
  return key.type === "Literal" && typeof key.value === "string" ? key.value : null;
}
