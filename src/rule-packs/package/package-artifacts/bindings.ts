import { unwrapExpression, PARENS, type Node, type NodeOf } from "../../../core/ast.js";
import {
  treeHas,
  isWithin,
  isFunctionLike,
  isFunctionExpression,
  isConstructor,
  isClass,
  hasHeritage,
  computedKey,
  isDecorated,
  isPropertyDeclaration,
  isPropertyAssignment,
  isOptionalChain,
  accessName,
  isIdentifier,
  isNullLiteral,
  isNumericLiteral,
  outerParens,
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
  if (node.type !== "FunctionExpression" && node.type !== "ArrowFunctionExpression") return false;
  const constructor = isConstructor(node);
  if (
    !(isFunctionExpression(node) || node.type === "ArrowFunctionExpression" || constructor) ||
    node.generator
  )
    return false;
  // A constructor runs when its class expression is instantiated.
  const owner = constructor ? node.parent?.parent?.parent : undefined;
  if (constructor && owner?.type !== "ClassExpression") return false;
  let expression = outerParens(owner ?? node);
  let method: string | undefined;
  const member = expression.parent;
  const name = accessName(member);
  if (
    member?.type === "MemberExpression" &&
    member.object === expression &&
    (name === "call" || name === "apply")
  ) {
    method = name;
    expression = outerParens(member);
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
    (call.type === "NewExpression" &&
      (method !== undefined || node.type === "ArrowFunctionExpression"))
  )
    return false;
  if (!call.arguments.every(isNonAbruptElement)) return false;
  if (
    call.type === "NewExpression" &&
    owner?.type === "ClassExpression" &&
    (hasHeritage(owner) ||
      owner.decorators.length > 0 ||
      owner.body.body.some(
        (item) =>
          computedKey(item) !== undefined ||
          item.type === "StaticBlock" ||
          (isPropertyDeclaration(item) && item.value !== null && !isNonAbruptElement(item.value)) ||
          isDecorated(item),
      ))
  )
    return false;
  const params: Node[] = node.params;
  const index = params.findIndex((parameter) => isWithin(load, parameter));
  if (call.arguments.some((arg) => arg.type === "SpreadElement")) return false;
  let args: ReadonlyArray<Node | null> = call.arguments;
  if (method === "call") args = args.slice(1);
  if (method === "apply") {
    const list = unwrapExpression(args.at(1), PARENS);
    if (!list || isUndefined(list) || isNullLiteral(list)) args = [];
    else if (
      list.type === "ArrayExpression" &&
      !list.elements.some((element) => element?.type === "SpreadElement")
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

export function isUndefined(value: Node | null | undefined): boolean {
  if (!value) return true;
  const expression = unwrapExpression(value, PARENS);
  return (
    (expression.type === "UnaryExpression" &&
      expression.operator === "void" &&
      isNumericLiteral(expression.argument)) ||
    (isIdentifier(expression, "undefined") && !shadowsName(expression, "undefined"))
  );
}

/**
 * Kept local instead of core `propertyKey`: numeric keys give their string form and computed keys
 * lose their parentheses.
 */
export function literalPropertyName(key: Node, computed: boolean): string | undefined {
  if (computed) key = unwrapExpression(key, PARENS);
  else if (key.type === "Identifier") return key.name;
  return key.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number")
    ? String(key.value)
    : undefined;
}

function bindingDefaultExecutes(
  binding: BindingParts,
  input: Node | null | undefined,
  load: Node,
): boolean {
  let value = input;
  if (isUndefined(value) && binding.initializer) {
    if (isWithin(load, binding.initializer)) return true;
    value = binding.initializer;
  }
  const pattern = binding.name;
  if (!value || pattern.type === "Identifier") return false;
  value = unwrapExpression(value, PARENS);
  if (pattern.type === "ObjectPattern" && value.type === "ObjectExpression") {
    if (
      value.properties.some(
        (property) =>
          property.type !== "Property" ||
          !isPropertyAssignment(property) ||
          literalPropertyName(property.key, property.computed) === undefined ||
          (!property.computed && literalPropertyName(property.key, false) === "__proto__"),
      )
    )
      return false;
    for (const element of pattern.properties) {
      if (element.type === "RestElement" || !isWithin(load, element)) continue;
      const name = literalPropertyName(element.key, element.computed);
      if (name === undefined) return false;
      const property = value.properties.findLast(
        (item) => item.type === "Property" && literalPropertyName(item.key, item.computed) === name,
      );
      if (!property && Object.hasOwn(Object.prototype, name)) return false;
      // Every property is a plain assignment here, checked above.
      const propertyValue = property?.type === "Property" ? property.value : undefined;
      return bindingDefaultExecutes(bindingParts(element.value), propertyValue, load);
    }
  }
  if (pattern.type === "ArrayPattern" && value.type === "ArrayExpression") {
    if (value.elements.some((element) => element?.type === "SpreadElement")) return false;
    for (const [index, element] of pattern.elements.entries()) {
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

function binds(pattern: Node | null | undefined, identifier: string): boolean {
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
      return pattern.properties.some((property) =>
        binds(property.type === "Property" ? property.value : property, identifier),
      );
    case "ArrayPattern":
      return pattern.elements.some((element) => binds(element, identifier));
    default:
      return false;
  }
}

function bindingContains(declarator: NodeOf<"VariableDeclarator">, node: Node): boolean {
  const blockScoped = !isVarDeclarator(declarator);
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
      return scope.cases.some((item) => isWithin(node, item));
  }
  return false;
}

export function shadowsName(node: Node, identifier: string): boolean {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (
      ((scope.type === "FunctionExpression" && isFunctionExpression(scope)) ||
        scope.type === "ClassExpression") &&
      scope.id?.name === identifier
    )
      return true;
    if (
      isFunctionLike(scope) &&
      "params" in scope &&
      scope.params.some((param) => binds(param, identifier))
    )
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
      treeHas(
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
        isVarDeclarator(child)
      ) &&
      !(child.parent?.type === "VariableDeclaration" && child.parent.declare)) ||
    ((child.type === "FunctionDeclaration" ||
      child.type === "TSDeclareFunction" ||
      child.type === "ClassDeclaration") &&
      !child.declare &&
      child.id?.name === identifier &&
      isWithin(node, child.parent)) ||
    ((child.type === "ImportDefaultSpecifier" || child.type === "ImportNamespaceSpecifier") &&
      !inTypeOnlyImport(child) &&
      child.local.name === identifier) ||
    (child.type === "ImportSpecifier" &&
      child.importKind !== "type" &&
      !inTypeOnlyImport(child) &&
      child.local.name === identifier) ||
    (child.type === "TSImportEqualsDeclaration" &&
      child.importKind !== "type" &&
      child.id.name === identifier)
  );
}

function isVarDeclarator(declarator: NodeOf<"VariableDeclarator">): boolean {
  const declaration = declarator.parent;
  return declaration?.type === "VariableDeclaration" && declaration.kind === "var";
}

function inTypeOnlyImport(specifier: Node): boolean {
  const declaration = specifier.parent;
  return declaration?.type === "ImportDeclaration" && declaration.importKind === "type";
}
