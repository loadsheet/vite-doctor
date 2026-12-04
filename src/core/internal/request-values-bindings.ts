import {
  isFunctionNode,
  parentOf,
  patternNames,
  TYPE_AND_PARENS,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../ast.js";
import { nearestFunctionOrProgram } from "../rule-authoring.js";
import { findFunctionVar, findStatementBinding } from "./script-index.js";
import type { RequestValueSources } from "./request-values.js";

// The lexical half of the request-value flow: which declaration a name resolves to, what a constant
// expression is worth, and where an operation runs. Nothing here looks at request sources.

export type ProgramBinding = (program: Node, name: string, reference: Node) => Node | null;

/** What the flow carries besides the sources a Rule Pack gives it. */
export type FlowSources = RequestValueSources & {
  spendProjectionWork?: () => void;
  tracingProjection?: boolean;
  initializerResults?: WeakMap<Node, Map<number, boolean>>;
};

export const PROMISE_METHODS: ReadonlySet<string> = new Set(["then", "catch", "finally"]);
export const UNKNOWN_VALUE = Symbol("unknown value");
type StaticValue = string | number | boolean | bigint | null | typeof UNKNOWN_VALUE;

const WRAPPER_TYPES: ReadonlySet<string> = TYPE_AND_PARENS;

/** The map's value for `key`, made by `create` and stored on first use. */
export function memoEntry<K, V>(
  map: { get(key: K): V | undefined; set(key: K, value: V): unknown },
  key: K,
  create: () => V,
): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

/** The node with no parent: the program for a script. */
export function rootOf(node: Node): Node {
  let root = node;
  for (let parent = parentOf(root); parent; parent = parentOf(root)) root = parent;
  return root;
}

/** The function or program `operation` runs in. */
export function writeScope(operation: Node): FunctionNode | NodeOf<"Program"> | null {
  return nearestFunctionOrProgram(parentOf(operation));
}

/** `node` with the type-syntax and parenthesis wrappers around it: `(x as T)` for `x`. */
export function enclosingExpression(node: Node): Node {
  let outer = node;
  for (
    let parent = parentOf(outer);
    parent && WRAPPER_TYPES.has(parent.type);
    parent = parentOf(outer)
  )
    outer = parent;
  return outer;
}

/** The nearest declaration of `name` that `current` introduces for `child`, or null. */
export function nearerBinding(current: Node, child: Node, name: string): Node | null {
  if (isFunctionNode(current)) {
    if (current.type === "FunctionExpression" && current.id?.name === name) return current;
    return (
      current.params.find((param) => patternNames(param).includes(name)) ??
      findFunctionVar(current.body, name)
    );
  }
  switch (current.type) {
    case "ClassExpression":
      return current.id?.name === name ? current : null;
    case "SwitchStatement":
      return child === current.discriminant ? null : findStatementBinding(current, name);
    case "StaticBlock":
    case "TSModuleBlock":
      return findStatementBinding(current, name) ?? findFunctionVar(current.body, name);
    case "BlockStatement":
    case "ForStatement":
    case "ForOfStatement":
    case "ForInStatement":
      return findStatementBinding(current, name);
    case "CatchClause":
      return patternNames(current.param).includes(name) ? current.param : null;
    default:
      return null;
  }
}

/** The declaration `node` names, looking through enclosing scopes up to the program. */
export function resolveBinding(
  node: Node & { name: string },
  programBinding: ProgramBinding,
): Node | null {
  let child: Node = node;
  for (let current = parentOf(node); current; current = parentOf(current)) {
    if (current.type === "Program") return programBinding(current, node.name, node);
    const binding = nearerBinding(current, child, node.name);
    if (binding) return binding;
    child = current;
  }
  return null;
}

/** Whether `node` declares a variable in a `const` declaration. */
export function isConstVariableDeclarator(
  node: Node | null | undefined,
): node is NodeOf<"VariableDeclarator"> {
  if (node?.type !== "VariableDeclarator") return false;
  const declaration = parentOf(node);
  return declaration?.type === "VariableDeclaration" && declaration.kind === "const";
}

/** The `const` declarator of a plain identifier `node` refers to, or null. */
export function constIdentifierBinding(
  node: Node,
  programBinding: ProgramBinding = findStatementBinding,
): NodeOf<"VariableDeclarator"> | null {
  if (node.type !== "Identifier") return null;
  const binding = resolveBinding(node, programBinding);
  return isConstVariableDeclarator(binding) && binding.id.type === "Identifier" ? binding : null;
}

/** The function `expression` names through `const` aliases, or null. */
export function localFunction(
  expression: Node | null | undefined,
  programBinding: ProgramBinding = findStatementBinding,
): FunctionNode | null {
  let node: Node | null | undefined = unwrapExpression(expression, TYPE_AND_PARENS);
  const seen = new Set<Node>();
  while (node?.type === "Identifier") {
    const binding = resolveBinding(node, programBinding);
    if (!binding || seen.has(binding)) return null;
    if (binding.type === "FunctionDeclaration" || binding.type === "FunctionExpression")
      return binding;
    if (!isConstVariableDeclarator(binding) || binding.id.type !== "Identifier") return null;
    seen.add(binding);
    node = unwrapExpression(binding.init, TYPE_AND_PARENS);
  }
  return isFunctionNode(node) ? node : null;
}

/** The value `input` is worth at run time when it is a literal or a constant, else UNKNOWN_VALUE. */
export function staticValue(
  input: Node | null | undefined,
  programBinding: ProgramBinding | undefined,
  depth: number,
): StaticValue {
  const node = unwrapExpression(input, TYPE_AND_PARENS);
  if (!node || depth > 5) return UNKNOWN_VALUE;
  if (node.type === "Literal") return "regex" in node ? UNKNOWN_VALUE : node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis.at(0)?.value.cooked ?? null;
  if (node.type === "LogicalExpression") {
    const left = staticValue(node.left, programBinding, depth + 1);
    if (left === UNKNOWN_VALUE || shortCircuits(node.operator, left)) return left;
    return staticValue(node.right, programBinding, depth + 1);
  }
  const binding = constIdentifierBinding(node, programBinding);
  if (binding && binding.end <= node.start)
    return staticValue(binding.init, programBinding, depth + 1);
  return UNKNOWN_VALUE;
}

/** Whether a logical operator with a `left` of that value never evaluates its right side. */
export function shortCircuits(
  operator: NodeOf<"LogicalExpression">["operator"],
  left: StaticValue,
) {
  if (left === UNKNOWN_VALUE) return false;
  switch (operator) {
    case "&&":
      return !left;
    case "||":
      return Boolean(left);
    case "??":
      return left !== null;
  }
}
