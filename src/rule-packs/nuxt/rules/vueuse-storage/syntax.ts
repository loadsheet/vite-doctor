import type { Expression, Program } from "oxc-parser";
import {
  isFunctionNode,
  parentOf,
  type FunctionNode,
  type Node,
  type NodeOf,
  type NodeType,
} from "../../../../core/ast.js";

export type Call = NodeOf<"CallExpression">;

export type Identifier = NodeOf<"Identifier">;

/** The function or program a node runs in. */
export type Owner = FunctionNode | Program;

/** A property key's value: a name, or a literal key's value such as `1` in `{ 1: x }`. */
export type KeyValue = NodeOf<"Literal">["value"];

export type Shadow = { name: string; scope: Node | undefined };

export const DEFERRED_CALLBACKS = new Set([
  "onMounted",
  "onBeforeMount",
  "onActivated",
  "nextTick",
  "onNuxtReady",
]);

const WRAPPERS: ReadonlySet<NodeType> = new Set<NodeType>([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "ParenthesizedExpression",
  "ConditionalExpression",
  "LogicalExpression",
]);

/** The member expression `node.name` that reads `name` from `node`, or `undefined`. */
export function memberOf(node: Node, name: KeyValue) {
  const parent = parentOf(node);
  return parent?.type === "MemberExpression" &&
    parent.object === node &&
    !parent.computed &&
    parent.property.name === name
    ? parent
    : undefined;
}

/** The name a function declaration or a `const name = () => {}` declarator gives `fn`. */
export function functionName(fn: Node): string | undefined {
  if (fn.type === "FunctionDeclaration") return fn.id?.name;
  const declaration = parentOf(fn);
  return declaration?.type === "VariableDeclarator" &&
    declaration.init === fn &&
    declaration.id.type === "Identifier"
    ? declaration.id.name
    : undefined;
}

export function isWriteOnly(node: Node) {
  const value = memberOf(node, "value") ?? node;
  const parent = parentOf(value);
  return (
    parent?.type === "AssignmentExpression" && parent.operator === "=" && parent.left === value
  );
}

// A function such as `const init = () => useLocalStorage(...)` that the file only hands to
// onMounted() or another deferred callback runs after hydration.
export function isInsideDeferredFunction(
  node: Node,
  calls: Call[],
  seen = new Set<string>(),
): boolean {
  for (let current = parentOf(node); current; current = parentOf(current)) {
    if (!isFunctionNode(current)) continue;
    const name = functionName(current);
    if (!name) return false;
    if (seen.has(name)) return false;
    seen.add(name);
    const passes = (call: Call) =>
      call.arguments.some((argument) => argument.type === "Identifier" && argument.name === name);
    const uses = calls.filter(
      (call) => (call.callee.type === "Identifier" && call.callee.name === name) || passes(call),
    );
    if (!uses.length) return false;
    return uses.every((call) => {
      if (DEFERRED_CALLBACKS.has(calleeName(call)) && passes(call)) return true;
      if (isInsideCallback(call, DEFERRED_CALLBACKS)) return true;
      const caller = ownerFunction(call);
      if (!caller || caller.type === "Program") return false;
      return isInsideDeferredFunction(caller, calls, seen);
    });
  }
  return false;
}

export function isDiscarded(call: Call) {
  let current: Node = call;
  for (let parent = parentOf(current); parent && WRAPPERS.has(parent.type);) {
    current = parent;
    parent = parentOf(current);
  }
  return parentOf(current)?.type === "ExpressionStatement";
}

export function boundIdentifier(call: Call): Identifier | null {
  let current: Node = call;
  let parent = parentOf(current);
  while (
    parent &&
    WRAPPERS.has(parent.type) &&
    (parent.type !== "ConditionalExpression" || parent.test !== current)
  ) {
    current = parent;
    parent = parentOf(current);
  }
  if (parent?.type === "AwaitExpression") return null;
  return parent?.type === "VariableDeclarator" &&
    parent.init === current &&
    parent.id.type === "Identifier"
    ? parent.id
    : null;
}

export function isShadowedAtCall(name: string, call: Node, declarations: Shadow[]) {
  return declarations.some(({ name: declared, scope }) => {
    if (declared !== name) return false;
    if (scope?.type === "Program") return true;
    return isWithin(call, scope);
  });
}

export function collectPatternBindings(
  pattern: Node | null | undefined,
  scope: Node | undefined,
  declarations: Shadow[],
) {
  if (!pattern) return;
  if (pattern.type === "Identifier") {
    declarations.push({ name: pattern.name, scope });
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    collectPatternBindings(pattern.left, scope, declarations);
    return;
  }
  if (pattern.type === "RestElement") {
    collectPatternBindings(pattern.argument, scope, declarations);
    return;
  }
  if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements) collectPatternBindings(element, scope, declarations);
    return;
  }
  if (pattern.type === "ObjectPattern") {
    for (const property of pattern.properties) {
      if (property.type === "Property") collectPatternBindings(property.value, scope, declarations);
      else collectPatternBindings(property.argument, scope, declarations);
    }
  }
}

export function isInsideCallback(node: Node, names: Set<string>) {
  for (let current = parentOf(node); current; current = parentOf(current)) {
    if (!isFunctionNode(current)) continue;
    const parent = parentOf(current);
    if (
      parent?.type === "CallExpression" &&
      parent.arguments.some((argument) => argument === current)
    ) {
      if (names.has(calleeName(parent))) return true;
      if (calleeName(parent) === "watch" && parent.arguments[0] !== current) return true;
    }
  }
  return false;
}

export function isReference(identifier: Node) {
  const parent = parentOf(identifier);
  if (!parent) return false;
  if (parent.type === "MemberExpression" && parent.property === identifier && !parent.computed)
    return false;
  if (
    parent.type === "Property" &&
    parent.key === identifier &&
    !parent.computed &&
    parent.value !== identifier
  )
    return false;
  if (parent.type === "VariableDeclarator" && parent.id === identifier) return false;
  if (parent.type.startsWith("TS")) return false;
  return true;
}

export function ownerFunction(node: Node): Owner | undefined {
  let current = parentOf(node);
  while (current && !isFunctionNode(current) && current.type !== "Program")
    current = parentOf(current);
  return current;
}

export function isWithin(node: Node, ancestor: Node | undefined) {
  for (let current: Node | undefined = node; current; current = parentOf(current))
    if (current === ancestor) return true;
  return false;
}

export function calleeName(call: Call): string {
  return call.callee.type === "Identifier" ? call.callee.name : "";
}

/** The key of a non-computed property: `a` in `{ a: 1 }`, `"a"` and `1` for literal keys. */
export function propertyName(property: Node): KeyValue | undefined {
  if (property.type !== "Property" || property.computed) return undefined;
  if (property.key.type === "Identifier") return property.key.name;
  return property.key.type === "Literal" ? property.key.value : undefined;
}

export function unwrap(node: Node): Node;
export function unwrap(node: Node | null | undefined): Node | null | undefined;
export function unwrap(node: Node | null | undefined): Node | null | undefined {
  let current: Node | Expression | null | undefined = node;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "ParenthesizedExpression")
  )
    current = current.expression;
  return current;
}

export function isUndefined(node: Node) {
  return node.type === "Identifier" && node.name === "undefined";
}
