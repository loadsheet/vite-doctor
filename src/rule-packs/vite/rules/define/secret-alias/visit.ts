import type {
  ArrayExpression,
  ArrayExpressionElement,
  CallExpression,
  ConditionalExpression,
  Expression,
  LogicalExpression,
  MemberExpression,
  Node,
  ObjectExpression,
  SequenceExpression,
} from "oxc-parser";
import { scopeNode, type FunctionNode, type NodeOf } from "../../../../../core/ast.js";
import { looksLikeSecretName, propertyName, memberPath } from "../../shared.js";
import { visitReturnValues } from "../control-flow.js";
import {
  secretChildren,
  secretIdentity,
  secretIsUndefinedAt,
  secretLiteralRange,
  secretNodeTrace,
  secretParseExpression,
  secretSerialize,
  secretSpan,
  type SecretAlias,
  type SecretRange,
  type SecretWalk,
} from "./state.js";
import { secretBind, secretBindThis } from "./bind.js";
import {
  secretArrayIndex,
  secretPropertyValue,
  secretReadValue,
  secretSerializedProperties,
} from "./values.js";

export function secretInvokeFunction(alias: SecretAlias, walk: SecretWalk, node: FunctionNode) {
  const { current } = walk;
  // Only `declare` functions lack a body, and those parse as TSDeclareFunction.
  const body = node.body!;
  if (current.receiver && node.type !== "ArrowFunctionExpression") {
    const receiver = current.receiver;
    node.params.forEach((param) => secretBindThis(walk, receiver, param));
    secretBindThis(walk, receiver, body);
  }
  const args = walk.callArguments.get(node) ?? [];
  const params = node.params;
  const bindings = new Map<string, SecretRange[]>();
  params.forEach((param, index) => {
    if (param.type === "RestElement" && param.argument.type === "Identifier")
      bindings.set(param.argument.name, args.slice(index));
    else secretBind(alias, walk, bindings, param, args[index]);
  });
  for (const scope of walk.parsed.scopeManager.scopes) {
    for (const reference of scope.references) {
      const definition = reference.resolved?.defs.at(0);
      if (definition?.type !== "Parameter" || scopeNode(definition.node) !== node) continue;
      const position = current.start + reference.identifier.range[0] - 1;
      if (
        params.some(
          (param) =>
            param.type === "RestElement" &&
            param.argument.type === "Identifier" &&
            param.argument.name === reference.identifier.name,
        )
      )
        alias.restReferences.add(position);
      current.bindings.set(position, bindings.get(reference.identifier.name) ?? []);
    }
  }
  const visit = (value: Expression) => {
    if (walk.awaitedNodes.has(node)) walk.awaitedNodes.add(value);
    const following = walk.followingCalls.get(node) ?? [];
    if (following.length) {
      walk.invokedNodes.add(value);
      walk.callArguments.set(value, following[0]);
      walk.followingCalls.set(value, following.slice(1));
    }
    secretSerialize(walk, node, value);
    walk.nodes.push(value);
  };
  if (body.type === "BlockStatement") visitReturnValues(body, visit);
  else visit(body);
}

// Nodes that a replacer is not applied to: their children carry the serialized value instead.
const REPLACER_SKIPPED_TYPES = new Set<string>([
  "Identifier",
  "CallExpression",
  "AwaitExpression",
  "ConditionalExpression",
  "LogicalExpression",
  "SequenceExpression",
]);

/** Queues the replacer of a serialized node as a call; returns whether it did. */
export function secretApplyReplacer(alias: SecretAlias, walk: SecretWalk, node: Node): boolean {
  const { current } = walk;
  const replacerRange = walk.replacers.get(node);
  if (
    !replacerRange ||
    !walk.serializedNodes.has(node) ||
    walk.replaced.has(node) ||
    walk.invokedNodes.has(node) ||
    REPLACER_SKIPPED_TYPES.has(node.type) ||
    (node.type === "ObjectExpression" &&
      alias.serializationHooks.has(current.start + node.start - 1))
  )
    return false;
  alias.pending.push({
    ...current,
    value: alias.source.slice(...replacerRange),
    start: replacerRange[0],
    invoked: true,
    serialized: true,
    replacer: replacerRange,
    replacerApplied: true,
    serializationKey: walk.serializationKeys.get(node),
    propertyList: walk.propertyLists.get(node),
    args: [
      secretLiteralRange(alias, walk.serializationKeys.get(node) ?? ""),
      secretSpan(node, current.start - 1),
    ],
    bindings: new Map(current.bindings),
  });
  return true;
}

export function secretSerializedObject(
  alias: SecretAlias,
  walk: SecretWalk,
  node: ObjectExpression,
) {
  const { current } = walk;
  const hook = alias.serializationHooks.get(current.start + node.start - 1);
  if (hook) {
    const identity = `serialization:${JSON.stringify([walk.serializationKeys.get(node), walk.propertyLists.get(node)])}:${hook.range[0]}:${JSON.stringify([...current.bindings])}`;
    if (!alias.seen.has(identity)) {
      alias.seen.add(identity);
      alias.pending.push({
        value: hook.prefix + alias.source.slice(...hook.range),
        start: hook.range[0] - hook.prefix.length,
        invoked: true,
        serialized: true,
        awaited: false,
        args: hook.getter
          ? []
          : [secretLiteralRange(alias, walk.serializationKeys.get(node) ?? "")],
        following: hook.getter
          ? [[secretLiteralRange(alias, walk.serializationKeys.get(node) ?? "")]]
          : undefined,
        receiver: secretSpan(node, current.start - 1),
        serializationKey: walk.serializationKeys.get(node),
        propertyList: walk.propertyLists.get(node),
        replacer: walk.replacers.get(node),
        replacerApplied: walk.replaced.has(node),
        bindings: new Map(current.bindings),
      });
    }
    return;
  }
  const list = walk.propertyLists.get(node);
  for (const property of secretSerializedProperties(
    alias,
    node,
    current.start - 1,
    current.bindings,
  )) {
    if (list && property.key !== null && !list.includes(property.key)) continue;
    const member = property.node;
    if (member.type === "Property" && member.computed && property.key === null) {
      const keyRange = secretSpan(member.key, property.offset);
      alias.pending.push({
        ...current,
        value: alias.source.slice(...keyRange),
        start: keyRange[0],
        serialized: false,
        invoked: false,
        replacer: undefined,
        args: [],
      });
    }
    const range = secretSpan(secretPropertyValue(member), property.offset);
    const getter = member.type === "Property" && member.kind === "get";
    const prefix = getter || (member.type === "Property" && member.method) ? "function" : "";
    alias.pending.push({
      ...current,
      value: prefix + alias.source.slice(...range),
      start: range[0] - prefix.length,
      serialized: true,
      serializationKey: property.key ?? "",
      propertyList: list,
      invoked: getter,
      receiver: getter ? secretSpan(node, current.start - 1) : undefined,
      args: [],
      replacer: walk.replacers.get(node),
      replacerApplied: false,
    });
  }
}

function secretCollectKeys(
  alias: SecretAlias,
  walk: SecretWalk,
  keys: string[],
  visitedArrays: Set<number>,
  array: ArrayExpression,
  offset: number,
): boolean {
  if (visitedArrays.has(offset + array.start)) return false;
  visitedArrays.add(offset + array.start);
  for (const element of array.elements) {
    if (!element) continue;
    const value = element.type === "SpreadElement" ? element.argument : element;
    const resolved = secretReadValue(alias, secretSpan(value, offset), walk.current.bindings);
    if (element.type === "SpreadElement") {
      if (
        resolved?.node.type !== "ArrayExpression" ||
        !secretCollectKeys(alias, walk, keys, visitedArrays, resolved.node, resolved.offset)
      )
        return false;
    } else if (resolved?.node.type === "Literal") {
      if (["string", "number"].includes(typeof resolved.node.value))
        keys.push(String(resolved.node.value));
    } else return false;
  }
  return true;
}

const REPLACER_TYPES = new Set<string>([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
  "Identifier",
  "MemberExpression",
  "CallExpression",
]);

function secretStringify(
  alias: SecretAlias,
  walk: SecretWalk,
  node: CallExpression,
  argument: Node,
) {
  const { current } = walk;
  walk.serializedNodes.add(argument);
  walk.serializationKeys.set(argument, "");
  let replacer: Node | undefined = node.arguments.at(1);
  let offset = current.start - 1;
  const visited = new Set<number>();
  while (replacer?.type === "Identifier") {
    const position = offset + replacer.start;
    if (visited.has(position)) break;
    visited.add(position);
    const ranges = current.bindings.get(position) ?? alias.initializers.get(position);
    if (ranges?.length !== 1) break;
    offset = ranges[0][0] - 1;
    try {
      replacer = secretParseExpression(alias.source.slice(...ranges[0]));
    } catch {
      // Text that does not parse ends the search at the identifier.
      break;
    }
  }
  if (replacer?.type === "ArrayExpression") {
    const keys: string[] = [];
    if (secretCollectKeys(alias, walk, keys, new Set<number>(), replacer, offset))
      walk.propertyLists.set(argument, keys);
  } else if (replacer && REPLACER_TYPES.has(replacer.type)) {
    walk.replacers.set(argument, secretSpan(replacer, offset));
  }
  walk.nodes.push(argument);
}

function secretExpandArguments(
  alias: SecretAlias,
  walk: SecretWalk,
  args: readonly ArrayExpressionElement[],
  offset: number,
  seen = new Set<number>(),
): SecretRange[] {
  return args.flatMap((argument): SecretRange[] => {
    if (!argument) return [alias.undefinedRange];
    const range = secretSpan(argument, offset);
    if (argument.type !== "SpreadElement") return [range];
    const value = secretReadValue(
      alias,
      secretSpan(argument.argument, offset),
      walk.current.bindings,
    );
    if (value?.node.type !== "ArrayExpression" || seen.has(value.offset)) return [range];
    return secretExpandArguments(
      alias,
      walk,
      value.node.elements,
      value.offset,
      new Set([...seen, value.offset]),
    );
  });
}

// Returns true when the call is fully handled and the caller moves on to the next node.
export function secretCall(alias: SecretAlias, walk: SecretWalk, node: CallExpression): boolean {
  const { current } = walk;
  const { callee } = node;
  if (callee.type === "MemberExpression") {
    const argument = node.arguments.at(0);
    const object = current.start + callee.object.start - 1;
    const path = memberPath(callee);
    if (path === "JSON.stringify" && argument && alias.bindingKeys.get(object) === "global:JSON") {
      secretStringify(alias, walk, node, argument);
      return true;
    }
    if (!alias.shadowedPromises.has(object)) {
      if (path === "Promise.resolve") {
        if (walk.awaitedNodes.has(node) && argument) {
          walk.awaitedNodes.add(argument);
          walk.nodes.push(argument);
        }
        return true;
      }
      if (path === "Promise.reject") return true;
    }
  }
  walk.callArguments.set(
    callee,
    secretExpandArguments(alias, walk, node.arguments, current.start - 1),
  );
  walk.followingCalls.set(
    callee,
    walk.invokedNodes.has(node)
      ? [walk.callArguments.get(node) ?? [], ...(walk.followingCalls.get(node) ?? [])]
      : [],
  );
  secretSerialize(walk, node, callee);
  walk.invokedNodes.add(callee);
  if (walk.awaitedNodes.has(node)) walk.awaitedNodes.add(callee);
  if (alias.localCalls.has(current.start + node.start - 1)) {
    walk.nodes.push(callee);
    return true;
  }
  return false;
}

// Returns true when the member access is fully handled and the caller moves on to the next node.
export function secretMember(
  alias: SecretAlias,
  walk: SecretWalk,
  node: MemberExpression,
): boolean {
  const { current } = walk;
  const position = current.start + node.object.start - 1;
  if (
    node.object.type === "Identifier" &&
    alias.restReferences.has(position) &&
    node.computed &&
    node.property.type === "Literal"
  ) {
    const index = secretArrayIndex(String(node.property.value));
    const range = index === undefined ? undefined : current.bindings.get(position)?.[index];
    if (range)
      alias.pending.push({
        ...current,
        value: alias.source.slice(...range),
        start: range[0],
        invoked: walk.invokedNodes.has(node),
        args: walk.callArguments.get(node) ?? [],
      });
    return true;
  }
  const member = alias.memberReturns.get(current.start + node.start - 1);
  if (member && (walk.invokedNodes.has(node) || member.getter)) {
    const trace = secretNodeTrace(walk, node);
    const identity = secretIdentity(
      walk,
      node,
      `${member.range[0]}:${position}:member`,
      trace.awaited,
      trace.serialized,
    );
    if (!alias.seen.has(identity)) {
      alias.seen.add(identity);
      alias.pending.push({
        ...trace,
        receiver: secretSpan(node.object, current.start - 1),
        value: member.prefix + alias.source.slice(...member.range),
        start: member.range[0] - member.prefix.length,
        invoked: true,
        bindings: new Map(current.bindings),
      });
    }
    return true;
  }
  const range = secretSpan(node, current.start - 1);
  const selected = secretReadValue(alias, range, current.bindings);
  if (selected && selected.offset + selected.node.start !== range[0]) {
    const start = selected.offset + selected.node.start;
    alias.pending.push({
      ...current,
      ...secretNodeTrace(walk, node),
      value: alias.source.slice(start, selected.offset + selected.node.end),
      start,
    });
    return true;
  }
  return node.computed
    ? node.property.type === "Literal" && node.property.value === "length"
    : node.property.name === "length";
}

export function secretProperty(walk: SecretWalk, node: NodeOf<"Property">) {
  const list = walk.propertyLists.get(node);
  const key =
    node.key.type === "TemplateLiteral" && node.key.expressions.length === 0
      ? node.key.quasis[0].value.cooked
      : propertyName(node.key);
  if (list && key !== null && !list.includes(key)) return;
  walk.serializationKeys.set(node.value, key ?? "");
  if (list) walk.propertyLists.set(node.value, list);
  if (node.computed) walk.nodes.push(node.key);
  secretSerialize(walk, node, node.value, key ?? "");
  walk.nodes.push(node.value);
}

export function secretNamesSecret(node: Node): boolean {
  return (
    (node.type === "Identifier" && looksLikeSecretName(node.name)) ||
    (node.type === "TemplateLiteral" &&
      node.expressions.length === 0 &&
      looksLikeSecretName(node.quasis.at(0)?.value.cooked ?? "")) ||
    (node.type === "Literal" && typeof node.value === "string" && looksLikeSecretName(node.value))
  );
}

const TRUTHY_OBJECT_TYPES = new Set<string>([
  "ObjectExpression",
  "ArrayExpression",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassExpression",
]);

/** The value of the left side of a logical expression when its text decides it. */
function secretKnownValue(alias: SecretAlias, left: Expression, offset: number) {
  if (left.type === "UnaryExpression" && left.operator === "void") return { value: undefined };
  if (
    left.type === "Identifier" &&
    left.name === "undefined" &&
    secretIsUndefinedAt(alias, offset + left.start)
  )
    return { value: undefined };
  if (left.type === "Literal") return { value: left.value };
  if (TRUTHY_OBJECT_TYPES.has(left.type)) return { value: true };
  if (left.type === "TemplateLiteral" && left.expressions.length === 0)
    return { value: left.quasis[0].value.cooked };
}

/** Passes what the walk knows about `node` on to `branch`, the node its value comes from. */
function secretPassOn(walk: SecretWalk, node: Node, branch: Node, awaited: boolean) {
  secretSerialize(walk, node, branch);
  if (walk.invokedNodes.has(node)) walk.invokedNodes.add(branch);
  if (awaited && walk.awaitedNodes.has(node)) walk.awaitedNodes.add(branch);
  walk.callArguments.set(branch, walk.callArguments.get(node) ?? []);
  walk.followingCalls.set(branch, walk.followingCalls.get(node) ?? []);
}

export function secretLogical(alias: SecretAlias, walk: SecretWalk, node: LogicalExpression) {
  const { current } = walk;
  const resolved = secretReadValue(
    alias,
    secretSpan(node.left, current.start - 1),
    current.bindings,
  );
  let branches = [node.left, node.right];
  const known = resolved && secretKnownValue(alias, resolved.node, resolved.offset);
  if (known) {
    const { value } = known;
    const useRight =
      node.operator === "&&" ? Boolean(value) : node.operator === "||" ? !value : value == null;
    branches = [useRight ? node.right : node.left];
  }
  for (const branch of branches) secretPassOn(walk, node, branch, true);
  walk.nodes.push(...branches);
}

export function secretConditional(
  alias: SecretAlias,
  walk: SecretWalk,
  node: ConditionalExpression,
) {
  const { current } = walk;
  const offset = current.start - 1;
  const { test } = node;
  let branches = [node.consequent, node.alternate];
  const resolvedTest = secretReadValue(alias, secretSpan(test, offset), current.bindings)?.node;
  if (resolvedTest?.type === "Literal")
    branches = [resolvedTest.value ? node.consequent : node.alternate];
  if (test.type === "BinaryExpression" && ["===", "!==", "==", "!="].includes(test.operator)) {
    const left = secretReadValue(alias, secretSpan(test.left, offset), current.bindings)?.node;
    const right = secretReadValue(alias, secretSpan(test.right, offset), current.bindings)?.node;
    if (
      left?.type === "Literal" &&
      right?.type === "Literal" &&
      typeof left.value === typeof right.value
    ) {
      const equal = left.value === right.value;
      branches = [
        (test.operator.includes("!") ? !equal : equal) ? node.consequent : node.alternate,
      ];
    }
  }
  for (const branch of branches) secretPassOn(walk, node, branch, false);
  if (walk.awaitedNodes.has(node)) {
    walk.awaitedNodes.add(node.consequent);
    walk.awaitedNodes.add(node.alternate);
  }
  walk.nodes.push(...branches);
}

export function secretSequence(walk: SecretWalk, node: SequenceExpression) {
  const last = node.expressions[node.expressions.length - 1];
  secretPassOn(walk, node, last, true);
  walk.nodes.push(last);
}

export function secretPushChildren(walk: SecretWalk, node: Node) {
  for (const key of walk.parsed.visitorKeys[node.type] ?? []) {
    const children = secretChildren(node, key);
    if (walk.serializedNodes.has(node) && node.type !== "MemberExpression")
      children.forEach((child, index) => {
        walk.serializedNodes.add(child);
        const replacer = walk.replacers.get(node);
        if (replacer) walk.replacers.set(child, replacer);
        if (node.type !== "ArrayExpression" && walk.replaced.has(node)) walk.replaced.add(child);
        walk.serializationKeys.set(
          child,
          node.type === "ArrayExpression"
            ? String(index)
            : (walk.serializationKeys.get(node) ?? ""),
        );
        const list = walk.propertyLists.get(node);
        if (list) walk.propertyLists.set(child, list);
      });
    walk.nodes.push(...children);
  }
}
