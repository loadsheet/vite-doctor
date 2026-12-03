import type { RuleContext, SourceRange } from "../../../../../core/index.js";
import type { AnyNode } from "../../shared.js";

export type DefineEntry = {
  key: string;
  rawValue: string;
  valueStart: number;
  range: SourceRange;
  valueNode: AnyNode;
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
  nodesByRange: Map<string, AnyNode>;
  mergedNodes: Set<AnyNode>;
  seen: Set<AnyNode>;
};

export type ConfigAlternative = { entries: DefineEntry[]; predicates: Map<string, boolean> };

export type EntriesRebinding = Map<number, [number, number][] | undefined>;

export function entriesEmpty(): ConfigAlternative[] {
  return [{ entries: [], predicates: new Map<string, boolean>() }];
}

export function entriesNullish(state: EntriesState, node: AnyNode) {
  return (
    (node?.type === "Literal" && node.value === null) ||
    (node?.type === "Identifier" &&
      node.name === "undefined" &&
      state.bindingKeys.get(node.start) === "global:undefined") ||
    (node?.type === "UnaryExpression" && node.operator === "void")
  );
}

export function entriesBindThis(
  state: EntriesState,
  node: AnyNode,
  receiver: AnyNode,
  previous: EntriesRebinding,
  keepFirst: boolean,
) {
  if (
    !node ||
    typeof node !== "object" ||
    ["FunctionDeclaration", "FunctionExpression"].includes(node.type)
  )
    return;
  if (node.type === "ThisExpression" && receiver) {
    if (!keepFirst || !previous.has(node.start))
      previous.set(node.start, state.initializers.get(node.start));
    state.initializers.set(node.start, [[receiver.start, receiver.end]]);
  }
  for (const child of Object.values(node)) {
    if (Array.isArray(child))
      child.forEach((item) => entriesBindThis(state, item, receiver, previous, keepFirst));
    else if (child && typeof child === "object")
      entriesBindThis(state, child, receiver, previous, keepFirst);
  }
}

export function entriesRestoreBindings(state: EntriesState, previous: EntriesRebinding) {
  for (const [position, ranges] of previous) {
    if (ranges) state.initializers.set(position, ranges);
    else state.initializers.delete(position);
  }
}

export function entriesRegisterNode(state: EntriesState, node: AnyNode): AnyNode {
  const start = -state.nodesByRange.size - 1;
  node.start = start;
  node.end = start;
  state.nodesByRange.set(`${start}:${start}`, node);
  return node;
}
