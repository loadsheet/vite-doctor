// Typed oxc AST helpers. New AST code imports node types and helpers from here instead of
// writing a local copy.
import type { CallExpression, Expression, NewExpression, Node, Program } from "oxc-parser";
import type { ExportDefaultDeclarationKind, ModuleExportName } from "oxc-parser";
import { getNodeVisitorKeys } from "./internal/visitor-keys.js";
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

/** `propertyKey`, but a number key has a name too: `"0"` for `a[0]`, so array elements differ. */
export function propertyKeyOrIndex(
  key: Node | null | undefined,
  computed: boolean,
  wrappers?: WrapperSet,
): string | undefined {
  const literal = wrappers ? unwrapExpression(key, wrappers) : key;
  if (literal?.type === "Literal" && typeof literal.value === "number")
    return String(literal.value);
  return propertyKey(key, computed, wrappers);
}

/** A static property key with literal keys coerced to strings as in JavaScript. */
export function coercedPropertyKey(
  key: Node | null | undefined,
  computed: boolean,
  wrappers?: WrapperSet,
): string | undefined {
  const value = wrappers ? unwrapExpression(key, wrappers) : key;
  return value?.type === "Literal" ? String(value.value) : propertyKey(value, computed);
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

/** The lexical name in a direct call, never the name of a member on a receiver. */
export function calleeIdentifierName(
  call: CallExpression | NewExpression,
  wrappers: WrapperSet,
): string | undefined {
  const callee = unwrapExpression(call.callee, wrappers);
  return callee.type === "Identifier" ? callee.name : undefined;
}

/** Every name a binding pattern declares: `{ a, b: [c], ...d } = x` gives `a`, `c`, `d`. */
export function patternNames(pattern: Node | null | undefined): string[] {
  switch (pattern?.type) {
    case "Identifier":
      return [pattern.name];
    case "ObjectPattern":
      return pattern.properties.flatMap((property) =>
        patternNames(property.type === "RestElement" ? property.argument : property.value),
      );
    case "ArrayPattern":
      return pattern.elements.flatMap((element) => patternNames(element));
    case "AssignmentPattern":
      return patternNames(pattern.left);
    case "RestElement":
      return patternNames(pattern.argument);
    case "TSParameterProperty":
      return patternNames(pattern.parameter);
    default:
      return [];
  }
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

/** The name an import or export specifier spells, for `"a"` as well as `a`. */
export function moduleExportName(name: ModuleExportName): string {
  return name.type === "Literal" ? name.value : name.name;
}

/**
 * The name or literal value a property key or import name spells as written: `a`, `#a`, `"a"`
 * or `1`. Unlike `propertyKey`, it keeps number and boolean values and reads computed identifiers.
 */
export function literalKeyValue(key: Node): unknown {
  if (key.type === "Identifier" || key.type === "PrivateIdentifier") return key.name;
  return key.type === "Literal" ? key.value : undefined;
}

/** Whether `node` is the identifier `name`. */
export function isIdentifierNamed(node: Node | null | undefined, name: string): boolean {
  return node?.type === "Identifier" && node.name === name;
}

/**
 * The nodes directly below `node`, in property order. Unlike `walk`, it follows own properties
 * rather than visitor keys sorted by start, and skips the parent link.
 */
export function childNodes(node: Node): Node[] {
  const children: Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) children.push(child);
    } else if (isNode(value)) children.push(value);
  }
  return children;
}

/** The export an import specifier reads: `a` for `{ a as b }`, `default` for a default import. */
export function importedName(specifier: NodeOf<"ImportSpecifier" | "ImportDefaultSpecifier">) {
  return specifier.type === "ImportDefaultSpecifier"
    ? "default"
    : moduleExportName(specifier.imported);
}

/** Whether an identifier refers to the global of its name, not to a local binding. */
export type IsGlobal = (identifier: NodeOf<"Identifier">) => boolean;

/** `void x`, or an `undefined` identifier that `isGlobal` says is not shadowed. */
export function isUndefined(node: Node | null | undefined, isGlobal: IsGlobal): boolean {
  if (node?.type === "UnaryExpression") return node.operator === "void";
  return node?.type === "Identifier" && node.name === "undefined" && isGlobal(node);
}

/** `null`, or a value `isUndefined` accepts. */
export function isNullish(node: Node | null | undefined, isGlobal: IsGlobal): boolean {
  return (node?.type === "Literal" && node.value === null) || isUndefined(node, isGlobal);
}
