import type { AnyNode } from "../../../../core/rule-authoring.js";
import { relative } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import {
  analyzeScript,
  type ScopeVariable,
  type ScriptScope,
} from "../../../../core/internal/script-scope.js";
import {
  assignmentOf,
  findLocalStateWrites,
  findSharedStateWrites,
  memberName,
  ownPropertyName,
  parentIndex,
  stateCollections,
  type LocalStateWrite,
  type SharedStateWrite,
} from "../../../../core/internal/shared-state-writes.js";
import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import { unwrapExpression, TYPE_WRAPPERS } from "../../../../core/ast.js";

const RULE_ID = "vue/state/no-external-shared-state-mutation";
const SCRIPT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const FACTORIES = new Map<string, Shape>([
  ["reactive", "reactive"],
  ["ref", "ref"],
]);
const VUE_SOURCES = new Set(["vue", "@vue/reactivity", "#imports"]);
const MAX_LISTED_WRITES = 3;

type Shape = "reactive" | "ref";

interface ExportedState {
  variable: ScopeVariable;
  id: AnyNode;
  init: AnyNode;
  shape: Shape;
  exportNames: string[];
}

interface Mutator {
  label: string;
  name?: string;
  node: AnyNode;
}

const NON_REPLAYABLE_RESET_NODES = new Set([
  "AssignmentExpression",
  "AwaitExpression",
  "CallExpression",
  "NewExpression",
  "Super",
  "TaggedTemplateExpression",
  "ThisExpression",
  "UpdateExpression",
  "YieldExpression",
]);

export const noExternalSharedStateMutation = createRule({
  meta: {
    id: RULE_ID,
    title: "Write shared state through its module's actions",
    category: "state",
    severity: "info",
    confidence: "heuristic-high",
    fixable: false,
    execution: "workspace",
    requires: { vue: true, crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast", "graph"],
    cost: "small",
    docsUrl:
      "https://vuejs.org/guide/scaling-up/state-management.html#simple-state-management-with-reactivity-api",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        const graph = await ctx.inventory.importGraph();
        for (const file of graph.files) {
          if (!SCRIPT_RE.test(file)) continue;
          if (!graph.importersOf(file).length) continue;
          const text = ctx.fs.readText(file);
          if (!text || !/\bexport\b/.test(text) || !/\b(?:reactive|ref)\b/.test(text)) continue;
          const scope = analyzeScript(text, /\.[jt]sx$/.test(file) ? "tsx" : "ts");
          if (!scope) continue;
          const mutatorFunctions = exportedFunctions(scope.ast);
          for (const state of exportedStates(scope)) {
            const collectionAt = stateCollections(scope, state.init.arguments[0]);
            const local = findLocalStateWrites(
              ctx,
              file,
              text,
              scope,
              state.variable,
              state.shape,
              collectionAt,
            );
            const mutators = ownMutators(scope, state, mutatorFunctions, local, text);
            if (!mutators.length) continue;
            const writes = new Map<string, SharedStateWrite>();
            for (const exportName of state.exportNames) {
              const found = await findSharedStateWrites(ctx, graph, {
                file,
                exportName,
                shape: state.shape,
                collectionAt,
              });
              for (const write of found) writes.set(`${write.file}:${write.range.start}`, write);
            }
            const byFile = groupByFile([...writes.values()]);
            if (byFile.size < 2) continue;
            report(ctx, file, text, state, mutators, byFile);
          }
        }
      },
    };
  },
});

function report(
  ctx: RuleContext,
  file: string,
  text: string,
  state: ExportedState,
  mutators: Mutator[],
  byFile: Map<string, SharedStateWrite[]>,
) {
  const path = (target: string) => relative(ctx.project.root, target);
  const name = state.id.name as string;
  const factory = `${state.shape}()`;
  const total = [...byFile.values()].reduce((sum, list) => sum + list.length, 0);
  const files = [...byFile].map(([target, list]) => {
    const shown = [...new Set(list.map(describeWrite))];
    const listed = shown.slice(0, MAX_LISTED_WRITES).join(", ");
    const more =
      shown.length > MAX_LISTED_WRITES ? `, and ${shown.length - MAX_LISTED_WRITES} more` : "";
    return `${path(target)} (${listed}${more})`;
  });
  const names = mutators.map((mutator) => mutator.label);
  const mutatorList =
    names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const range = ctx.helpers.rangeFromOffsets(file, text, state.id.range[0], state.id.range[1]);
  ctx.report(
    diagnostics.VUE0048({
      why: `"${name}" is shared ${factory} state exported from ${path(file)}, which also exports ${mutatorList} to change it, yet ${byFile.size} other files write it directly (${total} ${total === 1 ? "write" : "writes"}): ${files.join("; ")}. Vue's state management guide recommends keeping the actions that mutate shared state in the module that owns it, so every change can be found and traced from one place. Writes scattered across components bypass those actions, along with any rule they enforce.`,
      fix: `Replace each direct write with a call to ${mutatorList}, or add an action to ${path(file)} for a change it does not cover yet and call that. Keep the state in ${path(file)}: do not copy it into each component or move ownership into one component.`,
    }),
    {
      file,
      range,
      evidence: [
        {
          kind: "graph",
          file,
          range,
          summary: `${name} is written directly in ${byFile.size} importing files; ${path(file)} exports ${mutatorList}.`,
        },
      ],
      related: [...byFile.values()].flat().map((write) => ({
        file: write.file,
        range: write.range,
        message: `Writes ${write.target} directly${write.in === "template" ? " in the template" : ""}`,
      })),
    },
  );
}

function describeWrite(write: SharedStateWrite): string {
  const where = write.in === "template" ? " in the template" : "";
  if (write.kind === "v-model") return `v-model on ${write.target}`;
  return `${write.target}${where}`;
}

function groupByFile(writes: SharedStateWrite[]): Map<string, SharedStateWrite[]> {
  const byFile = new Map<string, SharedStateWrite[]>();
  for (const write of writes.sort((a, b) =>
    a.file === b.file ? a.range.start - b.range.start : a.file < b.file ? -1 : 1,
  )) {
    const list = byFile.get(write.file);
    if (list) list.push(write);
    else byFile.set(write.file, [write]);
  }
  return byFile;
}

/** Exported functions and state methods that write the state inside its own module. */
function ownMutators(
  scope: ScriptScope,
  state: ExportedState,
  functions: Mutator[],
  local: LocalStateWrite[],
  text: string,
): Mutator[] {
  const writers = new Set(local.map((write) => write.enclosingFunction));
  const mutators = functions.filter((fn) => writers.has(fn.node));
  const literal =
    state.shape === "reactive"
      ? unwrapExpression(state.init.arguments?.[0], TYPE_WRAPPERS)
      : undefined;
  if (literal?.type === "ObjectExpression") {
    const members = new Map<string, AnyNode>();
    for (const property of literal.properties) {
      const key = property.type === "Property" ? actionKey(scope, property) : undefined;
      if (key === undefined) members.clear();
      else members.set(key, property);
    }
    for (const [key, property] of members) {
      const node = unwrapExpression(property.value, TYPE_WRAPPERS);
      if (property.kind !== "init" || !isFunction(node) || node.generator || !writers.has(node))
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
      .every((write) => restoresInitialValue(scope, state.init.arguments[0], write, text));
  });
  return [...new Map(actionable.map((mutator) => [mutator.label, mutator])).values()];
}

function restoresInitialValue(
  scope: ScriptScope,
  initial: AnyNode,
  write: LocalStateWrite,
  text: string,
): boolean {
  const matches = (initial: AnyNode, value: AnyNode) => {
    initial = unwrapExpression(initial, TYPE_WRAPPERS);
    value = unwrapExpression(value, TYPE_WRAPPERS);
    return (
      !!initial &&
      !!value &&
      text.slice(...(initial.range as [number, number])) ===
        text.slice(...(value.range as [number, number])) &&
      hasMatchingResetNodes(scope, initial, value)
    );
  };
  for (const key of write.path) {
    if (key === null) return false;
    initial = literalValueAt(initial, key);
  }
  const { assignment, targetNode, node } = write;
  if (assignment) {
    return (
      assignment.type === "AssignmentExpression" &&
      assignment.operator === "=" &&
      matches(
        initial,
        assignedValue(assignment.left, assignment.right, targetNode, parentIndex(scope)),
      )
    );
  }
  return (
    node.type === "CallExpression" &&
    node.arguments[0] === targetNode &&
    node.arguments.slice(1).every((argument: AnyNode) => {
      const source = unwrapExpression(argument, TYPE_WRAPPERS);
      return (
        source?.type === "ObjectExpression" &&
        source.properties.every((property: AnyNode) => {
          const key = ownPropertyName(property);
          return (
            key !== null &&
            key !== "__proto__" &&
            property.kind === "init" &&
            matches(literalValueAt(initial, key), property.value)
          );
        })
      );
    })
  );
}

function literalValueAt(node: AnyNode, key: string): AnyNode {
  node = unwrapExpression(node, TYPE_WRAPPERS);
  if (node?.type === "ArrayExpression" && /^(?:0|[1-9]\d*)$/.test(key)) {
    const index = Number(key);
    if (index >= node.elements.length) return undefined;
    if (node.elements.slice(0, index + 1).some((item: AnyNode) => item?.type === "SpreadElement"))
      return undefined;
    return node.elements[index];
  }
  if (node?.type !== "ObjectExpression") return undefined;
  const property = node.properties.findLast((entry: AnyNode) => {
    const name = ownPropertyName(entry);
    return name === null || name === key;
  });
  if (property?.kind === "init" && ownPropertyName(property) === key) return property.value;
}

function assignedValue(
  pattern: AnyNode,
  source: AnyNode,
  target: AnyNode,
  parentOf: ReturnType<typeof parentIndex>,
): AnyNode {
  const path: Array<{ key: string; array?: true }> = [];
  for (let child = target; child !== pattern;) {
    const parent = parentOf(child);
    if (parent?.type === "ArrayPattern") {
      path.push({ key: String(parent.elements.indexOf(child)), array: true });
      child = parent;
    } else if (parent?.type === "Property" && parentOf(parent)?.type === "ObjectPattern") {
      const key = ownPropertyName(parent);
      if (key === null) return undefined;
      path.push({ key });
      child = parentOf(parent);
    } else return undefined;
  }
  for (const { key, array } of path.reverse()) {
    if (array && unwrapExpression(source, TYPE_WRAPPERS)?.type !== "ArrayExpression")
      return undefined;
    source = literalValueAt(source, key);
  }
  return source;
}

function hasMatchingResetNodes(scope: ScriptScope, initial: AnyNode, value: AnyNode): boolean {
  if (!initial || !value) return initial === value;
  if (initial.type !== value.type || NON_REPLAYABLE_RESET_NODES.has(initial.type)) return false;
  if (initial.type === "MemberExpression") {
    const binding = matchingBinding(scope, memberRoot(initial), memberRoot(value));
    return !!binding && hasOnlyLiteralMemberReads(scope, binding);
  }
  if (initial.type === "Identifier") {
    const reference = scope.references.get(initial);
    const other = scope.references.get(value);
    if (!reference?.isValueReference && !other?.isValueReference) return true;
    if (
      initial.name === "undefined" &&
      reference &&
      other &&
      !reference.resolved &&
      !other.resolved
    )
      return true;
    const binding = matchingBinding(scope, initial, value);
    return !!binding && isStaticPrimitive(constInitializer(binding));
  }
  return (scope.visitorKeys[initial.type] ?? []).every((key) => {
    const child = initial[key];
    return Array.isArray(child)
      ? Array.isArray(value[key]) &&
          child.length === value[key].length &&
          child.every((entry, index) => hasMatchingResetNodes(scope, entry, value[key][index]))
      : hasMatchingResetNodes(scope, child, value[key]);
  });
}

function memberRoot(node: AnyNode): AnyNode {
  while (node?.type === "MemberExpression") node = unwrapExpression(node.object, TYPE_WRAPPERS);
  return node;
}

function matchingBinding(scope: ScriptScope, initial: AnyNode, value: AnyNode) {
  const variable = scope.references.get(initial)?.resolved;
  if (variable && variable === scope.references.get(value)?.resolved) return variable;
}

function constInitializer(variable: ScopeVariable): AnyNode {
  const definition = variable.defs.length === 1 ? variable.defs[0] : undefined;
  if (
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.id.type === "Identifier" &&
    !variable.references.some((reference) => reference.isWrite() && !reference.init)
  )
    return unwrapExpression<AnyNode>(definition.node.init, TYPE_WRAPPERS);
}

function isStaticPrimitive(node: AnyNode): boolean {
  node = unwrapExpression(node, TYPE_WRAPPERS);
  if (node?.type === "Literal") return !node.regex;
  if (node?.type === "TemplateLiteral") return node.expressions.length === 0;
  if (node?.type !== "UnaryExpression" || (node.operator !== "+" && node.operator !== "-"))
    return false;
  const argument = unwrapExpression(node.argument, TYPE_WRAPPERS);
  return (
    argument?.type === "Literal" &&
    (typeof argument.value === "number" ||
      (node.operator === "-" && typeof argument.value === "bigint"))
  );
}

function hasOnlyLiteralMemberReads(scope: ScriptScope, variable: ScopeVariable): boolean {
  const initial = constInitializer(variable);
  if (!initial) return false;
  const parentOf = parentIndex(scope);
  const declaration = variable.defs[0]!.parent;
  if (parentOf(declaration)?.type === "ExportNamedDeclaration") return false;
  return variable.references.every((reference) => {
    if (reference.init || !reference.isValueReference) return true;
    let node: AnyNode = reference.identifier;
    let value = initial;
    let parent = parentOf(node);
    while (parent) {
      if (parent.type === "MemberExpression" && parent.object === node) {
        const key = memberName(parent);
        if (key === null) return false;
        value = literalValueAt(value, key);
      } else if (unwrapExpression(parent, TYPE_WRAPPERS) === parent) break;
      node = parent;
      parent = parentOf(node);
    }
    return (
      isStaticPrimitive(value) &&
      !assignmentOf(node, parentOf) &&
      parent?.type !== "UpdateExpression" &&
      !(parent?.type === "UnaryExpression" && parent.operator === "delete")
    );
  });
}

function actionKey(scope: ScriptScope, property: AnyNode): string | undefined {
  let key = unwrapExpression(property.key, TYPE_WRAPPERS);
  if (key?.type === "Identifier") {
    if (!property.computed) return key.name;
    const definitions = scope.references.get(key)?.resolved?.defs;
    const definition = definitions?.length === 1 ? definitions[0] : undefined;
    if (
      definition?.type !== "Variable" ||
      definition.parent.kind !== "const" ||
      definition.node.id.type !== "Identifier"
    )
      return undefined;
    key = unwrapExpression<AnyNode>(definition.node.init, TYPE_WRAPPERS);
  }
  if (key?.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number"))
    return String(key.value);
  return undefined;
}

/** Module-scope `const` bindings initialized with Vue's `reactive()` or `ref()` and exported. */
function exportedStates(scope: NonNullable<ReturnType<typeof analyzeScript>>): ExportedState[] {
  const exportNames = new Map<string, string[]>();
  const addName = (local: string, exported: string) => {
    const list = exportNames.get(local);
    if (list) list.push(exported);
    else exportNames.set(local, [exported]);
  };
  const declarations: AnyNode[] = [];
  for (const statement of scope.ast.body as AnyNode[]) {
    if (statement.type === "VariableDeclaration") declarations.push(statement);
    if (statement.type === "ExportNamedDeclaration" && statement.exportKind !== "type") {
      if (statement.declaration?.type === "VariableDeclaration") {
        declarations.push(statement.declaration);
        for (const declarator of statement.declaration.declarations)
          if (declarator.id?.type === "Identifier") addName(declarator.id.name, declarator.id.name);
      }
      if (!statement.source)
        for (const specifier of statement.specifiers ?? [])
          if (specifier.exportKind !== "type" && specifier.local?.type === "Identifier")
            addName(specifier.local.name, nameOf(specifier.exported));
    }
    if (
      statement.type === "ExportDefaultDeclaration" &&
      statement.declaration?.type === "Identifier"
    )
      addName(statement.declaration.name, "default");
  }
  const states: ExportedState[] = [];
  for (const declaration of declarations) {
    if (declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id?.type !== "Identifier") continue;
      const names = exportNames.get(declarator.id.name);
      if (!names) continue;
      const init = unwrapExpression(declarator.init, TYPE_WRAPPERS);
      if (init?.type !== "CallExpression" || init.callee?.type !== "Identifier") continue;
      const shape = factoryShape(scope, init.callee);
      if (!shape) continue;
      const [variable] = scope.scopeManager.getDeclaredVariables(declarator);
      if (variable) states.push({ variable, id: declarator.id, init, shape, exportNames: names });
    }
  }
  return states;
}

/** `reactive` or `ref` imported from Vue, or the auto-imported global of the same name. */
function factoryShape(
  scope: NonNullable<ReturnType<typeof analyzeScript>>,
  callee: AnyNode,
): Shape | undefined {
  const resolved = scope.references.get(callee)?.resolved;
  if (!resolved) return FACTORIES.get(callee.name);
  for (const definition of resolved.defs) {
    if (definition.type !== "ImportBinding") return undefined;
    const declaration = definition.parent as AnyNode;
    if (!VUE_SOURCES.has(declaration?.source?.value)) return undefined;
    const node = definition.node as AnyNode;
    if (node.type !== "ImportSpecifier") return undefined;
    return FACTORIES.get(nameOf(node.imported));
  }
  return undefined;
}

/** Exported function declarations and `const` function expressions, by exported name. */
function exportedFunctions(program: AnyNode): Mutator[] {
  const locals = new Map<string, AnyNode>();
  const exported: Array<{ local: string; name: string }> = [];
  const result: Mutator[] = [];
  const add = (name: string, node: AnyNode, localName?: string) => {
    if (!node.generator)
      result.push({
        label: name === "default" ? "the default export" : `${name}()`,
        name: name === "default" ? localName : name,
        node,
      });
  };
  const collect = (declaration: AnyNode, isExported: boolean) => {
    if (declaration?.type === "FunctionDeclaration" && declaration.id) {
      locals.set(declaration.id.name, declaration);
      if (isExported) exported.push({ local: declaration.id.name, name: declaration.id.name });
    }
    if (declaration?.type === "VariableDeclaration" && declaration.kind === "const") {
      for (const declarator of declaration.declarations) {
        const init = unwrapExpression(declarator.init, TYPE_WRAPPERS);
        if (declarator.id?.type !== "Identifier" || !isFunction(init)) continue;
        locals.set(declarator.id.name, init);
        if (isExported) exported.push({ local: declarator.id.name, name: declarator.id.name });
      }
    }
  };
  for (const statement of program.body as AnyNode[]) {
    if (statement.type === "ExportNamedDeclaration") {
      if (statement.exportKind === "type") continue;
      collect(statement.declaration, true);
      if (!statement.source)
        for (const specifier of statement.specifiers ?? [])
          if (specifier.exportKind !== "type" && specifier.local?.type === "Identifier")
            exported.push({ local: specifier.local.name, name: nameOf(specifier.exported) });
    } else if (statement.type === "ExportDefaultDeclaration") {
      const declaration = unwrapExpression(statement.declaration, TYPE_WRAPPERS);
      if (isFunction(declaration)) {
        add("default", declaration, declaration.id?.name);
        collect(declaration, false);
      } else if (declaration?.type === "Identifier")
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

function isFunction(node: AnyNode): boolean {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

function nameOf(node: AnyNode): string {
  return node?.type === "Identifier" ? node.name : String(node?.value);
}
