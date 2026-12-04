// Typed oxc AST helpers. New AST code imports node types and helpers from here instead of
// writing a local copy over `AnyNode`.
import type { CallExpression, Expression, NewExpression, Node } from "oxc-parser";
import { getNodeVisitorKeys } from "./internal/visitor-keys.js";
import type { ExportDefaultDeclarationKind, Program } from "oxc-parser";
import type { ScopeVariable, ScriptScope } from "./internal/script-scope.js";

export type { Node };
export type NodeType = Node["type"];
/**
 * The node for one ESTree type, such as `NodeOf<"CallExpression">`. oxc gives some nodes a union
 * `type` (`Function` is `"FunctionDeclaration" | "FunctionExpression" | ...`), so a plain
 * `Extract<Node, { type: T }>` would be `never` for them.
 */
export type NodeOf<T extends NodeType> = Node extends infer N
  ? N extends { type: infer U }
    ? T extends U
      ? N
      : never
    : never
  : never;
/** A function declaration, function expression or arrow function. */
export type FunctionNode = NodeOf<
  "ArrowFunctionExpression" | "FunctionExpression" | "FunctionDeclaration"
>;

export function isNode(value: unknown): value is Node {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

export function isNodeOf<T extends NodeType>(value: unknown, type: T): value is NodeOf<T> {
  return isNode(value) && value.type === type;
}

/** The property the rule runner sets, non-enumerable, on every script node it walks. */
const PARENT = "__doctorParent";
type Linked = { readonly [PARENT]?: Node };

/**
 * A typed argument gets `Node | undefined`. An untyped (`any`) argument gets `any` back, so code
 * that still uses `AnyNode` keeps compiling until its directory is typed.
 */
type ParentOf<T> = T extends Node ? Node | undefined : T extends null | undefined ? undefined : T;

export function parentOf<T extends Node | null | undefined>(node: T): ParentOf<T>;
export function parentOf(node: Node | null | undefined): Node | undefined {
  // Boundary: the parent link is not part of the oxc node types.
  return node ? (node as Node & Linked)[PARENT] : undefined;
}

/**
 * The oxc node behind a node that scope analysis returns, such as a definition's `name` or `node`.
 * Doctor runs `@typescript-eslint/scope-manager` on the oxc AST, so its TS-ESTree nodes are oxc
 * nodes.
 */
export function scopeNode(node: { type: string }): Node;
export function scopeNode(node: { type: string } | null | undefined): Node | undefined;
export function scopeNode(node: { type: string } | null | undefined): Node | undefined {
  // Boundary: scope-manager's TS-ESTree types describe the oxc nodes it was given.
  return (node ?? undefined) as Node | undefined;
}

export function setParent(node: object, parent: object) {
  if (Reflect.get(node, PARENT) === parent) return;
  try {
    Object.defineProperty(node, PARENT, { value: parent, configurable: true, enumerable: false });
  } catch {
    // Some parser nodes may be frozen by future parser versions.
  }
}

/**
 * Visits `root` and every node below it in source order. Returning `false` skips the children of
 * that node. Uses an explicit stack, so long binary chains cannot overflow the call stack.
 */
export function walk(
  root: Node,
  visit: (node: Node, parent: Node | undefined) => boolean | void,
): void {
  const stack: [Node, Node | undefined][] = [[root, undefined]];
  for (let entry = stack.pop(); entry; entry = stack.pop()) {
    const [node, parent] = entry;
    if (visit(node, parent) === false) continue;
    const children = childrenOf(node);
    for (let index = children.length - 1; index >= 0; index--) stack.push([children[index], node]);
  }
}

function childrenOf(node: Node): Node[] {
  const children: Node[] = [];
  for (const key of getNodeVisitorKeys(node)) {
    const value: unknown = Reflect.get(node, key);
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) children.push(child);
    } else if (isNode(value)) children.push(value);
  }
  return children.sort((left, right) => left.start - right.start);
}

type Wrapper = NodeOf<
  | "TSAsExpression"
  | "TSSatisfiesExpression"
  | "TSNonNullExpression"
  | "TSTypeAssertion"
  | "TSInstantiationExpression"
  | "ParenthesizedExpression"
  | "ChainExpression"
  | "AwaitExpression"
>;
export type WrapperType = Wrapper["type"];
export type WrapperSet = ReadonlySet<WrapperType>;

export const TYPE_WRAPPERS: WrapperSet = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);
export const PARENS: WrapperSet = new Set(["ParenthesizedExpression"]);
export const CHAIN: WrapperSet = new Set(["ChainExpression"]);
export const AWAIT: WrapperSet = new Set(["AwaitExpression"]);
/** Wrappers that never change the value: type syntax and parentheses. */
export const TYPE_AND_PARENS: WrapperSet = new Set([...TYPE_WRAPPERS, ...PARENS]);
export const TYPE_PARENS_CHAIN: WrapperSet = new Set([...TYPE_AND_PARENS, ...CHAIN]);
export const TYPE_PARENS_CHAIN_AWAIT: WrapperSet = new Set([...TYPE_PARENS_CHAIN, ...AWAIT]);

function isWrapper(node: Node, wrappers: WrapperSet): node is Wrapper {
  const types: ReadonlySet<string> = wrappers;
  return types.has(node.type);
}

/** Strips every wrapper in `wrappers` around `node`: `(x as T)!` becomes `x`. */
export function unwrapExpression<T extends Node | null | undefined>(
  node: T,
  wrappers: WrapperSet,
): T | Expression {
  let current: T | Expression = node;
  while (current && isWrapper(current, wrappers)) {
    current = current.type === "AwaitExpression" ? current.argument : current.expression;
  }
  return current;
}

/** The value of a string literal or of a template literal without expressions. */
export function staticString(
  input: Node | null | undefined,
  wrappers?: WrapperSet,
): string | undefined {
  const node = wrappers ? unwrapExpression(input, wrappers) : input;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

/**
 * The name a property key spells: `a` (unless computed), `"a"`, `["a"]` or `` [`a`] ``.
 * Number keys and computed identifiers have no static name here.
 */
export function propertyKey(
  key: Node | null | undefined,
  computed: boolean,
  wrappers?: WrapperSet,
): string | undefined {
  if (key?.type === "Identifier") return computed ? undefined : key.name;
  return staticString(key, wrappers);
}

/** The static name of an object property, class member or type member. */
export function propertyName(
  node: Node | null | undefined,
  wrappers?: WrapperSet,
): string | undefined {
  switch (node?.type) {
    case "Property":
    case "MethodDefinition":
    case "TSAbstractMethodDefinition":
    case "PropertyDefinition":
    case "TSAbstractPropertyDefinition":
    case "AccessorProperty":
    case "TSAbstractAccessorProperty":
    case "TSPropertySignature":
    case "TSMethodSignature":
      return propertyKey(node.key, node.computed, wrappers);
    default:
      return undefined;
  }
}

/** The static property name of a member expression: `a.b` and `a["b"]` give `b`. */
export function memberName(
  node: Node | null | undefined,
  wrappers?: WrapperSet,
): string | undefined {
  return node?.type === "MemberExpression"
    ? propertyKey(node.property, node.computed, wrappers)
    : undefined;
}

/** `f` for `f()`, `b` for `a.b()` and `a["b"]()`. */
export function calleeName(node: CallExpression | NewExpression): string | undefined {
  const callee = node.callee;
  return callee.type === "Identifier" ? callee.name : memberName(callee);
}

/** Every name a binding pattern declares: `{ a, b: [c], ...d } = x` gives `a`, `c`, `d`. */
export function patternNames(pattern: Node | null | undefined): string[] {
  return addPatternNames(pattern, []);
}

function addPatternNames(pattern: Node | null | undefined, names: string[]): string[] {
  switch (pattern?.type) {
    case "Identifier":
      names.push(pattern.name);
      break;
    case "ObjectPattern":
      for (const property of pattern.properties)
        addPatternNames(
          property.type === "RestElement" ? property.argument : property.value,
          names,
        );
      break;
    case "ArrayPattern":
      for (const element of pattern.elements) addPatternNames(element, names);
      break;
    case "AssignmentPattern":
      addPatternNames(pattern.left, names);
      break;
    case "RestElement":
      addPatternNames(pattern.argument, names);
      break;
    case "TSParameterProperty":
      addPatternNames(pattern.parameter, names);
      break;
  }
  return names;
}

/** What `export default` exports in `program`: a declaration or an expression. */
export function defaultExportOf(program: Program): ExportDefaultDeclarationKind | undefined {
  for (const statement of program.body)
    if (statement.type === "ExportDefaultDeclaration") return statement.declaration;
  return undefined;
}

/** The variables that `node`, a declarator, function, parameter list owner or import, declares. */
export function declaredVariables(scope: ScriptScope, node: Node): ScopeVariable[] {
  // Boundary: scope-manager types its input as TS-ESTree; it analyzed these same oxc nodes.
  return scope.scopeManager.getDeclaredVariables(node as never);
}

/** A scope's program. oxc parsed it, so it has the oxc node types. */
export function scopeProgram(scope: ScriptScope): Program {
  return scope.ast;
}

/**
 * The identifier a member's property spells, computed or not: `b` in `a.b`, `a[b]` and `a.#b`.
 * Unlike `memberName`, `a["b"]` has none.
 */
export function propertyIdentifier(member: NodeOf<"MemberExpression">): string | undefined {
  const { property } = member;
  return property.type === "Identifier" || property.type === "PrivateIdentifier"
    ? property.name
    : undefined;
}

export function isFunctionNode(node: Node | null | undefined): node is FunctionNode {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

/** The scope `node` creates, or with `inner` the innermost one, as scope-manager's `acquire`. */
export function acquireScope(scope: ScriptScope, node: Node, inner = false) {
  // Boundary: scope-manager types its input as TS-ESTree; it analyzed these same oxc nodes.
  return scope.scopeManager.acquire(node as never, inner);
}

/** The value of a literal: `"a"`, `1`, `true` or `null`. Any other node gives `undefined`. */
export function literalValueOf(
  node: Node | null | undefined,
): NodeOf<"Literal">["value"] | undefined {
  return node?.type === "Literal" ? node.value : undefined;
}

/** Whether `predicate` holds for `root` or any node below it, in `walk` order. */
export function hasNode(root: Node, predicate: (node: Node) => boolean): boolean {
  let found = false;
  walk(root, (node) => {
    if (!found) found = predicate(node);
    return !found;
  });
  return found;
}

/**
 * `R` for a typed argument `T`. An untyped (`AnyNode`) argument keeps `any`, so code that still
 * uses `AnyNode` keeps compiling until its directory is typed.
 */
export type TypedOr<T, R> = 0 extends 1 & T ? T : R;
