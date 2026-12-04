import type { ModuleExportName } from "oxc-parser";
import type { ScopeVariable, ScriptScope } from "../../../../../core/internal/script-scope.js";
import {
  declaredVariables,
  scopeNode,
  scopeProgram,
  TYPE_WRAPPERS,
  unwrapExpression,
  type NodeOf,
} from "../../../../../core/ast.js";
import { propertyName } from "../vue-api.js";

export type Shape = "reactive" | "ref";

export interface ExportedState {
  variable: ScopeVariable;
  id: NodeOf<"Identifier">;
  init: NodeOf<"CallExpression">;
  shape: Shape;
  exportNames: string[];
}

const FACTORIES = new Map<string, Shape>([
  ["reactive", "reactive"],
  ["ref", "ref"],
]);
const VUE_SOURCES = new Set(["vue", "@vue/reactivity", "#imports"]);

// Identical to moduleExportName in require-use-prefix/bindings.ts and exportName in
// vite/rules/virtual-ids/modules.ts: core/ast.ts has no home for it yet.
export function exportedName(node: ModuleExportName): string {
  return node.type === "Identifier" ? node.name : node.value;
}

/** Module-scope `const` bindings initialized with Vue's `reactive()` or `ref()` and exported. */
export function exportedStates(scope: ScriptScope): ExportedState[] {
  const exportNames = new Map<string, string[]>();
  const addName = (local: string, exported: string) => {
    const list = exportNames.get(local);
    if (list) list.push(exported);
    else exportNames.set(local, [exported]);
  };
  const declarations: NodeOf<"VariableDeclaration">[] = [];
  for (const statement of scopeProgram(scope).body) {
    if (statement.type === "VariableDeclaration") declarations.push(statement);
    if (statement.type === "ExportNamedDeclaration" && statement.exportKind !== "type") {
      if (statement.declaration?.type === "VariableDeclaration") {
        declarations.push(statement.declaration);
        for (const declarator of statement.declaration.declarations)
          if (declarator.id.type === "Identifier") addName(declarator.id.name, declarator.id.name);
      }
      if (!statement.source)
        for (const specifier of statement.specifiers)
          if (specifier.exportKind !== "type" && specifier.local.type === "Identifier")
            addName(specifier.local.name, exportedName(specifier.exported));
    }
    if (
      statement.type === "ExportDefaultDeclaration" &&
      statement.declaration.type === "Identifier"
    )
      addName(statement.declaration.name, "default");
  }
  const states: ExportedState[] = [];
  for (const declaration of declarations) {
    if (declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== "Identifier") continue;
      const names = exportNames.get(declarator.id.name);
      if (!names) continue;
      const init = unwrapExpression(declarator.init, TYPE_WRAPPERS);
      if (init?.type !== "CallExpression" || init.callee.type !== "Identifier") continue;
      const shape = factoryShape(scope, init.callee);
      if (!shape) continue;
      const variable = declaredVariables(scope, declarator).at(0);
      if (variable) states.push({ variable, id: declarator.id, init, shape, exportNames: names });
    }
  }
  return states;
}

/** `reactive` or `ref` imported from Vue, or the auto-imported global of the same name. */
function factoryShape(scope: ScriptScope, callee: NodeOf<"Identifier">): Shape | undefined {
  const resolved = scope.references.get(callee)?.resolved;
  if (!resolved) return FACTORIES.get(callee.name);
  for (const definition of resolved.defs) {
    if (definition.type !== "ImportBinding") return undefined;
    if (definition.parent.type !== "ImportDeclaration") return undefined;
    if (!VUE_SOURCES.has(definition.parent.source.value)) return undefined;
    const specifier = definition.node;
    if (specifier.type !== "ImportSpecifier") return undefined;
    const imported = propertyName(scopeNode(specifier.imported));
    return imported === undefined ? undefined : FACTORIES.get(imported);
  }
  return undefined;
}
