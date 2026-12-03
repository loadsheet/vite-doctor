import { looksLikeSecretName, type AnyNode } from "../../shared.js";
import {
  type SecretRange,
  type SecretAlias,
  type SecretWalk,
  secretSerialize,
  secretStartWalk,
} from "./state.js";
import {
  secretInvokeFunction,
  secretApplyReplacer,
  secretSerializedObject,
  secretCall,
  secretMember,
  secretProperty,
  secretNamesSecret,
  secretLogical,
  secretConditional,
  secretSequence,
  secretPushChildren,
} from "./visit.js";

// Returns true when the node names a secret.
function secretVisitNode(alias: SecretAlias, walk: SecretWalk, node: AnyNode): boolean {
  if (node.type.startsWith("TS")) {
    if (node.expression) {
      secretSerialize(walk, node, node.expression);
      if (walk.invokedNodes.has(node)) walk.invokedNodes.add(node.expression);
      walk.callArguments.set(node.expression, walk.callArguments.get(node) ?? []);
      walk.followingCalls.set(node.expression, walk.followingCalls.get(node) ?? []);
      if (walk.awaitedNodes.has(node)) walk.awaitedNodes.add(node.expression);
      walk.nodes.push(node.expression);
    }
    return false;
  }
  if (
    (node.type === "UnaryExpression" &&
      ["typeof", "void", "!", "delete"].includes(node.operator as string)) ||
    (node.type === "BinaryExpression" &&
      ["==", "!=", "===", "!==", "<", ">", "<=", ">=", "in", "instanceof"].includes(
        node.operator as string,
      ))
  )
    return false;
  if (secretApplyReplacer(alias, walk, node)) return false;
  if (
    ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node.type)
  ) {
    if (
      walk.invokedNodes.has(node) &&
      !node.generator &&
      (!node.async || walk.awaitedNodes.has(node))
    )
      secretInvokeFunction(alias, walk, node);
    return false;
  }
  if (node.type === "ObjectExpression" && walk.serializedNodes.has(node)) {
    secretSerializedObject(alias, walk, node);
    return false;
  }
  if (node.type === "Property" && node.kind === "get" && walk.serializedNodes.has(node))
    walk.invokedNodes.add(node.value);
  if (node.type === "AwaitExpression") walk.awaitedNodes.add(node.argument);
  if (node.type === "CallExpression" && secretCall(alias, walk, node)) return false;
  if (node.type === "MemberExpression" && secretMember(alias, walk, node)) return false;
  if (node.type === "Property") {
    secretProperty(walk, node);
    return false;
  }
  if (secretNamesSecret(node)) return true;
  if (node.type === "LogicalExpression") {
    secretLogical(alias, walk, node);
    return false;
  }
  if (node.type === "ConditionalExpression") {
    secretConditional(alias, walk, node);
    return false;
  }
  if (node.type === "SequenceExpression") {
    secretSequence(walk, node);
    return false;
  }
  if (node.type === "Identifier") {
    walk.identifiers.add(node.range[0]);
    if (walk.invokedNodes.has(node)) walk.invokedReferences.add(node.range[0]);
    if (walk.awaitedNodes.has(node)) walk.awaitedReferences.add(node.range[0]);
  }
  secretPushChildren(walk, node);
  return false;
}

function secretFollowReferences(alias: SecretAlias, walk: SecretWalk) {
  const { current } = walk;
  for (const scope of walk.parsed.scopeManager.scopes) {
    for (const reference of scope.references) {
      if (!reference.isValueReference || !walk.identifiers.has(reference.identifier.range[0]))
        continue;
      const offset = current.start + reference.identifier.range[0] - 1;
      const ranges = current.bindings.get(offset) ?? alias.initializers.get(offset);
      for (const range of ranges ?? []) {
        const serialized = walk.serializedNodes.has(reference.identifier);
        const invoked = walk.invokedReferences.has(reference.identifier.range[0]);
        const awaited = walk.awaitedReferences.has(reference.identifier.range[0]);
        const identity = `${JSON.stringify([current.replacer, current.replacerApplied, walk.serializationKeys.get(reference.identifier), walk.propertyLists.get(reference.identifier)])}:${range[0]}:${invoked}:${awaited}:${serialized}:${JSON.stringify(walk.callArguments.get(reference.identifier))}:${JSON.stringify([...current.bindings])}:${JSON.stringify(walk.followingCalls.get(reference.identifier))}`;
        if (alias.seen.has(identity)) continue;
        alias.seen.add(identity);
        const initializer = alias.source.slice(...range);
        alias.pending.push({
          value: initializer,
          start: range[0],
          invoked,
          serialized,
          serializationKey: walk.serializationKeys.get(reference.identifier),
          propertyList: walk.propertyLists.get(reference.identifier),
          replacer: walk.replacers.get(reference.identifier),
          replacerApplied: walk.replaced.has(reference.identifier),
          awaited,
          args: walk.callArguments.get(reference.identifier) ?? [],
          following: walk.followingCalls.get(reference.identifier),
          bindings: new Map(current.bindings),
        });
      }
    }
  }
}

export function resolvesSecretAlias(
  value: string,
  start: number,
  source: string,
  initializers: Map<number, [number, number][]>,
  memberReturns: Map<number, { range: [number, number]; getter: boolean; prefix: string }>,
  localCalls: Set<number>,
  shadowedPromises: Set<number>,
  serializationHooks: Map<number, { range: [number, number]; prefix: string; getter?: boolean }>,
  bindingKeys: Map<number, string>,
): boolean {
  const alias: SecretAlias = {
    source: source + "undefined",
    initializers,
    memberReturns,
    localCalls,
    shadowedPromises,
    serializationHooks,
    bindingKeys,
    pending: [{ value, start, invoked: false, awaited: false, args: [], bindings: new Map() }],
    seen: new Set<string>(),
    restReferences: new Set<number>(),
    undefinedRange: [source.length, source.length + 9],
    literals: new Map<string, SecretRange>(),
    copiedRanges: false,
  };
  while (alias.pending.length) {
    const current = alias.pending.pop()!;
    const walk = secretStartWalk(current);
    if (!walk) {
      if (looksLikeSecretName(current.value)) return true;
      continue;
    }
    while (walk.nodes.length) {
      if (secretVisitNode(alias, walk, walk.nodes.pop() as AnyNode)) return true;
    }
    secretFollowReferences(alias, walk);
  }
  return false;
}
