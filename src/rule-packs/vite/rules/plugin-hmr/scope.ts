import type { Expression, FunctionBody } from "oxc-parser";
import {
  type FunctionNode,
  isNode,
  isNodeOf,
  type Node,
  TYPE_AND_PARENS,
  unwrapExpression,
} from "../../../../core/ast.js";
import type { Value } from "./state.js";

/** Strips type syntax and parentheses; a member path string or a value without a node stays as it is. */
export function unwrapResourceExpression(node: Value): Value {
  return isNode(node) ? unwrapExpression(node, TYPE_AND_PARENS) : node;
}

type ResourceScope = {
  parent?: ResourceScope;
  bindings: Map<string, Node>;
  functionScope: boolean;
};

/** oxc types every function body as nullable for `declare function`, which has its own node type. */
type FunctionWithBody = FunctionNode & { body: FunctionBody | Expression };

export function isFunctionNode(value: Value): value is FunctionWithBody {
  return (
    isNode(value) &&
    (value.type === "ArrowFunctionExpression" ||
      value.type === "FunctionExpression" ||
      value.type === "FunctionDeclaration")
  );
}

const BLOCK_SCOPE_TYPES: ReadonlySet<string> = new Set([
  "BlockStatement",
  "ClassExpression",
  "CatchClause",
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  "SwitchStatement",
]);

/** The properties of a node that hold child nodes, or arrays of them, in key order. */
function childValues(node: Node): unknown[] {
  return Object.keys(node)
    .filter((key) => key !== "__doctorParent")
    .map((key) => Reflect.get(node, key));
}

export function resourceBindings(program: Node): (node: Value) => Node | undefined {
  const scopes = new WeakMap<Node, ResourceScope>();
  function bind(pattern: Node | null | undefined, scope: ResourceScope): void {
    if (!pattern) return;
    if (pattern.type === "Identifier") scope.bindings.set(pattern.name, pattern);
    else if (pattern.type === "RestElement") bind(pattern.argument, scope);
    else if (pattern.type === "AssignmentPattern") bind(pattern.left, scope);
    else if (pattern.type === "ArrayPattern")
      for (const item of pattern.elements) bind(item, scope);
    else if (pattern.type === "ObjectPattern")
      for (const item of pattern.properties)
        bind(item.type === "RestElement" ? item.argument : item.value, scope);
  }
  function index(value: unknown, scope: ResourceScope): void {
    if (Array.isArray(value)) {
      for (const child of value) index(child, scope);
      return;
    }
    if (!isNode(value)) return;
    const node = value;
    if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration")
      bind(node.id, scope);
    const isFunction = isFunctionNode(node);
    if (isFunction || BLOCK_SCOPE_TYPES.has(node.type)) {
      scope = { parent: scope, bindings: new Map(), functionScope: isFunction };
      if (isFunction) {
        if (node.type === "FunctionExpression") bind(node.id, scope);
        for (const param of node.params) bind(param, scope);
      }
      if (node.type === "ClassExpression") bind(node.id, scope);
      if (node.type === "CatchClause") bind(node.param, scope);
    }
    scopes.set(node, scope);
    if (node.type === "VariableDeclaration") {
      let owner = scope;
      if (node.kind === "var") while (!owner.functionScope && owner.parent) owner = owner.parent;
      for (const declaration of node.declarations) bind(declaration.id, owner);
    }
    if (node.type === "ImportDeclaration")
      for (const specifier of node.specifiers) bind(specifier.local, scope);
    for (const child of childValues(node)) index(child, scope);
  }
  index(program, { bindings: new Map(), functionScope: true });
  return (node) => {
    if (!isNodeOf(node, "Identifier")) return undefined;
    for (let scope = scopes.get(node); scope; scope = scope.parent) {
      const binding = scope.bindings.get(node.name);
      if (binding) return binding;
    }
    return undefined;
  };
}

/** Visits `root` and every node below it, except inside the functions it meets. */
export function walkEvaluation(root: Node, visit: (node: Node) => void): void {
  const walkValue = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) walkValue(child);
      return;
    }
    if (!isNode(value)) return;
    visit(value);
    if (!isFunctionNode(value)) for (const child of childValues(value)) walkValue(child);
  };
  walkValue(root);
}
