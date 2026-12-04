import { nearestFunctionOrProgram, walkScriptLocal } from "../../../../../core/rule-authoring.js";
import type { RuleContext } from "../../../../../core/index.js";
import {
  findFunctionVar,
  findStatementBinding,
} from "../../../../../core/internal/script-index.js";
import {
  type FunctionNode,
  isFunctionNode,
  isNode,
  type Node,
  type NodeOf,
  parentOf,
} from "../../../../../core/ast.js";

/** Each script node's parent, as `getScriptParents` collects them. */
export type Parents = WeakMap<Node, Node> & { readonly templateExpressionRoot?: Node };

// Shared so memoized alias checks can hit for "after every write" references.
export const UNBOUNDED_REFERENCE: { readonly start: number } = Object.freeze({ start: Infinity });

export function containingFunction(node: Node, parents: Parents): FunctionNode | null {
  let current = parents.get(node);
  while (current) {
    if (isFunctionNode(current)) return current;
    current = parents.get(current);
  }
  return null;
}

export function getScriptParents(ctx: RuleContext): Parents {
  const key = `nuxt:script-parents:${ctx.file.relativePath}:${ctx.file.hash}`;
  const cached = ctx.cache.get<Parents>(key);
  if (cached) return cached;
  const parents: Parents = new WeakMap();
  walkScriptLocal(ctx.file.scriptAst, (node) => {
    for (const [key, value] of Object.entries(node)) {
      if (key === "__doctorParent" || key === "parent") continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (isNode(child)) parents.set(child, node);
      }
    }
  });
  ctx.cache.set(key, parents);
  return parents;
}

export function functionBinding(fn: FunctionNode, parents: Parents): Node {
  let expression: Node = fn;
  const method = parents.get(expression);
  if (method?.type === "MethodDefinition") {
    const classNode = parents.get(method);
    if (classNode?.type !== "ClassBody") return fn;
    const owner = parents.get(classNode);
    if (owner?.type === "ClassDeclaration") return owner;
    if (owner?.type !== "ClassExpression") return fn;
    expression = owner;
  }
  for (
    let property = parents.get(expression);
    property?.type === "Property";
    property = parents.get(expression)
  ) {
    const object = parents.get(property);
    if (property.value !== expression || object?.type !== "ObjectExpression") break;
    expression = object;
  }
  const parent = parents.get(expression);
  if (parent?.type === "AssignmentExpression" && parent.operator === "=") {
    let target: Node = parent.left;
    while (target.type === "MemberExpression") target = target.object;
    if (target.type === "Identifier")
      return resolveLocalBinding(parent, target.name, parents) ?? fn;
  }
  return parent?.type === "VariableDeclarator" ? parent : fn;
}

/** The value of a literal key: `a["b"]` and `a[1]` give `b` and `1`, `a.b` gives `b`. */
export function memberKeyValue(
  member: NodeOf<"MemberExpression">,
): NodeOf<"Literal">["value"] | undefined {
  const { property } = member;
  if (member.computed) return property.type === "Literal" ? property.value : undefined;
  return property.type === "Identifier" || property.type === "PrivateIdentifier"
    ? property.name
    : undefined;
}

/** The value of a literal property key: `{ b: 1 }`, `{ "b": 1 }` and `{ [1]: 1 }` give `b`, `b` and `1`. */
export function propertyKeyValue(
  property: NodeOf<"Property">,
): NodeOf<"Literal">["value"] | undefined {
  const { key } = property;
  if (property.computed) return key.type === "Literal" ? key.value : undefined;
  if (key.type === "Identifier") return key.name;
  return key.type === "Literal" ? key.value : undefined;
}

export function patternBinds(node: Node | null | undefined, name: string): boolean {
  if (!node) return false;
  if (node.type === "Identifier") return node.name === name;
  if (node.type === "AssignmentPattern") return patternBinds(node.left, name);
  if (node.type === "RestElement") return patternBinds(node.argument, name);
  if (node.type === "ArrayPattern") return node.elements.some((item) => patternBinds(item, name));
  if (node.type === "ObjectPattern")
    return node.properties.some((item) =>
      patternBinds(item.type === "RestElement" ? item.argument : item.value, name),
    );
  return false;
}

export function resolveLocalBinding(
  node: Node | null | undefined,
  name: string,
  parents: Parents,
): Node | null {
  for (
    let scope: Node | undefined = node ?? undefined, child: Node | null = null;
    scope;
    child = scope, scope = parents.get(scope)
  ) {
    if (isFunctionNode(scope)) {
      const parameter = scope.params.find((param) => patternBinds(param, name));
      if (parameter) return parameter;
      const local = child === scope.body ? findFunctionVar(scope.body, name) : null;
      if (local) return local;
      if (scope.id?.name === name) return scope;
    }
    if (scope.type === "CatchClause" && scope.param && patternBinds(scope.param, name))
      return scope.param;
    const binding = findStatementBinding(scope, name);
    if (binding) return binding;
  }
  return null;
}

export function nearestVariableDeclarator(
  node: Node,
  parents?: Parents,
): NodeOf<"VariableDeclarator"> | null {
  let current = parents?.get(node) ?? parentOf(node) ?? node.parent;
  while (current) {
    if (current.type === "VariableDeclarator") return current;
    if (nearestFunctionOrProgram(current) === current) return null;
    current = parents?.get(current) ?? parentOf(current) ?? current.parent;
  }
  return null;
}
