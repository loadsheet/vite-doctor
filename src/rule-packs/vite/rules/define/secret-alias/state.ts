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

// State shared by every trace of one resolvesSecretAlias call. `copyRange` replaces the maps and
// sets with copies and `source` only grows, so readers must go through this object.
export type SecretAlias = {
  source: string;
  initializers: Map<number, [number, number][]>;
  memberReturns: Map<number, { range: [number, number]; getter: boolean; prefix: string }>;
  localCalls: Set<number>;
  shadowedPromises: Set<number>;
  serializationHooks: Map<number, { range: [number, number]; prefix: string; getter?: boolean }>;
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
  serializedNodes: Set<unknown>;
  serializationKeys: Map<unknown, string>;
  propertyLists: Map<unknown, string[]>;
  replacers: Map<unknown, SecretRange>;
  replaced: Set<unknown>;
  identifiers: Set<number>;
  invokedNodes: Set<unknown>;
  awaitedNodes: Set<unknown>;
  awaitedReferences: Set<number>;
  invokedReferences: Set<number>;
  callArguments: Map<unknown, [number, number][]>;
  followingCalls: Map<unknown, SecretRange[][]>;
  nodes: unknown[];
};

export function secretLiteralRange(alias: SecretAlias, value: string): SecretRange {
  if (alias.literals.has(value)) return alias.literals.get(value)!;
  const start = alias.source.length;
  alias.source += JSON.stringify(value);
  const range: SecretRange = [start, alias.source.length];
  alias.literals.set(value, range);
  return range;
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
  for (const map of [
    alias.initializers,
    alias.memberReturns,
    alias.serializationHooks,
    alias.bindingKeys,
    bindings,
  ]) {
    for (const [position, value] of map) {
      if (position >= range[0] && position < range[1])
        (map as Map<number, unknown>).set(position + shift, value);
    }
  }
  for (const set of [alias.localCalls, alias.shadowedPromises, alias.restReferences]) {
    for (const position of set) {
      if (position >= range[0] && position < range[1]) set.add(position + shift);
    }
  }
}

export function secretSerialize(
  walk: SecretWalk,
  from: unknown,
  to: unknown,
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
    return;
  }
  const walk: SecretWalk = {
    current,
    parsed,
    serializedNodes: new Set<unknown>(),
    serializationKeys: new Map<unknown, string>(),
    propertyLists: new Map<unknown, string[]>(),
    replacers: new Map<unknown, SecretRange>(),
    replaced: new Set<unknown>(),
    identifiers: new Set<number>(),
    invokedNodes: new Set<unknown>(),
    awaitedNodes: new Set<unknown>(),
    awaitedReferences: new Set<number>(),
    invokedReferences: new Set<number>(),
    callArguments: new Map<unknown, [number, number][]>(),
    followingCalls: new Map<unknown, SecretRange[][]>(),
    nodes: [parsed.ast],
  };
  if (current.invoked || current.awaited || current.serialized) {
    const statement = parsed.ast.body[0];
    if (statement?.type === "ExpressionStatement") {
      if (current.serialized) walk.serializedNodes.add(statement.expression);
      if (current.replacer) walk.replacers.set(statement.expression, current.replacer);
      if (current.replacerApplied) walk.replaced.add(statement.expression);
      walk.serializationKeys.set(statement.expression, current.serializationKey ?? "");
      if (current.propertyList) walk.propertyLists.set(statement.expression, current.propertyList);
      if (current.invoked) walk.invokedNodes.add(statement.expression);
      walk.callArguments.set(statement.expression, current.args);
      walk.followingCalls.set(statement.expression, current.following ?? []);
      if (current.awaited) walk.awaitedNodes.add(statement.expression);
    }
  }
  return walk;
}
