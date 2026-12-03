import type { ClassElement, NumericLiteral } from "oxc-parser";
import { isNode, type Node, type NodeOf } from "../../../core/ast.js";

// Nodes here carry the `parent` links linkParents sets, with TypeScript-shaped ancestry, so
// ancestor walks read `node.parent` instead of core `parentOf`.

/** A function, or a TypeScript signature, whose body or parameters start a new scope. */
type FunctionLike = NodeOf<
  | "FunctionDeclaration"
  | "FunctionExpression"
  | "ArrowFunctionExpression"
  | "TSDeclareFunction"
  | "TSEmptyBodyFunctionExpression"
  | "TSMethodSignature"
  | "TSCallSignatureDeclaration"
  | "TSConstructSignatureDeclaration"
  | "TSFunctionType"
  | "TSConstructorType"
  | "TSIndexSignature"
>;
type ClassNode = NodeOf<"ClassDeclaration" | "ClassExpression">;
export type PropertyDeclaration = NodeOf<
  | "PropertyDefinition"
  | "AccessorProperty"
  | "TSAbstractPropertyDefinition"
  | "TSAbstractAccessorProperty"
>;

// Widened to string so a lookup takes any node type.
const functionLikeTypes: ReadonlySet<string> = new Set<FunctionLike["type"]>([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "TSDeclareFunction",
  "TSEmptyBodyFunctionExpression",
  "TSMethodSignature",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
  "TSFunctionType",
  "TSConstructorType",
  "TSIndexSignature",
]);

const propertyDeclarationTypes: ReadonlySet<string> = new Set<PropertyDeclaration["type"]>([
  "PropertyDefinition",
  "AccessorProperty",
  "TSAbstractPropertyDefinition",
  "TSAbstractAccessorProperty",
]);

const destructuringTypes: ReadonlySet<string> = new Set([
  "ArrayPattern",
  "ObjectPattern",
  "AssignmentPattern",
  "RestElement",
]);

/**
 * Kept local instead of core `walk`: visits own keys in property order rather than visitor keys
 * sorted by start, and skips the `parent` link that linkParents sets.
 */
export function childNodes(node: Node): Node[] {
  const children: Node[] = [];
  for (const key in node) {
    if (key === "parent") continue;
    const value: unknown = Reflect.get(node, key);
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
  const stack: Node[] = [root];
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

export function isWithin(node: Node, ancestor: Node | null | undefined): boolean {
  if (!ancestor) return false;
  for (let current: Node | null | undefined = node; current; current = current.parent)
    if (current === ancestor) return true;
  return false;
}

export function isFunctionLike(node: Node | null | undefined): node is FunctionLike {
  return !!node && functionLikeTypes.has(node.type);
}

// ESTree wraps methods, accessors and constructors around a FunctionExpression; TypeScript
// treats those as method declarations, not function expressions.
export function isFunctionExpression(node: Node | null | undefined): boolean {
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
    node.type === "FunctionExpression" &&
    node.parent?.type === "MethodDefinition" &&
    node.parent.kind === "constructor"
  );
}

export function isClass(node: Node | null | undefined): node is ClassNode {
  return node?.type === "ClassDeclaration" || node?.type === "ClassExpression";
}

export function hasHeritage(node: ClassNode): boolean {
  return node.superClass !== null || (node.implements?.length ?? 0) > 0;
}

/** The key of a class member written `[key]`, or undefined. */
export function computedKey(member: ClassElement): Node | undefined {
  return "computed" in member && member.computed ? member.key : undefined;
}

export function isDecorated(member: ClassElement): boolean {
  return "decorators" in member && member.decorators.length > 0;
}

export function isPropertyDeclaration(node: Node): node is PropertyDeclaration {
  return propertyDeclarationTypes.has(node.type);
}

export function isPropertyAssignment(node: Node): boolean {
  return node.type === "Property" && node.kind === "init" && !node.method && !node.shorthand;
}

export function isOptionalChain(node: Node): boolean {
  for (let current = node; ;) {
    if (current.type === "CallExpression" || current.type === "MemberExpression") {
      if (current.optional) return true;
      current = current.type === "CallExpression" ? current.callee : current.object;
    } else if (current.type === "TSNonNullExpression") current = current.expression;
    else return false;
  }
}

/**
 * Kept local instead of core `memberName`: gives `#name` for private names and nothing for
 * computed keys.
 */
export function accessName(node: Node | null | undefined): string | undefined {
  if (node?.type !== "MemberExpression" || node.computed) return undefined;
  return node.property.type === "PrivateIdentifier" ? `#${node.property.name}` : node.property.name;
}

export function isIdentifier(node: Node | null | undefined, name: string): boolean {
  return node?.type === "Identifier" && node.name === name;
}

export function isPromiseAll(node: Node): boolean {
  return (
    node.type === "MemberExpression" &&
    accessName(node) === "all" &&
    isIdentifier(node.object, "Promise")
  );
}

export function argumentsOf(
  node: NodeOf<"CallExpression" | "NewExpression" | "ImportExpression">,
): Node[] {
  if (node.type === "ImportExpression")
    return node.options ? [node.source, node.options] : [node.source];
  return node.arguments;
}

export function isNullLiteral(node: Node): boolean {
  return node.type === "Literal" && node.value === null && !("regex" in node);
}

export function isBooleanLiteral(node: Node, value: boolean): boolean {
  return node.type === "Literal" && node.value === value;
}

export function isNumericLiteral(node: Node): node is NumericLiteral {
  return node.type === "Literal" && typeof node.value === "number";
}

/**
 * Kept local instead of core `staticString`: falls back to the raw text of a template whose
 * escapes do not cook.
 */
export function stringLiteralText(node: Node | null | undefined): string | undefined {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  return undefined;
}

// TypeScript literal expressions: strings, numbers, bigints, regexes and plain templates.
export function isLiteralExpression(node: Node): boolean {
  if (node.type === "TemplateLiteral") return node.expressions.length === 0;
  return (
    node.type === "Literal" &&
    ("regex" in node || ["string", "number", "bigint"].includes(typeof node.value))
  );
}

export function isKeywordLiteral(node: Node): boolean {
  return isNullLiteral(node) || isBooleanLiteral(node, true) || isBooleanLiteral(node, false);
}

export function isPrefixUnary(node: Node): boolean {
  return (
    (node.type === "UnaryExpression" && ["!", "~", "-", "+"].includes(node.operator)) ||
    (node.type === "UpdateExpression" && node.prefix)
  );
}

export function isAssignmentTarget(pattern: Node): boolean {
  let current = pattern;
  let parent = current.parent;
  while (
    parent &&
    (destructuringTypes.has(parent.type) ||
      (parent.type === "Property" && parent.parent?.type === "ObjectPattern"))
  ) {
    current = parent;
    parent = current.parent;
  }
  return (
    (parent?.type === "AssignmentExpression" ||
      parent?.type === "ForInStatement" ||
      parent?.type === "ForOfStatement") &&
    parent.left === current
  );
}
