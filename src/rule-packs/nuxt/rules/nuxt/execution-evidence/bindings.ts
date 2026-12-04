import {
  type AnyNode,
  nearestFunctionOrProgram,
  walkScriptLocal,
} from "../../../../../core/rule-authoring.js";
import type { RuleContext } from "../../../../../core/index.js";
import {
  findFunctionVar,
  findStatementBinding,
} from "../../../../../core/internal/script-index.js";
import { parentOf } from "../../../../../core/ast.js";

// Shared so memoized alias checks can hit for "after every write" references.
export const UNBOUNDED_REFERENCE = Object.freeze({ start: Infinity });

export function containingFunction(node: AnyNode, parents: WeakMap<AnyNode, AnyNode>): AnyNode {
  let current = parents.get(node);
  while (current) {
    if (
      ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
        current.type,
      )
    )
      return current;
    current = parents.get(current);
  }
  return null;
}

export function getScriptParents(ctx: RuleContext): WeakMap<AnyNode, AnyNode> {
  const key = `nuxt:script-parents:${ctx.file.relativePath}:${ctx.file.hash}`;
  const cached = ctx.cache.get<WeakMap<AnyNode, AnyNode>>(key);
  if (cached) return cached;
  const parents = new WeakMap<AnyNode, AnyNode>();
  walkScriptLocal(ctx.file.scriptAst, (node) => {
    for (const [key, value] of Object.entries(node)) {
      if (key === "__doctorParent" || key === "parent") continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child === "object" && "type" in child) parents.set(child, node);
      }
    }
  });
  ctx.cache.set(key, parents);
  return parents;
}

export function functionBinding(fn: AnyNode, parents: WeakMap<AnyNode, AnyNode>) {
  let expression = fn;
  if (parents.get(expression)?.type === "MethodDefinition") {
    const classNode = parents.get(parents.get(expression));
    if (classNode?.type !== "ClassBody") return fn;
    expression = parents.get(classNode);
    if (expression?.type === "ClassDeclaration") return expression;
    if (expression?.type !== "ClassExpression") return fn;
  }
  while (parents.get(expression)?.type === "Property") {
    const property = parents.get(expression);
    const object = parents.get(property);
    if (property.value !== expression || object?.type !== "ObjectExpression") break;
    expression = object;
  }
  const parent = parents.get(expression);
  if (parent?.type === "AssignmentExpression" && parent.operator === "=") {
    let target = parent.left;
    while (target?.type === "MemberExpression") target = target.object;
    if (target?.type === "Identifier")
      return resolveLocalBinding(parent, target.name, parents) ?? fn;
  }
  return parent?.type === "VariableDeclarator" ? parent : fn;
}

export function patternBinds(node: AnyNode, name: string): boolean {
  if (!node) return false;
  if (node.type === "Identifier") return node.name === name;
  if (node.type === "AssignmentPattern") return patternBinds(node.left, name);
  if (node.type === "RestElement") return patternBinds(node.argument, name);
  if (node.type === "ArrayPattern")
    return node.elements.some((item: AnyNode) => patternBinds(item, name));
  if (node.type === "ObjectPattern")
    return node.properties.some((item: AnyNode) => patternBinds(item.value ?? item.argument, name));
  return false;
}

export function resolveLocalBinding(
  node: AnyNode,
  name: string,
  parents: WeakMap<AnyNode, AnyNode>,
): AnyNode {
  for (let scope = node, child = null; scope; child = scope, scope = parents.get(scope)) {
    if (
      ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(scope.type)
    ) {
      const parameter = scope.params.find((param: AnyNode) => patternBinds(param, name));
      if (parameter) return parameter;
      const local = child === scope.body ? findFunctionVar(scope.body, name) : null;
      if (local) return local;
      if (scope.id?.name === name) return scope;
    }
    if (scope.type === "CatchClause" && patternBinds(scope.param, name)) return scope.param;
    const binding = findStatementBinding(scope, name);
    if (binding) return binding;
  }
  return null;
}

export function nearestVariableDeclarator(node: AnyNode, parents?: WeakMap<AnyNode, AnyNode>) {
  let current = parents?.get(node) ?? parentOf(node) ?? node.parent;
  while (current) {
    if (current.type === "VariableDeclarator") return current;
    if (nearestFunctionOrProgram(current) === current) return null;
    current = parents?.get(current) ?? parentOf(current) ?? current.parent;
  }
  return null;
}
