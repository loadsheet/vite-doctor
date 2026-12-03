import type { Expression, Node, Program } from "oxc-parser";
import { isNode } from "../../../../../core/ast.js";
import { parseScriptScope, type ScriptScope } from "../../../../../core/internal/script-scope.js";

export type SecretRange = [number, number];

export type SecretTrace = {
  value: string;
  start: number;
  invoked: boolean;
  serialized?: boolean;
  serializationKey?: string;
  propertyList?: string[];
  replacer?: SecretRange;
  replacerApplied?: boolean;
  awaited: boolean;
  args: SecretRange[];
  following?: SecretRange[][];
  receiver?: SecretRange;
  bindings: Map<number, SecretRange[]>;
};

type SecretMember = { range: SecretRange; getter: boolean; prefix: string };
type SecretHook = { range: SecretRange; prefix: string; getter?: boolean };

// State shared by every trace of one resolvesSecretAlias call. `copyRange` replaces the maps and
// sets with copies and `source` only grows, so readers must go through this object.
export type SecretAlias = {
  source: string;
  initializers: Map<number, SecretRange[]>;
  memberReturns: Map<number, SecretMember>;
  localCalls: Set<number>;
  shadowedPromises: Set<number>;
  serializationHooks: Map<number, SecretHook>;
  bindingKeys: Map<number, string>;
  pending: SecretTrace[];
  seen: Set<string>;
  restReferences: Set<number>;
  undefinedRange: SecretRange;
  literals: Map<string, SecretRange>;
  copiedRanges: boolean;
};

// State of the trace being walked: one per popped trace.
export type SecretWalk = {
  current: SecretTrace;
  parsed: ScriptScope;
  serializedNodes: Set<Node>;
  serializationKeys: Map<Node, string>;
  propertyLists: Map<Node, string[]>;
  replacers: Map<Node, SecretRange>;
  replaced: Set<Node>;
  /** Start offsets of the identifiers the walk reached. */
  identifiers: Set<number>;
  invokedNodes: Set<Node>;
  awaitedNodes: Set<Node>;
  /** Start offsets of the identifiers reached while invoked or awaited. */
  awaitedReferences: Set<number>;
  invokedReferences: Set<number>;
  callArguments: Map<Node, SecretRange[]>;
  followingCalls: Map<Node, SecretRange[][]>;
  nodes: Node[];
};

/**
 * The expression that `(text)` parses to. Throws a SyntaxError when `text` does not parse, which
 * callers decide how to handle.
 */
export function secretParseExpression(text: string): Expression | undefined {
  const program: Program = parseScriptScope(`(${text})`).ast;
  const statement = program.body.at(0);
  return statement?.type === "ExpressionStatement" ? statement.expression : undefined;
}

/** The child nodes of `node` under one visitor key. */
export function secretChildren(node: Node, key: string): Node[] {
  const child: unknown = Reflect.get(node, key);
  return Array.isArray(child) ? child.filter(isNode) : isNode(child) ? [child] : [];
}

/** The trace fields that the walk has recorded for `node`. */
export function secretNodeTrace(
  walk: SecretWalk,
  node: Node,
): Pick<
  SecretTrace,
  | "invoked"
  | "serializationKey"
  | "propertyList"
  | "replacer"
  | "replacerApplied"
  | "awaited"
  | "args"
  | "following"
> & { serialized: boolean } {
  return {
    invoked: walk.invokedNodes.has(node),
    serialized: walk.serializedNodes.has(node),
    serializationKey: walk.serializationKeys.get(node),
    propertyList: walk.propertyLists.get(node),
    replacer: walk.replacers.get(node),
    replacerApplied: walk.replaced.has(node),
    awaited: walk.awaitedNodes.has(node),
    args: walk.callArguments.get(node) ?? [],
    following: walk.followingCalls.get(node),
  };
}

/**
 * The key under which `seen` remembers a trace queued from `node`. `head` names the target;
 * `awaited` and `serialized` are the flags the queued trace gets.
 */
export function secretIdentity(
  walk: SecretWalk,
  node: Node,
  head: string,
  awaited: boolean,
  serialized: boolean,
): string {
  const { current } = walk;
  return `${JSON.stringify([current.replacer, current.replacerApplied, walk.serializationKeys.get(node), walk.propertyLists.get(node)])}:${head}:${awaited}:${serialized}:${JSON.stringify(walk.callArguments.get(node))}:${JSON.stringify([...current.bindings])}:${JSON.stringify(walk.followingCalls.get(node))}`;
}

/** The range of `node` in alias source, for a node parsed from text that starts at `offset + 1`. */
export function secretSpan(node: Node, offset: number): SecretRange {
  return [offset + node.start, offset + node.end];
}

/** Whether the source at `position` is the appended `undefined` or the global `undefined`. */
export function secretIsUndefinedAt(alias: SecretAlias, position: number): boolean {
  return (
    position === alias.undefinedRange[0] || alias.bindingKeys.get(position) === "global:undefined"
  );
}

export function secretLiteralRange(alias: SecretAlias, value: string): SecretRange {
  const known = alias.literals.get(value);
  if (known) return known;
  const start = alias.source.length;
  alias.source += JSON.stringify(value);
  const range: SecretRange = [start, alias.source.length];
  alias.literals.set(value, range);
  return range;
}

// Copies the entries inside `range` to their shifted positions. The map grows while it is read,
// but the new positions lie past `range`, so the loop skips them.
function secretShiftEntries<T>(map: Map<number, T>, range: SecretRange, shift: number) {
  for (const [position, value] of map) {
    if (position >= range[0] && position < range[1]) map.set(position + shift, value);
  }
}

export function secretCopyRange(
  alias: SecretAlias,
  range: SecretRange,
  bindings: SecretTrace["bindings"],
): void {
  if (!alias.copiedRanges) {
    alias.initializers = new Map(alias.initializers);
    alias.memberReturns = new Map(alias.memberReturns);
    alias.serializationHooks = new Map(alias.serializationHooks);
    alias.bindingKeys = new Map(alias.bindingKeys);
    alias.localCalls = new Set(alias.localCalls);
    alias.shadowedPromises = new Set(alias.shadowedPromises);
    alias.copiedRanges = true;
  }
  const start = alias.source.length;
  const text = alias.source.slice(...range);
  const shift = start - range[0];
  alias.source += text;
  secretShiftEntries(alias.initializers, range, shift);
  secretShiftEntries(alias.memberReturns, range, shift);
  secretShiftEntries(alias.serializationHooks, range, shift);
  secretShiftEntries(alias.bindingKeys, range, shift);
  secretShiftEntries(bindings, range, shift);
  for (const set of [alias.localCalls, alias.shadowedPromises, alias.restReferences]) {
    for (const position of set) {
      if (position >= range[0] && position < range[1]) set.add(position + shift);
    }
  }
}

export function secretSerialize(
  walk: SecretWalk,
  from: Node,
  to: Node,
  key = walk.serializationKeys.get(from) ?? "",
) {
  if (!walk.serializedNodes.has(from)) return;
  walk.serializedNodes.add(to);
  const replacer = walk.replacers.get(from);
  if (replacer) walk.replacers.set(to, replacer);
  if (walk.replaced.has(from)) walk.replaced.add(to);
  walk.serializationKeys.set(to, key);
  const list = walk.propertyLists.get(from);
  if (list) walk.propertyLists.set(to, list);
}

export function secretStartWalk(current: SecretTrace): SecretWalk | undefined {
  let parsed: ScriptScope;
  try {
    parsed = parseScriptScope(`(${current.value})`);
  } catch {
    // A trace that does not parse is judged by its text alone.
    return;
  }
  const program: Program = parsed.ast;
  const walk: SecretWalk = {
    current,
    parsed,
    serializedNodes: new Set(),
    serializationKeys: new Map(),
    propertyLists: new Map(),
    replacers: new Map(),
    replaced: new Set(),
    identifiers: new Set(),
    invokedNodes: new Set(),
    awaitedNodes: new Set(),
    awaitedReferences: new Set(),
    invokedReferences: new Set(),
    callArguments: new Map(),
    followingCalls: new Map(),
    nodes: [program],
  };
  if (current.invoked || current.awaited || current.serialized) {
    const statement = program.body.at(0);
    if (statement?.type === "ExpressionStatement") {
      const { expression } = statement;
      if (current.serialized) walk.serializedNodes.add(expression);
      if (current.replacer) walk.replacers.set(expression, current.replacer);
      if (current.replacerApplied) walk.replaced.add(expression);
      walk.serializationKeys.set(expression, current.serializationKey ?? "");
      if (current.propertyList) walk.propertyLists.set(expression, current.propertyList);
      if (current.invoked) walk.invokedNodes.add(expression);
      walk.callArguments.set(expression, current.args);
      walk.followingCalls.set(expression, current.following ?? []);
      if (current.awaited) walk.awaitedNodes.add(expression);
    }
  }
  return walk;
}
