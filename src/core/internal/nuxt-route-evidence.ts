import type { RuleContext } from "../primitives.js";
import { walkAstFacts } from "./facts.js";
import { parseScriptSync } from "./script.js";
import type { AnyNode } from "../rule-authoring.js";
import { unwrapExpression, TYPE_AND_PARENS } from "../ast.js";

export function preservesNuxtRoutes(ctx: RuleContext, file: string): boolean {
  const text = ctx.fs.readText(file);
  if (text === undefined) return false;
  const { program, errors } = parseScriptSync(file, text, { sourceType: "module" });
  if (errors.length) return false;
  let options: AnyNode = null;
  for (const statement of program.body as AnyNode[]) {
    if (statement.type === "ExportDefaultDeclaration")
      options = unwrapExpression(statement.declaration, TYPE_AND_PARENS);
    if (statement.type !== "ExportNamedDeclaration") continue;
    const defaultExport = statement.specifiers.find(
      (specifier: AnyNode) => (specifier.exported.name ?? specifier.exported.value) === "default",
    );
    if (!defaultExport) continue;
    if (statement.source || defaultExport.local.type !== "Identifier") return false;
    const name = defaultExport.local.name;
    const references = new Set<number>();
    walkAstFacts(program, (node: AnyNode) => {
      if (node.type === "Identifier" && node.name === name) references.add(node.start);
    });
    if (references.size !== 2) return false;
    for (const declaration of program.body as AnyNode[]) {
      if (declaration.type !== "VariableDeclaration") continue;
      for (const binding of declaration.declarations) {
        if (binding.id.type === "Identifier" && binding.id.name === name)
          options = unwrapExpression(binding.init, TYPE_AND_PARENS);
      }
    }
  }
  return (
    options?.type === "ObjectExpression" &&
    options.properties.every((property: AnyNode) => {
      const key = property.type === "Property" && property.kind === "init" && keyName(property);
      return key && key !== "routes" && key !== "__proto__";
    })
  );
}

function keyName(property: AnyNode): string | null {
  if (property.computed) return null;
  const key = property.key;
  if (key?.type === "Identifier") return key.name;
  return typeof key?.value === "string" ? key.value : null;
}
