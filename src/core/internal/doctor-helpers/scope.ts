// Scope, binding and node-name helpers shared by the other doctor-helpers files.
import { vueModuleScopeForStatement } from "../sfc.js";
import {
  isFunctionNode,
  isNode,
  isNodeOf,
  type Node,
  type NodeOf,
  parentOf,
  patternNames,
  walk,
} from "../../ast.js";
import { getDoctorParents } from "./guard-context.js";

export type MaybeNode = Node | null | undefined;
export type Identifier = NodeOf<"Identifier">;
export type CallExpression = NodeOf<"CallExpression">;

/** The statements a Program or block-like node holds in its `body` array. */
export function bodyStatements(node: Node): readonly Node[] | undefined {
  return "body" in node && Array.isArray(node.body) ? node.body : undefined;
}

export function constInitializer(identifier: Identifier) {
  const declarator = constDeclarator(identifier);
  return declarator?.id.type === "Identifier" ? declarator.init : null;
}

export function constDeclarator(identifier: Identifier): NodeOf<"VariableDeclarator"> | null {
  for (let scope = parentOf(identifier); scope; scope = parentOf(scope)) {
    if (!scopeBindings(scope).has(identifier.name)) continue;
    const body = bodyStatements(scope);
    if (!body) return null;
    for (const item of body) {
      const statement = item.type === "ExportNamedDeclaration" ? item.declaration : item;
      if (statement?.type !== "VariableDeclaration") continue;
      const declarator = statement.declarations.find((declared) =>
        patternNames(declared.id).includes(identifier.name),
      );
      if (declarator) return statement.kind === "const" ? declarator : null;
    }
    return null;
  }
  return null;
}

export function isDescendantOf(node: MaybeNode, ancestor: MaybeNode): boolean {
  for (let current = node; current; current = parentOf(current))
    if (current === ancestor) return true;
  return false;
}

const TYPE_EXPRESSIONS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);

export function isTypeOnlyContext(node: unknown): boolean {
  return getDoctorParents(node).some((parent) => {
    // Template expressions are linked too, so the chain can hold Babel node types.
    const type: string = parent.type;
    const importKind = "importKind" in parent ? parent.importKind : undefined;
    if (
      (type === "ImportSpecifier" ||
        type === "ImportDefaultSpecifier" ||
        type === "ImportNamespaceSpecifier" ||
        type === "ImportDeclaration") &&
      importKind === "type"
    )
      return true;
    return (
      (type.startsWith("TS") && !TYPE_EXPRESSIONS.has(type)) ||
      type === "TypeAnnotation" ||
      type === "TypeAlias" ||
      type === "InterfaceDeclaration"
    );
  });
}

export function hasLocalBinding(node: unknown): boolean {
  if (!isNodeOf(node, "Identifier")) return false;
  const parent = parentOf(node);
  // In an object expression shorthand (`({ document })`) the identifier is
  // shared by the key and value, but it is a reference to the global. Treat
  // the key as a binding only when the property belongs to an object pattern.
  if (
    parent?.type === "Property" &&
    parent.key === node &&
    !parent.computed &&
    (parent.parent ?? parentOf(parent))?.type === "ObjectPattern"
  )
    return true;
  let child: Node = node;
  for (let scope = parent; scope; scope = parentOf(scope)) {
    if (scopeBindings(moduleScopeOf(scope, child)).has(node.name)) return true;
    child = scope;
  }
  return false;
}

/** A Vue SFC program holds two module scopes; `statement`'s script block decides which one. */
function moduleScopeOf(scope: Node, statement: Node): Node {
  if (scope.type !== "Program") return scope;
  const block = vueModuleScopeForStatement(statement);
  // Boundary: sfc.ts types a script block's scope as `{ type: "Program"; body: unknown[] }`; its
  // body holds the oxc statements of that block.
  return block ? (block as NodeOf<"Program">) : scope;
}

const scopeBindingCache = new WeakMap<object, Set<string>>();

function addNames(names: Set<string>, pattern: MaybeNode) {
  for (const name of patternNames(pattern)) names.add(name);
}

// Names a node declares into its own scope. Declarations anywhere in a scope shadow the global
// for every reference in it, before or after the declaration, so position does not matter here.
export function scopeBindings(scope: Node): Set<string> {
  const cached = scopeBindingCache.get(scope);
  if (cached) return cached;
  const names = new Set<string>();
  switch (scope.type) {
    case "Program":
      addStatementBindings(scope.body, names, true);
      addHoistedVars(scope.body, names);
      break;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      if (scope.type === "FunctionExpression") addNames(names, scope.id);
      for (const param of scope.params) addNames(names, param);
      if (scope.body?.type === "BlockStatement") addHoistedVars(scope.body.body, names);
      break;
    case "ClassExpression":
    case "ClassDeclaration":
      addNames(names, scope.id);
      break;
    case "BlockStatement":
    case "StaticBlock":
    case "TSModuleBlock":
      addStatementBindings(scope.body, names, false);
      break;
    case "SwitchStatement":
      for (const switchCase of scope.cases)
        addStatementBindings(switchCase.consequent, names, false);
      break;
    case "ForStatement":
      addDeclarationNames(scope.init, names, false);
      break;
    case "ForInStatement":
    case "ForOfStatement":
      addDeclarationNames(scope.left, names, false);
      break;
    case "CatchClause":
      addNames(names, scope.param);
      break;
  }
  scopeBindingCache.set(scope, names);
  return names;
}

function addStatementBindings(
  statements: readonly Node[],
  names: Set<string>,
  moduleScope: boolean,
) {
  for (const item of statements) {
    const statement =
      (item.type === "ExportNamedDeclaration" || item.type === "ExportDefaultDeclaration") &&
      item.declaration
        ? item.declaration
        : item;
    if (moduleScope && statement.type === "ImportDeclaration") {
      if (statement.importKind === "type") continue;
      for (const specifier of statement.specifiers) {
        if (specifier.type !== "ImportSpecifier" || specifier.importKind !== "type")
          addNames(names, specifier.local);
      }
      continue;
    }
    if (statement.type === "TSImportEqualsDeclaration") {
      if (statement.importKind !== "type") addNames(names, statement.id);
      continue;
    }
    if (statement.type === "VariableDeclaration") {
      addDeclarationNames(statement, names, false);
      continue;
    }
    if (
      statement.type === "FunctionDeclaration" ||
      statement.type === "ClassDeclaration" ||
      statement.type === "TSEnumDeclaration" ||
      (statement.type === "TSModuleDeclaration" && !statement.declare)
    )
      addNames(names, statement.id);
  }
}

// `var` hoists to the enclosing function or module through blocks, loops, and catch clauses.
function addHoistedVars(statements: readonly Node[], names: Set<string>) {
  const visit = (node: Node): boolean => {
    if (isFunctionNode(node) || node.type === "ClassDeclaration" || node.type === "ClassExpression")
      return false;
    if (node.type !== "VariableDeclaration") return true;
    addDeclarationNames(node, names, true);
    for (const declarator of node.declarations) if (declarator.init) walk(declarator.init, visit);
    return false;
  };
  for (const statement of statements) walk(statement, visit);
}

/** Adds the names a `var` declaration (`hoisted`) or a `let`/`const`/`using` one declares. */
function addDeclarationNames(declaration: MaybeNode, names: Set<string>, hoisted: boolean) {
  if (declaration?.type !== "VariableDeclaration" || (declaration.kind === "var") !== hoisted)
    return;
  for (const declarator of declaration.declarations) addNames(names, declarator.id);
}

export function isTypeofOperand(node: unknown): boolean {
  const parent = isNode(node) ? parentOf(node) : undefined;
  return parent?.type === "UnaryExpression" && parent.operator === "typeof";
}

/** The dotted name an identifier, literal or member chain spells: `a`, `"a"`, `a.b.c`. */
export function getNodeName(node: unknown): string | null {
  if (!isNode(node)) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal") return String(node.value);
  if (node.type === "MemberExpression") {
    const object = getNodeName(node.object);
    const property = getNodeName(node.property);
    return object && property ? `${object}.${property}` : (object ?? property);
  }
  return null;
}

/**
 * The dotted name of a call's callee: `a.b` for `a.b()`. `calleeName` in core/ast.ts gives `b`.
 * Packs also pass a bare `{ callee }` to name an expression.
 */
export function getCalleeName(node: unknown): string | null {
  return typeof node === "object" && node !== null && "callee" in node
    ? getNodeName(node.callee)
    : null;
}
