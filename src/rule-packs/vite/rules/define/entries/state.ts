import type {
  ArrayExpression,
  BinaryExpression,
  ConditionalExpression,
  Expression,
  ObjectExpression,
  ObjectProperty,
  ObjectPropertyKind,
  SpreadElement,
  UnaryExpression,
} from "oxc-parser";
import type { Node } from "../../../../../core/ast.js";
import type { RuleContext, SourceRange } from "../../../../../core/index.js";
import { childNodes } from "../../../../../core/ast.js";

export type MaybeNode = Node | null | undefined;

export type DefineEntry = {
  key: string;
  rawValue: string;
  valueStart: number;
  range: SourceRange;
  valueNode: Node;
  traceValues?: Array<{ rawValue: string; valueStart: number }>;
};

export type EntriesState = {
  ctx: RuleContext;
  text: string;
  entries: DefineEntry[];
  initializers: Map<number, [number, number][]>;
  bindingKeys: Map<number, string>;
  configHelpers: Set<number>;
  mergeHelpers: Set<number>;
  shadowedPromises: Set<number>;
  localCalls: Set<number>;
  /** Source nodes by `start:end`, plus the synthetic nodes `entriesRegisterNode` adds. */
  nodesByRange: Map<string, Node>;
  /** The synthetic nodes built by merging; they have no source text. */
  mergedNodes: Set<Node>;
  seen: Set<Node>;
};

export type ConfigAlternative = { entries: DefineEntry[]; predicates: Map<string, boolean> };

export type EntriesRebinding = Map<number, [number, number][] | undefined>;

export function entriesEmpty(): ConfigAlternative[] {
  return [{ entries: [], predicates: new Map<string, boolean>() }];
}

/**
 * The position of a node this analysis builds. It matches no source range, no `initializers` key
 * and no `nodesByRange` key, and `text.slice(NaN, NaN)` is empty.
 */
const NO_POSITION = { start: Number.NaN, end: Number.NaN };

// A resolved value is the node an initializer range points at: an expression, or a function
// declaration used as a value. The AST types have no name for that union, so the constructors below
// take `Node` and assert the oxc shape once.

export function voidNode(): UnaryExpression {
  return {
    type: "UnaryExpression",
    operator: "void",
    prefix: true,
    argument: { type: "Literal", value: 0, raw: null, ...NO_POSITION },
    ...NO_POSITION,
  };
}

/** `left == null`. */
export function nullComparison(left: Expression): BinaryExpression {
  return {
    type: "BinaryExpression",
    left,
    operator: "==",
    right: { type: "Literal", value: null, raw: "null", ...NO_POSITION },
    ...NO_POSITION,
  };
}

export function conditionalNode(
  consequent: Node,
  alternate: Node,
  test: Expression | boolean = { type: "Identifier", name: "unknown", ...NO_POSITION },
): ConditionalExpression {
  // Boundary: define values put any node in a branch; oxc types the branches as expressions.
  return {
    type: "ConditionalExpression",
    test:
      typeof test === "boolean"
        ? { type: "Literal", value: test, raw: null, ...NO_POSITION }
        : test,
    consequent,
    alternate,
    ...NO_POSITION,
  } as ConditionalExpression;
}

/** `conditional` with other branches, keeping its position. */
export function withBranches(
  conditional: ConditionalExpression,
  consequent: Node,
  alternate: Node,
): ConditionalExpression {
  return { ...conditional, consequent, alternate } as ConditionalExpression; // as conditionalNode
}

export function arrayNode(elements: MaybeNode[]): ArrayExpression {
  // Boundary: define values put any node in an element; oxc types elements as expressions.
  return { type: "ArrayExpression", elements, ...NO_POSITION } as ArrayExpression;
}

export function objectNode(properties: ObjectPropertyKind[]): ObjectExpression {
  return { type: "ObjectExpression", properties, ...NO_POSITION };
}

export function spreadNode(argument: Expression): SpreadElement {
  return { type: "SpreadElement", argument, ...NO_POSITION };
}

/** `property` with another value, keeping its position. */
export function propertyWithValue(property: ObjectProperty, value: Node): ObjectProperty {
  // Boundary: define values put any node in a value; oxc types property values as expressions.
  return { ...property, kind: "init", value } as ObjectProperty;
}

/** Whether the value is the global `undefined` or `void ...`. */
export function entriesUndefined(state: EntriesState, node: Node) {
  return (
    (node.type === "Identifier" &&
      node.name === "undefined" &&
      state.bindingKeys.get(node.start) === "global:undefined") ||
    (node.type === "UnaryExpression" && node.operator === "void")
  );
}

/** Whether the value is `null`, the global `undefined` or `void ...`. */
export function entriesNullish(state: EntriesState, node: Node) {
  return (node.type === "Literal" && node.value === null) || entriesUndefined(state, node);
}

/** The `nodesByRange` key of the one initializer an identifier or `this` points at. */
export function entriesInitializerKey(state: EntriesState, node: Node): string | undefined {
  const ranges = state.initializers.get(node.start);
  return ranges?.length === 1 ? ranges[0].join(":") : undefined;
}

/** Points every `this` in `node` (not inside a nested non-arrow function) at `receiver`. */
export function entriesBindThis(
  state: EntriesState,
  node: MaybeNode,
  receiver: MaybeNode,
  previous: EntriesRebinding,
  keepFirst: boolean,
) {
  if (!node || node.type === "FunctionDeclaration" || node.type === "FunctionExpression") return;
  if (node.type === "ThisExpression" && receiver) {
    if (!keepFirst || !previous.has(node.start))
      previous.set(node.start, state.initializers.get(node.start));
    state.initializers.set(node.start, [[receiver.start, receiver.end]]);
  }
  for (const child of childNodes(node))
    entriesBindThis(state, child, receiver, previous, keepFirst);
}

export function entriesRestoreBindings(state: EntriesState, previous: EntriesRebinding) {
  for (const [position, ranges] of previous) {
    if (ranges) state.initializers.set(position, ranges);
    else state.initializers.delete(position);
  }
}

/**
 * Gives a synthetic node a position nothing else has, so `initializers` can point at it. Sets
 * `start` and `end` only: nothing in this analysis reads `range`.
 */
export function entriesRegisterNode<T extends Node>(state: EntriesState, node: T): T {
  const start = -state.nodesByRange.size - 1;
  node.start = start;
  node.end = start;
  state.nodesByRange.set(`${start}:${start}`, node);
  return node;
}
