import { isNode, type Node, type NodeOf } from "../../../../core/ast.js";
import { getNodeVisitorKeys } from "../../../../core/internal/visitor-keys.js";
import { type Binding, expression } from "../local-evidence.js";
import { type FunctionNode, isFunctionNode } from "../shared.js";
import { globalPath, onPath, sameStableValue, stableBinding } from "./guards.js";
import { type InheritedKeyState, PROTOTYPE_NAMES, SAFE_TYPEOF } from "./state.js";

type MaybeNode = Node | null | undefined;

export function calleeText(node: MaybeNode): string {
  const value = expression(node);
  if (value?.type === "Identifier") return value.name;
  if (value?.type === "MemberExpression" && !value.computed)
    return `${calleeText(value.object)}.${value.property.name}`;
  return "";
}

// `${name}.webhook` can never spell toString or constructor; `${name}` can.
export function templateCanBeInherited(node: NodeOf<"TemplateLiteral">): boolean {
  const parts: string[] = node.quasis.map((quasi) =>
    (quasi.value.cooked ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  const pattern = new RegExp(`^${parts.join(".*")}$`);
  return PROTOTYPE_NAMES.some((name) => pattern.test(name));
}

export function symbolCall(state: InheritedKeyState, node: MaybeNode): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = expression(node.callee);
  const symbol = callee.type === "MemberExpression" ? callee.object : callee;
  return (
    symbol.type === "Identifier" && symbol.name === "Symbol" && !state.evidence.binding(symbol)
  );
}

export function safeCheck(state: InheritedKeyState, current: Node): Node | undefined {
  const parent = state.evidence.parent(current);
  if (
    parent?.type === "CallExpression" &&
    arrayGuard(state, parent) &&
    parent.arguments[0] === current
  )
    return parent;
  if (parent?.type === "UnaryExpression" && parent.operator === "typeof") {
    const comparison = state.evidence.parent(parent);
    if (comparison?.type === "BinaryExpression" && ["===", "=="].includes(comparison.operator)) {
      const other = comparison.left === parent ? comparison.right : comparison.left;
      if (
        other.type === "Literal" &&
        typeof other.value === "string" &&
        SAFE_TYPEOF.has(other.value)
      )
        return comparison;
    }
  }
  const comparison = parent?.type === "CallExpression" ? state.evidence.parent(parent) : parent;
  if (comparison?.type !== "BinaryExpression" || comparison.operator !== "===") return;
  const other =
    comparison.left === parent || comparison.left === current ? comparison.right : comparison.left;
  if (
    parent?.type === "CallExpression" &&
    parent.arguments[0] === current &&
    globalPath(state, parent.callee, "Object.prototype.toString.call") &&
    other.type === "Literal" &&
    typeof other.value === "string" &&
    [
      "[object String]",
      "[object Number]",
      "[object Boolean]",
      "[object Array]",
      "[object Symbol]",
      "[object BigInt]",
    ].includes(other.value)
  )
    return comparison;
  if (
    parent?.type === "CallExpression" &&
    stringConversion(state, parent) &&
    sameStableValue(state, other, current)
  )
    return comparison;
  if (
    other.type === "CallExpression" &&
    stringConversion(state, other) &&
    sameStableValue(state, other.arguments[0], current)
  )
    return comparison;
}

function stringConversion(state: InheritedKeyState, node: MaybeNode): boolean {
  return (
    node?.type === "CallExpression" &&
    node.arguments.length === 1 &&
    globalPath(state, node.callee, "String")
  );
}

export function arrayGuard(state: InheritedKeyState, node: MaybeNode): boolean {
  return node?.type === "CallExpression" && globalPath(state, node.callee, "Array.isArray");
}

export function safeReferences(state: InheritedKeyState, declaration: MaybeNode): boolean {
  const references = state.evidence.references(declaration);
  if (!references.length || references.some((reference) => state.evidence.written(reference)))
    return false;
  const checks = new Set(
    references.map((reference) => safeCheck(state, reference)).filter(Boolean),
  );
  return references.every(
    (reference) =>
      safeCheck(state, reference) ||
      onPath(state, reference, (test, truth) => truth && checks.has(test), true),
  );
}

export function helperAcceptsSafely(
  state: InheritedKeyState,
  call: MaybeNode,
  argument: Node,
): boolean {
  if (call?.type !== "CallExpression") return false;
  const fn = localFunction(state, call.callee);
  if (!fn) return false;
  const index = call.arguments.findIndex((item) => item === argument);
  const parameter = index >= 0 ? fn.params[index] : undefined;
  return parameter?.type === "Identifier" && safeReferences(state, parameter);
}

// `function read(name)` or `const read = (name) => ...`, declared in this file and never reassigned.
export function localFunction(
  state: InheritedKeyState,
  callee: MaybeNode,
): FunctionNode | undefined {
  const value = expression(callee);
  if (value?.type !== "Identifier") return;
  const binding = stableBinding(state, value);
  if (!binding) return;
  const declaration = state.evidence.parent(binding.node);
  const fn =
    binding.kind === "other" && declaration?.type === "FunctionDeclaration"
      ? declaration
      : binding.kind === "const"
        ? expression(binding.init)
        : undefined;
  return isFunctionNode(fn) ? fn : undefined;
}

// The name a helper is called by, when every caller is in this file's script. Template
// expressions are outside the script AST, so a helper the template names, or any helper
// under an external template, has unseen callers.
function privateName(state: InheritedKeyState, fn: FunctionNode): NodeOf<"Identifier"> | undefined {
  const name = scriptOnlyName(state, fn);
  if (!name) return;
  if (!state.template) return name;
  if (state.template.src) return;
  const pattern = name.name.replaceAll("$", "\\$");
  return new RegExp(`(?<![\\w$])${pattern}(?![\\w$])`).test(state.template.content ?? "")
    ? undefined
    : name;
}

function scriptOnlyName(
  state: InheritedKeyState,
  fn: FunctionNode,
): NodeOf<"Identifier"> | null | undefined {
  if (fn.type === "FunctionDeclaration") {
    const holder = state.evidence.parent(fn);
    return holder?.type.startsWith("Export") ? undefined : fn.id;
  }
  const declarator = state.evidence.parent(fn);
  const declaration = declarator && state.evidence.parent(declarator);
  if (
    declarator?.type !== "VariableDeclarator" ||
    declarator.init !== fn ||
    declarator.id.type !== "Identifier" ||
    declaration?.type !== "VariableDeclaration" ||
    declaration.kind !== "const" ||
    state.evidence.parent(declaration)?.type.startsWith("Export")
  )
    return;
  return declarator.id;
}

// What every call of a local helper passes to `binding`, or undefined when a caller is unknown.
export function callerArguments(
  state: InheritedKeyState,
  binding: Binding,
): { rest: boolean; arguments: Node[] } | undefined {
  if (binding.written) return;
  const fn = binding.owner;
  if (!isFunctionNode(fn)) return;
  const holder = state.evidence.parent(binding.node);
  const rest = holder?.type === "RestElement";
  const index = fn.params.findIndex((parameter) => parameter === (rest ? holder : binding.node));
  const name = index >= 0 ? privateName(state, fn) : undefined;
  if (!name || state.evidence.binding(name)?.written) return;
  const references = state.evidence.references(name);
  if (!references.length) return;
  const passed: Node[] = [];
  for (const reference of references) {
    const call = state.evidence.parent(reference);
    if (
      call?.type !== "CallExpression" ||
      call.callee !== reference ||
      call.arguments.some((argument) => argument.type === "SpreadElement")
    )
      return;
    if (!rest && index >= call.arguments.length) return;
    const values = rest ? call.arguments.slice(index) : [call.arguments[index]];
    passed.push(...values);
  }
  return { rest, arguments: passed };
}

export function returnedValues(fn: FunctionNode): (Node | null)[] {
  if (fn.body?.type !== "BlockStatement") return [fn.body];
  const found: (Node | null)[] = [];
  const visit = (node: Node) => {
    if (isFunctionNode(node) && node !== fn) return;
    if (node.type === "ReturnStatement") found.push(node.argument);
    for (const key of getNodeVisitorKeys(node)) {
      const child: unknown = Reflect.get(node, key);
      for (const item of Array.isArray(child) ? child : [child]) if (isNode(item)) visit(item);
    }
  };
  visit(fn.body);
  return found;
}

export function nullish(state: InheritedKeyState, node: MaybeNode): boolean {
  const value = expression(node, true);
  return (
    !value ||
    (value.type === "Literal" && value.value === null && !("regex" in value)) ||
    (value.type === "Identifier" && value.name === "undefined" && !state.evidence.binding(value))
  );
}
