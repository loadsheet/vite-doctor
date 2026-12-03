import { isNode } from "../../../core/ast.js";
import type { AnyNode } from "../../../core/rule-authoring.js";

// oxc ESTree node, linked to its parent with TypeScript-shaped ancestry (see linkParents).
export type Node = AnyNode;

const signatureTypes = new Set([
  "TSMethodSignature",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
  "TSFunctionType",
  "TSConstructorType",
  "TSIndexSignature",
]);

const propertyDeclarationTypes = new Set([
  "PropertyDefinition",
  "AccessorProperty",
  "TSAbstractPropertyDefinition",
  "TSAbstractAccessorProperty",
]);

export function childNodes(node: Node): Node[] {
  const children: Node[] = [];
  for (const key in node) {
    if (key === "parent") continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) children.push(item);
    } else if (isNode(value)) children.push(value);
  }
  return children;
}

export function walk(root: Node, enter: (node: Node) => boolean | void): void {
  someNode(
    root,
    () => false,
    (node) => enter(node) !== false,
  );
}

/**
 * Whether `test` holds for `root` or a node below it, searched in `walk` order. `enter` returning
 * false skips the children of that node.
 */
export function someNode(
  root: Node,
  test: (node: Node) => boolean,
  enter: (node: Node) => boolean = () => true,
): boolean {
  const stack = [root];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (test(node)) return true;
    if (!enter(node)) continue;
    const children = childNodes(node);
    for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
  }
  return false;
}

/** The outermost parenthesized expression around `node`, or `node` itself. */
export function outerParens(node: Node): Node {
  let current = node;
  while (current.parent?.type === "ParenthesizedExpression") current = current.parent;
  return current;
}

export function isWithin(node: Node, ancestor: Node): boolean {
  if (!ancestor) return false;
  for (let current = node; current; current = current.parent) if (current === ancestor) return true;
  return false;
}

export function isFunctionLike(node: Node): boolean {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression" ||
    node?.type === "TSDeclareFunction" ||
    node?.type === "TSEmptyBodyFunctionExpression" ||
    signatureTypes.has(node?.type)
  );
}

// ESTree wraps methods, accessors and constructors around a FunctionExpression; TypeScript
// treats those as method declarations, not function expressions.
export function isFunctionExpression(node: Node): boolean {
  if (node?.type !== "FunctionExpression") return false;
  const parent = node.parent;
  if (parent?.type === "MethodDefinition" || parent?.type === "TSAbstractMethodDefinition")
    return parent.value !== node;
  return !(
    parent?.type === "Property" &&
    parent.value === node &&
    (parent.method || parent.kind !== "init")
  );
}

export function isConstructor(node: Node): boolean {
  return (
    node?.type === "FunctionExpression" &&
    node.parent?.type === "MethodDefinition" &&
    node.parent.kind === "constructor"
  );
}

export function isClass(node: Node): boolean {
  return node?.type === "ClassDeclaration" || node?.type === "ClassExpression";
}

export function hasHeritage(node: Node): boolean {
  return Boolean(node.superClass) || (node.implements?.length ?? 0) > 0;
}

export function isPropertyDeclaration(node: Node): boolean {
  return propertyDeclarationTypes.has(node?.type);
}

export function isPropertyAssignment(node: Node): boolean {
  return node?.type === "Property" && node.kind === "init" && !node.method && !node.shorthand;
}

export function isOptionalChain(node: Node): boolean {
  for (let current = node; ;) {
    if (current?.type === "CallExpression" || current?.type === "MemberExpression") {
      if (current.optional) return true;
      current = current.type === "CallExpression" ? current.callee : current.object;
    } else if (current?.type === "TSNonNullExpression") current = current.expression;
    else return false;
  }
}

export function accessName(node: Node): string | undefined {
  if (node?.type !== "MemberExpression" || node.computed) return undefined;
  return node.property.type === "PrivateIdentifier" ? `#${node.property.name}` : node.property.name;
}

export function isIdentifier(node: Node, name: string): boolean {
  return node?.type === "Identifier" && node.name === name;
}

export function isPromiseAll(node: Node): boolean {
  return accessName(node) === "all" && isIdentifier(node.object, "Promise");
}

export function argumentsOf(node: Node): Node[] {
  if (node.type === "ImportExpression")
    return node.options ? [node.source, node.options] : [node.source];
  return node.arguments ?? [];
}

export function isNullLiteral(node: Node): boolean {
  return node?.type === "Literal" && node.value === null && !node.regex;
}

export function isBooleanLiteral(node: Node, value: boolean): boolean {
  return node?.type === "Literal" && node.value === value;
}

export function isNumericLiteral(node: Node): boolean {
  return node?.type === "Literal" && typeof node.value === "number";
}

export function stringLiteralText(node: Node): string | undefined {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  return undefined;
}

// TypeScript literal expressions: strings, numbers, bigints, regexes and plain templates.
export function isLiteralExpression(node: Node): boolean {
  if (node?.type === "TemplateLiteral") return node.expressions.length === 0;
  return (
    node?.type === "Literal" &&
    (Boolean(node.regex) || ["string", "number", "bigint"].includes(typeof node.value))
  );
}

export function isKeywordLiteral(node: Node): boolean {
  return isNullLiteral(node) || isBooleanLiteral(node, true) || isBooleanLiteral(node, false);
}

export function isPrefixUnary(node: Node): boolean {
  return (
    (node?.type === "UnaryExpression" && ["!", "~", "-", "+"].includes(node.operator)) ||
    (node?.type === "UpdateExpression" && node.prefix)
  );
}

export function isAssignmentTarget(pattern: Node): boolean {
  let current = pattern;
  while (
    ["ArrayPattern", "ObjectPattern", "AssignmentPattern", "RestElement"].includes(
      current.parent?.type,
    ) ||
    (current.parent?.type === "Property" && current.parent.parent?.type === "ObjectPattern")
  )
    current = current.parent;
  const parent = current.parent;
  return (
    (parent?.type === "AssignmentExpression" ||
      parent?.type === "ForInStatement" ||
      parent?.type === "ForOfStatement") &&
    parent.left === current
  );
}
