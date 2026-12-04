// Typed oxc AST helpers. New AST code imports node types and helpers from here instead of
// writing a local copy over `AnyNode`.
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
    const children = childrenOf(node).sort((left, right) => left.start - right.start);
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
  return children;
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

/** Object properties, class members and type members: the nodes that have a `key`. */
const KEYED_MEMBERS = new Set([
  "Property",
  "MethodDefinition",
  "TSAbstractMethodDefinition",
  "PropertyDefinition",
  "TSAbstractPropertyDefinition",
  "AccessorProperty",
  "TSAbstractAccessorProperty",
  "TSPropertySignature",
  "TSMethodSignature",
] as const);
type KeyedMember = NodeOf<typeof KEYED_MEMBERS extends Set<infer T> ? T : never>;

function isKeyedMember(node: Node | null | undefined): node is KeyedMember {
  const types: ReadonlySet<string> = KEYED_MEMBERS;
  return !!node && types.has(node.type);
}

/**
 * Sets the parent links that key reading walks up (see `constString`): from each computed member
 * key below `root` up to `root`. Linking every node would cost about 40 bytes a node.
 */
export function linkComputedKeys(root: Node): void {
  const path: Node[] = [];
  // `undefined` marks the end of the subtree of the node on top of `path`.
  const stack: (Node | undefined)[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) {
      path.pop();
      continue;
    }
    if (isKeyedMember(node) && node.computed) {
      let child: Node = node;
      for (let index = path.length - 1; index >= 0; child = path[index--])
        setParent(child, path[index]);
      const keyNodes: Node[] = [node.key];
      setParent(node.key, node);
      for (let key = keyNodes.pop(); key; key = keyNodes.pop())
        for (const part of childrenOf(key)) {
          setParent(part, key);
          keyNodes.push(part);
        }
    }
    path.push(node);
    stack.push(undefined, ...childrenOf(node));
  }
}

/**
 * The string `identifier` holds when it names a `const` bound to a string literal or a template
 * literal without expressions, declared before it in its own or an enclosing scope. Imports, `let`,
 * `var`, parameters, other values and shadowed names give `undefined`, and so does a node without
 * parent links (see `linkComputedKeys`), a name not bound in an enclosing namespace (another
 * declaration of it may export the name), and a name that reaches the top of a program joining two
 * Vue script blocks (see `markJoinedScripts`). Kept apart from core/internal's `resolveBinding`: that
 * module reads values from this one as it loads, so this one cannot import it.
 */
function constString(identifier: NodeOf<"Identifier">): string | undefined {
  const { name } = identifier;
  const crossed: VarScope[] = [];
  let child: Node = identifier;
  for (let scope = parentOf(identifier); scope; child = scope, scope = parentOf(scope)) {
    const binding = bindingIn(scope, child, name);
    if (binding === null) return undefined;
    if (binding) {
      // Declared after the read: in the temporal dead zone, or read only by a later call.
      if (binding.end > identifier.start) return undefined;
      return crossed.some((fn) => hoistsVar(fn, name)) ? undefined : binding.value;
    }
    if (scope.type === "TSModuleBlock") return undefined;
    if (isFunctionNode(scope) || scope.type === "StaticBlock") crossed.push(scope);
  }
  return undefined;
}

/** The scopes a nested `var` declares into. */
type VarScope = FunctionNode | NodeOf<"StaticBlock">;

const joinedScripts = new WeakSet<Node>();

/**
 * Marks `program` as a Vue SFC's `<script>` and `<script setup>` joined into one body. A name at its
 * top could belong to either block, and a `<script>` reads only its own, so `constString` leaves it
 * unknown.
 */
export function markJoinedScripts(program: Node): void {
  joinedScripts.add(program);
}

type ConstBinding = { value: string; end: number };

/** `name`'s binding in `scope`: a const string, `null` for any other binding, `undefined` for none. */
function bindingIn(scope: Node, child: Node, name: string): ConstBinding | null | undefined {
  switch (scope.type) {
    case "Program":
      return joinedScripts.has(scope) ? null : constInStatements(scope.body, name);
    case "BlockStatement":
    case "StaticBlock":
    case "TSModuleBlock":
      return constInStatements(scope.body, name);
    case "SwitchStatement":
      return child === scope.discriminant
        ? undefined
        : constInStatements(
            scope.cases.flatMap((entry) => entry.consequent),
            name,
          );
    case "ForStatement":
      return declaratorNames(scope.init).includes(name) ? null : undefined;
    case "ForInStatement":
    case "ForOfStatement":
      return declaratorNames(scope.left).includes(name) ? null : undefined;
    case "CatchClause":
      return patternNames(scope.param).includes(name) ? null : undefined;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      if (scope.params.some((param) => patternNames(param).includes(name))) return null;
      return scope.type === "FunctionExpression" && scope.id?.name === name ? null : undefined;
    case "ClassDeclaration":
    case "ClassExpression":
      return scope.id?.name === name ? null : undefined;
    case "TSEnumBody":
      // Inside an enum, a bare member name reads that member.
      return scope.members.some((member) => propertyKey(member.id, false) === name)
        ? null
        : undefined;
    default:
      return undefined;
  }
}

function declaratorNames(node: Node | null | undefined): string[] {
  return node?.type === "VariableDeclaration"
    ? node.declarations.flatMap((declarator) => patternNames(declarator.id))
    : [];
}

function constInStatements(statements: readonly Node[], name: string) {
  for (const statement of statements) {
    const declaration =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;
    switch (declaration?.type) {
      case "VariableDeclaration":
        for (const declarator of declaration.declarations) {
          if (!patternNames(declarator.id).includes(name)) continue;
          const value =
            declaration.kind === "const" && declarator.id.type === "Identifier"
              ? staticString(declarator.init, TYPE_AND_PARENS)
              : undefined;
          return value === undefined ? null : { value, end: declarator.end };
        }
        break;
      case "FunctionDeclaration":
      case "ClassDeclaration":
      case "TSEnumDeclaration":
      case "TSModuleDeclaration":
      case "TSImportEqualsDeclaration":
        if (declaration.id?.type === "Identifier" && declaration.id.name === name) return null;
        break;
      case "ImportDeclaration":
        if (declaration.specifiers.some((specifier) => specifier.local.name === name)) return null;
        break;
    }
  }
  return undefined;
}

/** Whether `scope` declares `name` with `var` in its own body, outside nested var scopes. */
function hoistsVar(scope: VarScope, name: string): boolean {
  let found = false;
  walk(scope, (node) => {
    if (found) return false;
    if (node !== scope && (isFunctionNode(node) || node.type === "StaticBlock")) return false;
    // A namespace's `var` stays inside it.
    if (node.type === "TSModuleDeclaration") return false;
    found =
      node.type === "VariableDeclaration" &&
      node.kind === "var" &&
      declaratorNames(node).includes(name);
    return !found;
  });
  return found;
}

/**
 * The name a property key spells: `a` (unless computed), `"a"`, `["a"]`, `` [`a`] ``, or `[a]`
 * when `a` is a const string (see `constString`). Number keys have no static name here. A computed
 * member read `o[a]` stays unknown: bundlers replace only static reads such as
 * `import.meta.env.A`, so `import.meta.env[a]` does not read what a const `a` names.
 */
export function propertyKey(
  key: Node | null | undefined,
  computed: boolean,
  wrappers?: WrapperSet,
): string | undefined {
  if (key?.type === "Identifier" && !computed) return key.name;
  const value = wrappers ? unwrapExpression(key, wrappers) : key;
  if (value?.type !== "Identifier") return staticString(value);
  return parentOf(key)?.type === "MemberExpression" ? undefined : constString(value);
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
  return isKeyedMember(node) ? propertyKey(node.key, node.computed, wrappers) : undefined;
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

/**
 * `R` for a typed argument `T`. An untyped (`AnyNode`) argument keeps `any`, so code that still
 * uses `AnyNode` keeps compiling until its directory is typed.
 */
export type TypedOr<T, R> = 0 extends 1 & T ? T : R;

/** The name an import or export specifier spells, for `"a"` as well as `a`. */
export function moduleExportName(name: ModuleExportName): string {
  return name.type === "Literal" ? name.value : name.name;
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
