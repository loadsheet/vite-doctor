import { unwrapExpression, PARENS } from "../../../core/ast.js";
import {
  someNode,
  isWithin,
  isFunctionLike,
  isFunctionExpression,
  isConstructor,
  isClass,
  hasHeritage,
  isPropertyDeclaration,
  isPropertyAssignment,
  isOptionalChain,
  accessName,
  isIdentifier,
  isNullLiteral,
  isNumericLiteral,
  type Node,
} from "./nodes.js";
import { isNonAbruptElement } from "./unconditional.js";

interface BindingParts {
  name: Node;
  initializer?: Node;
}

function bindingParts(node: Node): BindingParts {
  if (node.type === "TSParameterProperty") return bindingParts(node.parameter);
  if (node.type === "AssignmentPattern") return { name: node.left, initializer: node.right };
  if (node.type === "RestElement") return { name: node.argument };
  return { name: node };
}

export function isImmediateInvocation(node: Node, load: Node, allowAwaitedAsync = false): boolean {
  const constructor = isConstructor(node);
  if (
    !(isFunctionExpression(node) || node.type === "ArrowFunctionExpression" || constructor) ||
    node.generator
  )
    return false;
  let expression = constructor ? node.parent.parent?.parent : node;
  if (constructor && expression?.type !== "ClassExpression") return false;
  while (expression.parent?.type === "ParenthesizedExpression") expression = expression.parent;
  let method: string | undefined;
  const name = accessName(expression.parent);
  if (expression.parent?.object === expression && (name === "call" || name === "apply")) {
    method = name;
    expression = expression.parent;
    while (expression.parent?.type === "ParenthesizedExpression") expression = expression.parent;
  }
  const call = expression.parent;
  if (
    node.async &&
    !(
      allowAwaitedAsync &&
      call?.type === "CallExpression" &&
      call.parent?.type === "AwaitExpression"
    )
  )
    return false;
  if (
    !(call?.type === "CallExpression" || call?.type === "NewExpression") ||
    isOptionalChain(call) ||
    call.callee !== expression ||
    (constructor && call.type !== "NewExpression") ||
    (call.type === "NewExpression" && (method || node.type === "ArrowFunctionExpression"))
  )
    return false;
  if (!call.arguments.every(isNonAbruptElement)) return false;
  if (call.type === "NewExpression" && constructor) {
    const owner = node.parent.parent.parent;
    if (
      hasHeritage(owner) ||
      owner.decorators?.length ||
      owner.body.body.some(
        (member: Node) =>
          member.computed ||
          member.type === "StaticBlock" ||
          (isPropertyDeclaration(member) && member.value && !isNonAbruptElement(member.value)) ||
          member.decorators?.length,
      )
    )
      return false;
  }
  const params: Node[] = node.params;
  const index = params.findIndex((parameter) => isWithin(load, parameter));
  if (call.arguments.some((arg: Node) => arg.type === "SpreadElement")) return false;
  let args: Node[] = call.arguments;
  if (method === "call") args = args.slice(1);
  if (method === "apply") {
    const list = unwrapExpression(args[1], PARENS);
    if (!list || isUndefined(list) || isNullLiteral(list)) args = [];
    else if (
      list.type === "ArrayExpression" &&
      !list.elements.some((element: Node) => element?.type === "SpreadElement")
    )
      args = list.elements;
    else return false;
  }
  for (const [offset, parameter] of params.entries()) {
    if (offset === index) break;
    const { name, initializer } = bindingParts(parameter);
    if (name.type !== "Identifier") return false;
    if (isUndefined(args[offset]) && initializer && !isNonAbruptElement(initializer)) return false;
  }
  if (node.body && isWithin(load, node.body)) return true;
  if (index < 0) return false;
  return bindingDefaultExecutes(bindingParts(params[index]), args[index] ?? undefined, load);
}

export function isUndefined(value: Node): boolean {
  if (!value) return true;
  value = unwrapExpression(value, PARENS);
  return (
    (value.type === "UnaryExpression" &&
      value.operator === "void" &&
      isNumericLiteral(value.argument)) ||
    (isIdentifier(value, "undefined") && !shadowsName(value, "undefined"))
  );
}

export function literalPropertyName(key: Node, computed: boolean): string | undefined {
  if (computed) key = unwrapExpression(key, PARENS);
  else if (key.type === "Identifier") return key.name;
  return key.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number")
    ? String(key.value)
    : undefined;
}

function bindingDefaultExecutes(binding: BindingParts, value: Node, load: Node): boolean {
  if (isUndefined(value) && binding.initializer) {
    if (isWithin(load, binding.initializer)) return true;
    value = binding.initializer;
  }
  if (!value || binding.name.type === "Identifier") return false;
  value = unwrapExpression(value, PARENS);
  if (binding.name.type === "ObjectPattern" && value.type === "ObjectExpression") {
    if (
      value.properties.some(
        (property: Node) =>
          !isPropertyAssignment(property) ||
          literalPropertyName(property.key, property.computed) === undefined ||
          (!property.computed && literalPropertyName(property.key, false) === "__proto__"),
      )
    )
      return false;
    for (const element of binding.name.properties) {
      if (element.type === "RestElement" || !isWithin(load, element)) continue;
      const name = literalPropertyName(element.key, element.computed);
      if (name === undefined) return false;
      const property = value.properties.findLast(
        (item: Node) => literalPropertyName(item.key, item.computed) === name,
      );
      if (!property && Object.hasOwn(Object.prototype, name)) return false;
      return bindingDefaultExecutes(bindingParts(element.value), property?.value, load);
    }
  }
  if (binding.name.type === "ArrayPattern" && value.type === "ArrayExpression") {
    if (value.elements.some((element: Node) => element?.type === "SpreadElement")) return false;
    for (const [index, element] of binding.name.elements.entries()) {
      if (!element || element.type === "RestElement" || !isWithin(load, element)) continue;
      return bindingDefaultExecutes(
        bindingParts(element),
        value.elements[index] ?? undefined,
        load,
      );
    }
  }
  return false;
}

function binds(pattern: Node, identifier: string): boolean {
  switch (pattern?.type) {
    case "Identifier":
      return pattern.name === identifier;
    case "AssignmentPattern":
      return binds(pattern.left, identifier);
    case "RestElement":
      return binds(pattern.argument, identifier);
    case "TSParameterProperty":
      return binds(pattern.parameter, identifier);
    case "ObjectPattern":
      return pattern.properties.some((property: Node) =>
        binds(property.type === "Property" ? property.value : property, identifier),
      );
    case "ArrayPattern":
      return pattern.elements.some((element: Node) => binds(element, identifier));
    default:
      return false;
  }
}

function bindingContains(declarator: Node, node: Node): boolean {
  const blockScoped = declarator.parent?.kind !== "var";
  for (let scope = declarator.parent; scope; scope = scope.parent) {
    if (
      scope.type === "Program" ||
      scope.type === "TSModuleBlock" ||
      isFunctionLike(scope) ||
      (blockScoped &&
        [
          "BlockStatement",
          "StaticBlock",
          "CatchClause",
          "ForStatement",
          "ForInStatement",
          "ForOfStatement",
        ].includes(scope.type))
    )
      return isWithin(node, scope);
    // TypeScript scopes switch declarations to the case block, which excludes the discriminant.
    if (blockScoped && scope.type === "SwitchStatement")
      return scope.cases.some((item: Node) => isWithin(node, item));
  }
  return false;
}

export function shadowsName(node: Node, identifier: string): boolean {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (
      (isFunctionExpression(scope) || scope.type === "ClassExpression") &&
      scope.id?.name === identifier
    )
      return true;
    if (isFunctionLike(scope) && scope.params?.some((param: Node) => binds(param, identifier)))
      return true;
    if (scope.type === "CatchClause" && binds(scope.param, identifier)) return true;
    if (
      scope.type !== "Program" &&
      scope.type !== "BlockStatement" &&
      scope.type !== "TSModuleBlock" &&
      scope.type !== "StaticBlock"
    )
      continue;
    const program = scope.type === "Program";
    if (
      someNode(
        scope,
        (child) => child !== scope && declaresName(child, identifier, node, program),
        (child) =>
          child === scope ||
          !(child.type === "TSModuleBlock" || isFunctionLike(child) || isClass(child)),
      )
    )
      return true;
  }
  return false;
}

/** Whether `child`, a node in the scope that holds `node`, declares a value named `identifier`. */
function declaresName(child: Node, identifier: string, node: Node, program: boolean): boolean {
  return (
    (child.type === "VariableDeclarator" &&
      binds(child.id, identifier) &&
      bindingContains(child, node) &&
      !(
        (identifier === "require" || identifier === "module") &&
        program &&
        !child.init &&
        child.parent.kind === "var"
      ) &&
      !child.parent.declare) ||
    ((child.type === "FunctionDeclaration" ||
      child.type === "TSDeclareFunction" ||
      child.type === "ClassDeclaration") &&
      !child.declare &&
      child.id?.name === identifier &&
      isWithin(node, child.parent)) ||
    ((child.type === "ImportDefaultSpecifier" || child.type === "ImportNamespaceSpecifier") &&
      child.parent.importKind !== "type" &&
      child.local.name === identifier) ||
    (child.type === "ImportSpecifier" &&
      child.importKind !== "type" &&
      child.parent.importKind !== "type" &&
      child.local.name === identifier) ||
    (child.type === "TSImportEqualsDeclaration" &&
      child.importKind !== "type" &&
      child.id.name === identifier)
  );
}
