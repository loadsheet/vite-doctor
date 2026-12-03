import type { Node } from "oxc-parser";
import { isNode, scopeNode, type FunctionNode } from "../../../../../core/ast.js";
import { looksLikeSecretName } from "../../shared.js";
import {
  type SecretRange,
  type SecretAlias,
  type SecretWalk,
  secretIdentity,
  secretNodeTrace,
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

/** A TypeScript wrapper node, such as `x as T` or `x!`, that evaluates to its `expression`. */
function hasWrappedExpression(node: Node): node is Node & { expression: Node } {
  return node.type.startsWith("TS") && "expression" in node && isNode(node.expression);
}

function isFunctionNode(node: Node): node is FunctionNode {
  return (
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration"
  );
}

// Returns true when the node names a secret.
function secretVisitNode(alias: SecretAlias, walk: SecretWalk, node: Node): boolean {
  if (node.type.startsWith("TS")) {
    if (hasWrappedExpression(node)) {
      const { expression } = node;
      secretSerialize(walk, node, expression);
      if (walk.invokedNodes.has(node)) walk.invokedNodes.add(expression);
      walk.callArguments.set(expression, walk.callArguments.get(node) ?? []);
      walk.followingCalls.set(expression, walk.followingCalls.get(node) ?? []);
      if (walk.awaitedNodes.has(node)) walk.awaitedNodes.add(expression);
      walk.nodes.push(expression);
    }
    return false;
  }
  if (
    (node.type === "UnaryExpression" &&
      ["typeof", "void", "!", "delete"].includes(node.operator)) ||
    (node.type === "BinaryExpression" &&
      ["==", "!=", "===", "!==", "<", ">", "<=", ">=", "in", "instanceof"].includes(node.operator))
  )
    return false;
  if (secretApplyReplacer(alias, walk, node)) return false;
  if (isFunctionNode(node)) {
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
    walk.identifiers.add(node.start);
    if (walk.invokedNodes.has(node)) walk.invokedReferences.add(node.start);
    if (walk.awaitedNodes.has(node)) walk.awaitedReferences.add(node.start);
  }
  secretPushChildren(walk, node);
  return false;
}

function secretFollowReferences(alias: SecretAlias, walk: SecretWalk) {
  const { current } = walk;
  for (const scope of walk.parsed.scopeManager.scopes) {
    for (const reference of scope.references) {
      const position = reference.identifier.range[0];
      if (!reference.isValueReference || !walk.identifiers.has(position)) continue;
      const identifier = scopeNode(reference.identifier);
      const offset = current.start + position - 1;
      const ranges = current.bindings.get(offset) ?? alias.initializers.get(offset);
      for (const range of ranges ?? []) {
        const trace = {
          ...secretNodeTrace(walk, identifier),
          invoked: walk.invokedReferences.has(position),
          awaited: walk.awaitedReferences.has(position),
        };
        const identity = secretIdentity(
          walk,
          identifier,
          `${range[0]}:${trace.invoked}`,
          trace.awaited,
          trace.serialized,
        );
        if (alias.seen.has(identity)) continue;
        alias.seen.add(identity);
        alias.pending.push({
          ...trace,
          value: alias.source.slice(...range),
          start: range[0],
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
  initializers: SecretAlias["initializers"],
  memberReturns: SecretAlias["memberReturns"],
  localCalls: Set<number>,
  shadowedPromises: Set<number>,
  serializationHooks: SecretAlias["serializationHooks"],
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
  for (let current = alias.pending.pop(); current; current = alias.pending.pop()) {
    const walk = secretStartWalk(current);
    if (!walk) {
      if (looksLikeSecretName(current.value)) return true;
      continue;
    }
    for (let node = walk.nodes.pop(); node; node = walk.nodes.pop()) {
      if (secretVisitNode(alias, walk, node)) return true;
    }
    secretFollowReferences(alias, walk);
  }
  return false;
}
