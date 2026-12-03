import {
  isNode,
  parentOf,
  unwrapExpression,
  type Node,
  type WrapperSet,
} from "../../../../../core/ast.js";

// Core's TYPE_PARENS_CHAIN plus `TSInstantiationExpression`.
const WRAPPERS: WrapperSet = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ChainExpression",
]);
const WRAPPER_TYPES: ReadonlySet<string> = WRAPPERS;

/** Whether `node` is part of an `h()` call or JSX inside `fn`. */
export function isVnodeContent(node: Node, fn?: Node): boolean {
  let child: Node = node;
  for (
    let parent = parentOrImported(node);
    parent && child !== fn;
    child = parent, parent = parentOrImported(parent)
  ) {
    if (parent.type === "JSXElement" || parent.type === "JSXFragment") return true;
    if (parent.type === "CallExpression") {
      const callee = unwrap(parent.callee);
      if (
        callee.type === "Identifier" &&
        (callee.name === "h" || callee.name === "createVNode") &&
        parent.callee !== child
      )
        return true;
    }
  }
  return false;
}

/** A callback passed to a method call, such as `items.find(...)`, that runs before it returns. */
export function isMethodCallback(fn: Node): boolean {
  const call = parentOrImported(fn);
  return (
    call?.type === "CallExpression" &&
    call.callee !== fn &&
    unwrap(call.callee).type === "MemberExpression"
  );
}

export function missingLocale(node: Node | undefined): boolean {
  const value = unwrap(node);
  return !value || (value.type === "Identifier" && value.name === "undefined");
}

/** Whether date options leave out `timeZone`. Options Doctor cannot read count as setting it. */
export function missingTimeZone(node: Node | undefined): boolean {
  const value = unwrap(node);
  if (!value || (value.type === "Identifier" && value.name === "undefined")) return true;
  if (value.type !== "ObjectExpression") return false;
  // A computed `[timeZone]` key counts as `timeZone`, unlike core's propertyName.
  return !value.properties.some(
    (property) =>
      property.type === "SpreadElement" ||
      (property.key.type === "Identifier" && property.key.name === "timeZone") ||
      (property.key.type === "Literal" && property.key.value === "timeZone"),
  );
}

/** Whether an identifier reads a variable, rather than naming a property, key, or type. */
export function isReference(node: Node): boolean {
  const parent = parentOrImported(node);
  if (!parent) return true;
  if (parent.type === "MemberExpression" && parent.property === node && !parent.computed)
    return false;
  if (
    ((parent.type === "Property" && !parent.shorthand) ||
      parent.type === "MethodDefinition" ||
      parent.type === "PropertyDefinition") &&
    parent.key === node &&
    !parent.computed
  )
    return false;
  if (parent.type.startsWith("TS") && !WRAPPER_TYPES.has(parent.type)) return false;
  if (
    parent.type === "ImportSpecifier" ||
    parent.type === "ExportSpecifier" ||
    parent.type === "LabeledStatement"
  )
    return false;
  return true;
}

export function isTypeofOperand(node: Node): boolean {
  let child: Node = node;
  let parent = parentOrImported(node);
  while (parent && WRAPPER_TYPES.has(parent.type)) {
    child = parent;
    parent = parentOrImported(parent);
  }
  return (
    parent?.type === "UnaryExpression" && parent.operator === "typeof" && parent.argument === child
  );
}

export function unwrap<T extends Node | null | undefined>(node: T) {
  return unwrapExpression(node, WRAPPERS);
}

// Doctor links parents only in the file a Rule analyzes; imported modules get their own links.
const importedParents = new WeakMap<Node, Node>();

export function parentOrImported(node: Node): Node | undefined {
  return parentOf(node) ?? importedParents.get(node);
}

export function linkParents(program: Node) {
  const stack: Node[] = [program];
  for (let node = stack.pop(); node; node = stack.pop()) {
    for (const key of Object.keys(node)) {
      if (key === "parent") continue;
      const value: unknown = Reflect.get(node, key);
      const children: unknown[] = Array.isArray(value) ? value : [value];
      for (const child of children) {
        if (!isNode(child)) continue;
        importedParents.set(child, node);
        stack.push(child);
      }
    }
  }
}

const SKIPPED_KEYS = new Set([
  "__doctorParent",
  "parent",
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
]);

/**
 * Visits `node` and its descendants. Returning `false` skips a node's children. Unlike core's
 * `walk`, it follows property order rather than source order and skips type annotations.
 */
export function walk(node: Node | null | undefined, visit: (node: Node) => boolean) {
  walkInPropertyOrder(node, visit);
}

function walkInPropertyOrder(value: unknown, visit: (node: Node) => boolean) {
  if (Array.isArray(value)) {
    const children: unknown[] = value;
    for (const child of children) walkInPropertyOrder(child, visit);
    return;
  }
  if (!isNode(value) || !visit(value)) return;
  for (const key of Object.keys(value)) {
    if (SKIPPED_KEYS.has(key)) continue;
    const child: unknown = Reflect.get(value, key);
    if (child && typeof child === "object") walkInPropertyOrder(child, visit);
  }
}
