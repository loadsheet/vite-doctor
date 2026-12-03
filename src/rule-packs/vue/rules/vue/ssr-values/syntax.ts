import type { AnyNode } from "../../../../../core/rule-authoring.js";
import { parentOf } from "../../../../../core/ast.js";

export const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ChainExpression",
]);

/** Whether `node` is part of an `h()` call or JSX inside `fn`. */
export function isVnodeContent(node: AnyNode, fn?: AnyNode): boolean {
  let child = node;
  for (
    let parent = parentOrImported(node);
    parent && child !== fn;
    child = parent, parent = parentOrImported(parent)
  ) {
    if (parent.type === "JSXElement" || parent.type === "JSXFragment") return true;
    const callee = parent.type === "CallExpression" ? unwrap(parent.callee) : undefined;
    if (
      callee?.type === "Identifier" &&
      (callee.name === "h" || callee.name === "createVNode") &&
      parent.callee !== child
    )
      return true;
  }
  return false;
}

/** A callback passed to a method call, such as `items.find(...)`, that runs before it returns. */
export function isMethodCallback(fn: AnyNode): boolean {
  const call = parentOrImported(fn);
  return (
    call?.type === "CallExpression" &&
    call.callee !== fn &&
    unwrap(call.callee)?.type === "MemberExpression"
  );
}

export function missingLocale(node: AnyNode): boolean {
  const value = unwrap(node);
  return !value || (value.type === "Identifier" && value.name === "undefined");
}

/** Whether date options leave out `timeZone`. Options Doctor cannot read count as setting it. */
export function missingTimeZone(node: AnyNode): boolean {
  const value = unwrap(node);
  if (!value || (value.type === "Identifier" && value.name === "undefined")) return true;
  if (value.type !== "ObjectExpression") return false;
  return !(value.properties ?? []).some(
    (property: AnyNode) =>
      property.type === "SpreadElement" ||
      (property.key?.name ?? property.key?.value) === "timeZone",
  );
}

/** Whether an identifier reads a variable, rather than naming a property, key, or type. */
export function isReference(node: AnyNode): boolean {
  const parent = parentOrImported(node);
  if (!parent) return true;
  if (parent.type === "MemberExpression" && parent.property === node && !parent.computed)
    return false;
  if (
    (parent.type === "Property" ||
      parent.type === "MethodDefinition" ||
      parent.type === "PropertyDefinition") &&
    parent.key === node &&
    !parent.computed &&
    !parent.shorthand
  )
    return false;
  if (parent.type?.startsWith("TS") && !WRAPPERS.has(parent.type)) return false;
  if (
    parent.type === "ImportSpecifier" ||
    parent.type === "ExportSpecifier" ||
    parent.type === "LabeledStatement"
  )
    return false;
  return true;
}

export function isTypeofOperand(node: AnyNode): boolean {
  let child = node;
  let parent = parentOrImported(node);
  while (WRAPPERS.has(parent?.type)) {
    child = parent;
    parent = parentOrImported(parent);
  }
  return (
    parent?.type === "UnaryExpression" && parent.operator === "typeof" && parent.argument === child
  );
}

export function unwrap(node: AnyNode): AnyNode {
  while (WRAPPERS.has(node?.type)) node = node.expression;
  return node;
}

// Doctor links parents only in the file a Rule analyzes; imported modules get their own links.
const importedParents = new WeakMap<object, AnyNode>();

export function parentOrImported(node: AnyNode): AnyNode {
  return parentOf(node) ?? importedParents.get(node);
}

export function linkParents(program: AnyNode) {
  const stack: AnyNode[] = [program];
  while (stack.length) {
    const node = stack.pop();
    for (const [key, value] of Object.entries(node)) {
      if (key === "parent") continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (!child || typeof child !== "object" || typeof child.type !== "string") continue;
        importedParents.set(child, node);
        stack.push(child);
      }
    }
  }
}

/** Visits `node` and its descendants. Returning `false` skips a node's children. */
export function walk(node: AnyNode, visit: (node: AnyNode) => boolean) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node.type !== "string") return;
  if (!visit(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (
      key === "__doctorParent" ||
      key === "parent" ||
      key === "typeAnnotation" ||
      key === "returnType" ||
      key === "typeParameters" ||
      key === "typeArguments"
    )
      continue;
    if (value && typeof value === "object") walk(value, visit);
  }
}
