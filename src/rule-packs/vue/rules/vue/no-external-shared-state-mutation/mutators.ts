import type { Program } from "oxc-parser";
import type { LocalStateWrite } from "../../../../../core/internal/shared-state-writes.js";
import type { ScriptScope } from "../../../../../core/internal/script-scope.js";
import {
  isFunctionNode,
  scopeNode,
  TYPE_WRAPPERS,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
  moduleExportName,
} from "../../../../../core/ast.js";
import { restoresInitialValue } from "./reset.js";
import { type ExportedState } from "./states.js";

export interface Mutator {
  label: string;
  name?: string;
  node: FunctionNode;
}

/** Exported function declarations and `const` function expressions, by exported name. */
export function exportedFunctions(program: Program): Mutator[] {
  const locals = new Map<string, FunctionNode>();
  const exported: Array<{ local: string; name: string }> = [];
  const result: Mutator[] = [];
  const add = (name: string, node: FunctionNode, localName?: string) => {
    if (!node.generator)
      result.push({
        label: name === "default" ? "the default export" : `${name}()`,
        name: name === "default" ? localName : name,
        node,
      });
  };
  const collect = (declaration: Node | null | undefined, isExported: boolean) => {
    if (declaration?.type === "FunctionDeclaration" && declaration.id) {
      locals.set(declaration.id.name, declaration);
      if (isExported) exported.push({ local: declaration.id.name, name: declaration.id.name });
    }
    if (declaration?.type === "VariableDeclaration" && declaration.kind === "const") {
      for (const declarator of declaration.declarations) {
        const init = unwrapExpression(declarator.init, TYPE_WRAPPERS);
        if (declarator.id.type !== "Identifier" || !isFunctionNode(init)) continue;
        locals.set(declarator.id.name, init);
        if (isExported) exported.push({ local: declarator.id.name, name: declarator.id.name });
      }
    }
  };
  for (const statement of program.body) {
    if (statement.type === "ExportNamedDeclaration") {
      if (statement.exportKind === "type") continue;
      collect(statement.declaration, true);
      if (!statement.source)
        for (const specifier of statement.specifiers)
          if (specifier.exportKind !== "type" && specifier.local.type === "Identifier")
            exported.push({
              local: specifier.local.name,
              name: moduleExportName(specifier.exported),
            });
    } else if (statement.type === "ExportDefaultDeclaration") {
      const declaration = unwrapExpression(statement.declaration, TYPE_WRAPPERS);
      if (isFunctionNode(declaration)) {
        const name = declaration.type === "ArrowFunctionExpression" ? undefined : declaration.id;
        add("default", declaration, name?.name);
        collect(declaration, false);
      } else if (declaration.type === "Identifier")
        exported.push({ local: declaration.name, name: "default" });
    } else {
      collect(statement, false);
    }
  }
  for (const { local, name } of exported) {
    const node = locals.get(local);
    if (node) add(name, node, local);
  }
  return result;
}

/** Exported functions and state methods that write the state inside its own module. */
export function ownMutators(
  scope: ScriptScope,
  state: ExportedState,
  functions: Mutator[],
  local: LocalStateWrite[],
  text: string,
): Mutator[] {
  const writers = new Set(local.map((write) => write.enclosingFunction));
  const mutators = functions.filter((fn) => writers.has(fn.node));
  const initial = state.init.arguments.at(0);
  const literal = state.shape === "reactive" ? unwrapExpression(initial, TYPE_WRAPPERS) : undefined;
  if (literal?.type === "ObjectExpression") {
    const members = new Map<string, NodeOf<"Property">>();
    for (const property of literal.properties) {
      const key = property.type === "Property" ? actionKey(scope, property) : undefined;
      if (property.type !== "Property" || key === undefined) members.clear();
      else members.set(key, property);
    }
    for (const [key, property] of members) {
      const node = unwrapExpression(property.value, TYPE_WRAPPERS);
      if (property.kind !== "init" || !isFunctionNode(node) || node.generator || !writers.has(node))
        continue;
      const exported = state.exportNames.find((name) => name !== "default");
      const member =
        /^[$\w]+$/u.test(key) && !/^\d/u.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
      mutators.push({
        label: exported === undefined ? `${key}() on the default export` : `${exported}${member}()`,
        name: key,
        node,
      });
    }
  }
  const actionable = mutators.filter(({ name, node }) => {
    if (!name || !/^reset(?:$|[A-Z_0-9])/.test(name)) return true;
    return !local
      .filter((write) => write.enclosingFunction === node)
      .every((write) => restoresInitialValue(scope, initial, write, text));
  });
  return [...new Map(actionable.map((mutator) => [mutator.label, mutator])).values()];
}

function actionKey(scope: ScriptScope, property: NodeOf<"Property">): string | undefined {
  let key: Node | null | undefined = unwrapExpression(property.key, TYPE_WRAPPERS);
  if (key.type === "Identifier") {
    if (!property.computed) return key.name;
    const definitions = scope.references.get(key)?.resolved?.defs;
    const definition = definitions?.length === 1 ? definitions.at(0) : undefined;
    if (
      definition?.type !== "Variable" ||
      definition.parent.kind !== "const" ||
      definition.node.id.type !== "Identifier"
    )
      return undefined;
    key = unwrapExpression(scopeNode(definition.node.init), TYPE_WRAPPERS);
  }
  if (key?.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number"))
    return String(key.value);
  return undefined;
}
