import { parseScriptScope } from "../../../../../core/internal/script-scope.js";
import { looksLikeSecretName, propertyName, memberPath, type AnyNode } from "../../shared.js";
import { visitReturnValues } from "../control-flow.js";
import {
  type SecretRange,
  type SecretAlias,
  type SecretWalk,
  secretLiteralRange,
  secretSerialize,
} from "./state.js";
import { secretBind, secretBindThis } from "./bind.js";
import { secretReadValue, secretSerializedProperties } from "./values.js";

export function secretInvokeFunction(alias: SecretAlias, walk: SecretWalk, node: AnyNode) {
  const { current } = walk;
  const body = node.body as AnyNode;
  if (current.receiver && node.type !== "ArrowFunctionExpression") {
    const receiver = current.receiver;
    node.params.forEach((param: AnyNode) => secretBindThis(walk, receiver, param));
    secretBindThis(walk, receiver, body);
  }
  const args = walk.callArguments.get(node) ?? [];
  const params = node.params as AnyNode[];
  const bindings = new Map<string, SecretRange[]>();
  params.forEach((param, index) => {
    if (param.type === "RestElement" && param.argument.type === "Identifier")
      bindings.set(param.argument.name, args.slice(index));
    else secretBind(alias, walk, bindings, param, args[index]);
  });
  for (const scope of walk.parsed.scopeManager.scopes) {
    for (const reference of scope.references) {
      const definition = reference.resolved?.defs[0];
      if (definition?.type !== "Parameter" || definition.node !== node) continue;
      if (
        params.some(
          (param) =>
            param.type === "RestElement" && param.argument.name === reference.identifier.name,
        )
      )
        alias.restReferences.add(current.start + reference.identifier.range[0] - 1);
      current.bindings.set(
        current.start + reference.identifier.range[0] - 1,
        bindings.get(reference.identifier.name) ?? [],
      );
    }
  }
  const visit = (value: AnyNode) => {
    if (walk.awaitedNodes.has(node)) walk.awaitedNodes.add(value);
    const following = walk.followingCalls.get(node) ?? [];
    if (following.length) {
      walk.invokedNodes.add(value);
      walk.callArguments.set(value, following[0]!);
      walk.followingCalls.set(value, following.slice(1));
    }
    secretSerialize(walk, node, value);
    walk.nodes.push(value);
  };
  if (body.type !== "BlockStatement") visit(body);
  else visitReturnValues(body, visit);
}

export function secretApplyReplacer(alias: SecretAlias, walk: SecretWalk, node: AnyNode): boolean {
  const { current } = walk;
  const replacerRange = walk.replacers.get(node);
  if (
    !(
      walk.serializedNodes.has(node) &&
      replacerRange &&
      !walk.replaced.has(node) &&
      !walk.invokedNodes.has(node) &&
      ![
        "Identifier",
        "CallExpression",
        "AwaitExpression",
        "ConditionalExpression",
        "LogicalExpression",
        "SequenceExpression",
      ].includes(node.type) &&
      !(
        node.type === "ObjectExpression" &&
        alias.serializationHooks.has(current.start + node.range[0] - 1)
      )
    )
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
      [current.start + node.range[0] - 1, current.start + node.range[1] - 1],
    ],
    bindings: new Map(current.bindings),
  });
  return true;
}

export function secretSerializedObject(alias: SecretAlias, walk: SecretWalk, node: AnyNode) {
  const { current } = walk;
  const hook = alias.serializationHooks.get(current.start + node.range[0] - 1);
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
        receiver: [current.start + node.range[0] - 1, current.start + node.range[1] - 1],
        serializationKey: walk.serializationKeys.get(node),
        propertyList: walk.propertyLists.get(node),
        replacer: walk.replacers.get(node),
        replacerApplied: walk.replaced.has(node),
        bindings: new Map(current.bindings),
      });
    }
    return;
  }
  for (const property of secretSerializedProperties(
    alias,
    node,
    current.start - 1,
    current.bindings,
  )) {
    const list = walk.propertyLists.get(node);
    if (list && property.key !== null && !list.includes(property.key)) continue;
    if (property.node.computed && property.key === null) {
      const keyRange: SecretRange = [
        property.offset + property.node.key.range[0],
        property.offset + property.node.key.range[1],
      ];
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
    const value = property.node.value;
    const range: SecretRange = [property.offset + value.range[0], property.offset + value.range[1]];
    const prefix = property.node.method || property.node.kind === "get" ? "function" : "";
    alias.pending.push({
      ...current,
      value: prefix + alias.source.slice(...range),
      start: range[0] - prefix.length,
      serialized: true,
      serializationKey: property.key ?? "",
      propertyList: list,
      invoked: property.node.kind === "get",
      receiver:
        property.node.kind === "get"
          ? [current.start + node.range[0] - 1, current.start + node.range[1] - 1]
          : undefined,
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
  array: AnyNode,
  offset: number,
): boolean {
  if (visitedArrays.has(offset + array.range[0])) return false;
  visitedArrays.add(offset + array.range[0]);
  for (const element of array.elements) {
    if (!element) continue;
    const value = element.type === "SpreadElement" ? element.argument : element;
    const resolved = secretReadValue(
      alias,
      [offset + value.range[0], offset + value.range[1]],
      walk.current.bindings,
    );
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

function secretStringify(alias: SecretAlias, walk: SecretWalk, node: AnyNode) {
  const { current } = walk;
  const argument = node.arguments[0];
  walk.serializedNodes.add(argument);
  walk.serializationKeys.set(argument, "");
  let replacer = node.arguments[1];
  let offset = current.start - 1;
  const visited = new Set<number>();
  while (replacer?.type === "Identifier") {
    const position = offset + replacer.range[0];
    if (visited.has(position)) break;
    visited.add(position);
    const ranges = current.bindings.get(position) ?? alias.initializers.get(position);
    if (ranges?.length !== 1) break;
    offset = ranges[0]![0] - 1;
    try {
      const ast = parseScriptScope(`(${alias.source.slice(...ranges[0]!)})`).ast;
      replacer = (ast.body[0] as AnyNode).expression;
    } catch {
      break;
    }
  }
  if (replacer?.type === "ArrayExpression") {
    const keys: string[] = [];
    if (secretCollectKeys(alias, walk, keys, new Set<number>(), replacer, offset))
      walk.propertyLists.set(argument, keys);
  } else if (
    replacer &&
    [
      "ArrowFunctionExpression",
      "FunctionExpression",
      "FunctionDeclaration",
      "Identifier",
      "MemberExpression",
      "CallExpression",
    ].includes(replacer.type)
  ) {
    walk.replacers.set(argument, [offset + replacer.range[0], offset + replacer.range[1]]);
  }
  walk.nodes.push(argument);
}

function secretExpandArguments(
  alias: SecretAlias,
  walk: SecretWalk,
  args: AnyNode[],
  offset: number,
  seen = new Set<number>(),
): SecretRange[] {
  return args.flatMap((argument): SecretRange[] => {
    if (!argument) return [alias.undefinedRange];
    const range: SecretRange = [offset + argument.range[0], offset + argument.range[1]];
    if (argument.type !== "SpreadElement") return [range];
    const value = secretReadValue(
      alias,
      [offset + argument.argument.range[0], offset + argument.argument.range[1]],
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
export function secretCall(alias: SecretAlias, walk: SecretWalk, node: AnyNode): boolean {
  const { current } = walk;
  if (
    memberPath(node.callee) === "JSON.stringify" &&
    node.arguments[0] &&
    alias.bindingKeys.get(current.start + node.callee.object.range[0] - 1) === "global:JSON"
  ) {
    secretStringify(alias, walk, node);
    return true;
  }
  if (
    memberPath(node.callee as AnyNode) === "Promise.resolve" &&
    !alias.shadowedPromises.has(current.start + node.callee.object.range[0] - 1)
  ) {
    if (walk.awaitedNodes.has(node)) {
      const argument = (node.arguments as AnyNode[])[0];
      if (argument) {
        walk.awaitedNodes.add(argument);
        walk.nodes.push(argument);
      }
    }
    return true;
  }
  if (
    memberPath(node.callee as AnyNode) === "Promise.reject" &&
    !alias.shadowedPromises.has(current.start + node.callee.object.range[0] - 1)
  )
    return true;
  walk.callArguments.set(
    node.callee,
    secretExpandArguments(alias, walk, node.arguments, current.start - 1),
  );
  walk.followingCalls.set(
    node.callee,
    walk.invokedNodes.has(node)
      ? [walk.callArguments.get(node) ?? [], ...(walk.followingCalls.get(node) ?? [])]
      : [],
  );
  secretSerialize(walk, node, node.callee);
  walk.invokedNodes.add(node.callee);
  if (walk.awaitedNodes.has(node)) walk.awaitedNodes.add(node.callee);
  if (alias.localCalls.has(current.start + node.range[0] - 1)) {
    walk.nodes.push(node.callee);
    return true;
  }
  return false;
}

// Returns true when the member access is fully handled and the caller moves on to the next node.
export function secretMember(alias: SecretAlias, walk: SecretWalk, node: AnyNode): boolean {
  const { current } = walk;
  const position = current.start + node.object.range[0] - 1;
  if (
    node.object.type === "Identifier" &&
    alias.restReferences.has(position) &&
    node.computed &&
    node.property.type === "Literal"
  ) {
    const key = String(node.property.value);
    const index = Number(key);
    const range =
      Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === key
        ? current.bindings.get(position)?.[index]
        : undefined;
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
  const member = alias.memberReturns.get(current.start + node.range[0] - 1);
  if (member && (walk.invokedNodes.has(node) || member.getter)) {
    const awaited = walk.awaitedNodes.has(node);
    const identity = `${JSON.stringify([current.replacer, current.replacerApplied, walk.serializationKeys.get(node), walk.propertyLists.get(node)])}:${member.range[0]}:${current.start + node.object.range[0] - 1}:member:${awaited}:${walk.serializedNodes.has(node)}:${JSON.stringify(walk.callArguments.get(node))}:${JSON.stringify([...current.bindings])}:${JSON.stringify(walk.followingCalls.get(node))}`;
    if (!alias.seen.has(identity)) {
      alias.seen.add(identity);
      alias.pending.push({
        receiver: [
          current.start + node.object.range[0] - 1,
          current.start + node.object.range[1] - 1,
        ],
        value: member.prefix + alias.source.slice(...member.range),
        start: member.range[0] - member.prefix.length,
        serialized: walk.serializedNodes.has(node),
        serializationKey: walk.serializationKeys.get(node),
        propertyList: walk.propertyLists.get(node),
        replacer: walk.replacers.get(node),
        replacerApplied: walk.replaced.has(node),
        invoked: true,
        awaited,
        args: walk.callArguments.get(node) ?? [],
        following: walk.followingCalls.get(node),
        bindings: new Map(current.bindings),
      });
    }
    return true;
  }
  const range: SecretRange = [current.start + node.range[0] - 1, current.start + node.range[1] - 1];
  const selected = secretReadValue(alias, range, current.bindings);
  if (selected && selected.offset + selected.node.range[0] !== range[0]) {
    const start = selected.offset + selected.node.range[0];
    alias.pending.push({
      ...current,
      value: alias.source.slice(start, selected.offset + selected.node.range[1]),
      start,
      invoked: walk.invokedNodes.has(node),
      serialized: walk.serializedNodes.has(node),
      serializationKey: walk.serializationKeys.get(node),
      propertyList: walk.propertyLists.get(node),
      replacer: walk.replacers.get(node),
      replacerApplied: walk.replaced.has(node),
      awaited: walk.awaitedNodes.has(node),
      args: walk.callArguments.get(node) ?? [],
      following: walk.followingCalls.get(node),
    });
    return true;
  }
  const property = node.property as AnyNode;
  return (
    (!node.computed && property.name === "length") || (node.computed && property.value === "length")
  );
}

export function secretProperty(walk: SecretWalk, node: AnyNode) {
  const list = walk.propertyLists.get(node);
  const key =
    node.key?.type === "TemplateLiteral" && node.key.expressions.length === 0
      ? node.key.quasis[0].value.cooked
      : propertyName(node.key);
  if (list && key !== null && !list.includes(key)) return;
  walk.serializationKeys.set(node.value, key ?? "");
  if (list) walk.propertyLists.set(node.value, list);
  if (node.computed) walk.nodes.push(node.key);
  secretSerialize(walk, node, node.value, key ?? "");
  walk.nodes.push(node.value);
}

export function secretNamesSecret(node: AnyNode): boolean {
  return (
    (node.type === "Identifier" && looksLikeSecretName(node.name as string)) ||
    (node.type === "TemplateLiteral" &&
      (node.expressions as unknown[]).length === 0 &&
      looksLikeSecretName((node.quasis as AnyNode[])[0]?.value.cooked ?? "")) ||
    (node.type === "Literal" && typeof node.value === "string" && looksLikeSecretName(node.value))
  );
}

export function secretLogical(alias: SecretAlias, walk: SecretWalk, node: AnyNode) {
  const { current } = walk;
  const resolvedLeft = secretReadValue(
    alias,
    [current.start + node.left.range[0] - 1, current.start + node.left.range[1] - 1],
    current.bindings,
  );
  const left = resolvedLeft?.node;
  const isUndefined =
    (left?.type === "UnaryExpression" && left.operator === "void") ||
    (left?.type === "Identifier" &&
      left.name === "undefined" &&
      (resolvedLeft!.offset + left.range[0] === alias.undefinedRange[0] ||
        alias.bindingKeys.get(resolvedLeft!.offset + left.range[0]) === "global:undefined"));
  let branches = [node.left, node.right];
  const isTruthyObject =
    left &&
    [
      "ObjectExpression",
      "ArrayExpression",
      "FunctionExpression",
      "ArrowFunctionExpression",
      "ClassExpression",
    ].includes(left.type);
  const isStaticTemplate = left?.type === "TemplateLiteral" && left.expressions.length === 0;
  if (left?.type === "Literal" || isUndefined || isTruthyObject || isStaticTemplate) {
    const value = isUndefined
      ? undefined
      : isTruthyObject
        ? true
        : isStaticTemplate
          ? left.quasis[0].value.cooked
          : left.value;
    const useRight =
      node.operator === "&&" ? Boolean(value) : node.operator === "||" ? !value : value == null;
    branches = [useRight ? node.right : node.left];
  }
  for (const branch of branches) {
    secretSerialize(walk, node, branch);
    if (walk.invokedNodes.has(node)) walk.invokedNodes.add(branch);
    if (walk.awaitedNodes.has(node)) walk.awaitedNodes.add(branch);
    walk.callArguments.set(branch, walk.callArguments.get(node) ?? []);
    walk.followingCalls.set(branch, walk.followingCalls.get(node) ?? []);
  }
  walk.nodes.push(...branches);
}

export function secretConditional(alias: SecretAlias, walk: SecretWalk, node: AnyNode) {
  const { current } = walk;
  let branches = [node.consequent, node.alternate];
  const test = node.test;
  const resolvedTest = secretReadValue(
    alias,
    [current.start + test.range[0] - 1, current.start + test.range[1] - 1],
    current.bindings,
  )?.node;
  if (resolvedTest?.type === "Literal")
    branches = [resolvedTest.value ? node.consequent : node.alternate];
  if (test.type === "BinaryExpression" && ["===", "!==", "==", "!="].includes(test.operator)) {
    const left = secretReadValue(
      alias,
      [current.start + test.left.range[0] - 1, current.start + test.left.range[1] - 1],
      current.bindings,
    )?.node;
    const right = secretReadValue(
      alias,
      [current.start + test.right.range[0] - 1, current.start + test.right.range[1] - 1],
      current.bindings,
    )?.node;
    if (
      left?.type === "Literal" &&
      right?.type === "Literal" &&
      typeof left.value === typeof right.value
    ) {
      const equal = left.value === right.value;
      const branch = (test.operator.includes("!") ? !equal : equal)
        ? node.consequent
        : node.alternate;
      branches = [branch];
    }
  }
  for (const branch of branches) {
    secretSerialize(walk, node, branch);
    if (walk.invokedNodes.has(node)) walk.invokedNodes.add(branch);
    walk.callArguments.set(branch, walk.callArguments.get(node) ?? []);
    walk.followingCalls.set(branch, walk.followingCalls.get(node) ?? []);
  }
  if (walk.awaitedNodes.has(node)) {
    walk.awaitedNodes.add(node.consequent);
    walk.awaitedNodes.add(node.alternate);
  }
  walk.nodes.push(...branches);
}

export function secretSequence(walk: SecretWalk, node: AnyNode) {
  const last = (node.expressions as unknown[]).at(-1);
  secretSerialize(walk, node, last);
  if (walk.invokedNodes.has(node)) walk.invokedNodes.add(last);
  walk.callArguments.set(last, walk.callArguments.get(node) ?? []);
  walk.followingCalls.set(last, walk.followingCalls.get(node) ?? []);
  if (walk.awaitedNodes.has(node)) walk.awaitedNodes.add(last);
  walk.nodes.push(last);
}

export function secretPushChildren(walk: SecretWalk, node: AnyNode) {
  for (const key of walk.parsed.visitorKeys[node.type] ?? []) {
    const child = node[key];
    const children = Array.isArray(child) ? child.filter(Boolean) : child ? [child] : [];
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
