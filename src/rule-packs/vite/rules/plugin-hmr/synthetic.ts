// Nodes the interpreter builds for values it computes, such as an array's new `length`. They have
// no source text, so their span is empty.
import type {
  ArrayExpression,
  BlockStatement,
  Expression,
  IdentifierName,
  ObjectProperty,
  Statement,
} from "oxc-parser";
import { isNodeOf, type NodeOf } from "../../../../core/ast.js";
import type { EventKey, Opaque, Value } from "./state.js";

const span = { start: 0, end: 0 };

export function literal(value: string | number | boolean | null): NodeOf<"Literal"> {
  // One object literal cannot be checked against every member of the Literal union at once.
  switch (typeof value) {
    case "string":
      return { type: "Literal", value, raw: null, ...span };
    case "number":
      return { type: "Literal", value, raw: null, ...span };
    case "boolean":
      return { type: "Literal", value, raw: null, ...span };
    default:
      return { type: "Literal", value, raw: null, ...span };
  }
}

export function identifier(name: string): IdentifierName {
  return { type: "Identifier", name, ...span };
}

/** The `undefined` a skipped optional chain evaluates to. */
export function undefinedLiteral(): NodeOf<"Literal"> {
  // oxc has no `undefined` literal. Readers test `value == null` and read `typeof value`, so the
  // value must be a real `undefined`, which `null` would change.
  return { type: "Literal", value: undefined as never, raw: null, ...span };
}

export function arrayExpression(elements: readonly Value[]): ArrayExpression {
  // Interpreter values fill the slots; readers go through `arrayElements` and `identity`.
  return { type: "ArrayExpression", elements: elements.map(asExpression), ...span };
}

/** Adds a value the interpreter computed to an array it built. */
export function pushElement(array: ArrayExpression, element: Value): void {
  array.elements.push(asExpression(element));
}

export function objectExpression(properties: ObjectProperty[]): NodeOf<"ObjectExpression"> {
  return { type: "ObjectExpression", properties, ...span };
}

export function initProperty(key: string, value: Value): ObjectProperty {
  return {
    type: "Property",
    kind: "init",
    key: literal(key),
    value: asExpression(value),
    method: false,
    shorthand: false,
    computed: false,
    ...span,
  };
}

export function blockStatement(body: Statement[]): BlockStatement {
  return { type: "BlockStatement", body, ...span };
}

/** `() => { ... }`, which the interpreter runs later as a microtask or a promise reaction. */
export function arrowFunction(body: BlockStatement): NodeOf<"ArrowFunctionExpression"> {
  return {
    type: "ArrowFunctionExpression",
    expression: false,
    async: false,
    params: [],
    body,
    id: null,
    generator: false,
    ...span,
  };
}

/** `import.meta.hot.data`, the value the interpreter hands each dispose callback. */
export function importMetaHotData(): NodeOf<"MemberExpression"> {
  const meta: NodeOf<"MetaProperty"> = {
    type: "MetaProperty",
    meta: identifier("import"),
    property: identifier("meta"),
    ...span,
  };
  const hot = staticMember(meta, "hot");
  return staticMember(hot, "data");
}

/** A fresh value that equals no other and that no reader inspects: a promise, a resolver, an unknown result. */
export function opaque(): Opaque {
  return {};
}

/** The element an array holds when its length or order is unknown: `[...?]`. */
export function unknownElements(): NodeOf<"SpreadElement"> {
  return { type: "SpreadElement", argument: asExpression(opaque()), ...span };
}

/** `callee(...args)` with Values on both sides, which the interpreter evaluates as a call. */
export function callExpression(callee: Value, args: readonly Value[]): NodeOf<"CallExpression"> {
  return {
    type: "CallExpression",
    callee: asExpression(callee),
    arguments: args.map(asExpression),
    optional: false,
    ...span,
  };
}

/** `object[property]` with Values on both sides. */
export function computedMember(object: Value, property: Value): NodeOf<"MemberExpression"> {
  return {
    type: "MemberExpression",
    object: asExpression(object),
    property: asExpression(property),
    computed: true,
    optional: false,
    ...span,
  };
}

/** `return argument`. */
export function returnStatement(argument: Value): NodeOf<"ReturnStatement"> {
  return { type: "ReturnStatement", argument: asExpression(argument), ...span };
}

/** `throw argument`. */
export function throwValue(argument: Value): NodeOf<"ThrowStatement"> {
  return { type: "ThrowStatement", argument: asExpression(argument), ...span };
}

/** `if (test) consequent else alternate`. */
export function ifStatement(
  test: Value,
  consequent: Statement,
  alternate: Statement,
): NodeOf<"IfStatement"> {
  return { type: "IfStatement", test: asExpression(test), consequent, alternate, ...span };
}

/** Interpreter Values fill expression slots; readers go through `identity`, which accepts them. */
function asExpression(value: Value): Expression {
  return value as Expression;
}

/** `left = right` with Values on both sides. */
export function assignmentExpression(left: Value, right: Value): NodeOf<"AssignmentExpression"> {
  return {
    type: "AssignmentExpression",
    operator: "=",
    // The interpreter assigns to a member it built; readers go through `identity`.
    left: left as NodeOf<"AssignmentExpression">["left"],
    right: asExpression(right),
    ...span,
  };
}

/** A copy of a member expression that reads from `object`, the value the interpreter resolved. */
export function withObject(
  member: NodeOf<"MemberExpression">,
  object: Value,
): NodeOf<"MemberExpression"> {
  return { ...member, object: asExpression(object) };
}

/** A copy of a call with other arguments, such as the ones after expanding spreads. */
export function withArguments(
  call: NodeOf<"CallExpression">,
  args: readonly Value[],
): NodeOf<"CallExpression"> {
  return { ...call, arguments: args.map(asExpression) };
}

/** `object.name` where `object` is a Value. */
export function staticMember(object: Value, name: string): NodeOf<"MemberExpression"> {
  return {
    type: "MemberExpression",
    object: asExpression(object),
    property: identifier(name),
    computed: false,
    optional: false,
    ...span,
  };
}

/** `{ type: <event> }`, the event object a listener receives when it fires. */
export function eventObject(event: EventKey): NodeOf<"ObjectExpression"> {
  // The event name is whatever the interpreter held for the first argument: a node, a RegExp, or
  // nothing. Constant folding reads `.value` as given, so the Literal keeps it unchanged.
  const value = { type: "Literal", value: event, raw: null, ...span } as NodeOf<"Literal">;
  const type: ObjectProperty = {
    type: "Property",
    kind: "init",
    key: identifier("type"),
    value,
    method: false,
    shorthand: false,
    computed: false,
    ...span,
  };
  return objectExpression([type]);
}

/** Whether `value` is a Literal holding `undefined`, as `undefinedLiteral()` builds. */
export function isUndefinedLiteral(value: Value): boolean {
  if (!isNodeOf(value, "Literal")) return false;
  // The oxc Literal types never hold `undefined`; widening the read keeps the check from being dead.
  const held: unknown = value.value;
  return held === undefined;
}
