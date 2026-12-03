import { type AnyNode, memberPath } from "../shared.js";
import { unwrapResourceExpression } from "./scope.js";
import type { InterpreterState } from "./state.js";

export function knownTruthyResource(state: InterpreterState, value: AnyNode): boolean {
  return state.resources.some(
    (resource) =>
      resource.value === value &&
      ["interval", "timeout", "WebSocket", "EventSource"].includes(resource.kind),
  );
}

export function sameMapKey(left: AnyNode, right: AnyNode): boolean {
  return (
    left === right ||
    (left?.type === "Literal" && right?.type === "Literal" && Object.is(left.value, right.value))
  );
}

export function propertyKey(
  state: InterpreterState,
  node: AnyNode,
  environment = state.values,
): string | undefined {
  const property = node?.computed ? identity(state, node.property, environment) : node?.property;
  const key = node?.computed ? property?.value : property?.name;
  return typeof key === "string" || typeof key === "number" ? String(key) : undefined;
}

export function definitionKey(
  state: InterpreterState,
  node: AnyNode,
  environment = state.values,
): string | undefined {
  const key = node.computed
    ? identity(state, node.key, environment)?.value
    : (node.key?.name ?? node.key?.value);
  return typeof key === "string" || typeof key === "number" ? String(key) : undefined;
}

export function effectiveProperties(
  state: InterpreterState,
  source: AnyNode,
  environment: Map<AnyNode, AnyNode>,
  seen = new Set<AnyNode>(),
): Map<string, { property: AnyNode; receiver: AnyNode; accessor: boolean }> {
  source = identity(state, source, environment);
  const result = new Map<string, { property: AnyNode; receiver: AnyNode; accessor: boolean }>();
  if (source?.type !== "ObjectExpression" || seen.has(source)) return result;
  seen.add(source);
  for (const property of source.properties) {
    if (property.type === "SpreadElement") {
      for (const [key, descriptor] of effectiveProperties(
        state,
        property.argument,
        environment,
        seen,
      ))
        result.set(key, { ...descriptor, accessor: false });
    } else {
      const key = definitionKey(state, property, environment);
      if (key !== undefined) result.set(key, { property, receiver: source, accessor: true });
    }
  }
  seen.delete(source);
  return result;
}

export function arrayElements(
  state: InterpreterState,
  array: AnyNode,
  knownProperties = state.properties,
): AnyNode[] {
  const stored = knownProperties.get(array);
  const length = stored?.get("length");
  if (!stored?.has("length")) return array.elements;
  if (
    length?.type !== "Literal" ||
    !Number.isSafeInteger(length.value) ||
    length.value < 0 ||
    length.value > array.elements.length + stored.size
  )
    return [{ type: "SpreadElement", argument: {} }];
  return Array.from({ length: length.value }, (_, index) =>
    stored.has(String(index)) ? stored.get(String(index)) : array.elements[index],
  );
}

export function identity(
  state: InterpreterState,
  node: AnyNode,
  environment = state.values,
): AnyNode {
  node = unwrapResourceExpression(node);
  if (node?.type === "AwaitExpression") {
    let value = identity(state, node.argument, environment);
    while (state.promises.has(value))
      value = identity(state, state.promises.get(value), environment);
    return value;
  }
  if (node?.type === "ThisExpression") return environment.get(state.thisBinding);
  if (state.returned.has(node)) return identity(state, state.returned.get(node), environment);
  if (node?.type === "MemberExpression") {
    const key = propertyKey(state, node, environment);
    if (key !== undefined) {
      const object = identity(state, node.object, environment);
      const stored = state.properties.get(object);
      if (stored?.has("__doctorUnknownOrder") && /^(0|[1-9]\d*)$/.test(key)) return node;
      if (stored?.has(key)) return stored.get(key);
      if (object?.type === "ArrayExpression" && /^(0|[1-9]\d*)$/.test(String(key))) {
        if (
          arrayElements(state, object)
            .slice(0, Number(key) + 1)
            .some((item: AnyNode) => item?.type === "SpreadElement")
        )
          return node;
        return identity(state, arrayElements(state, object)[Number(key)], environment);
      }
      if (object?.type === "ObjectExpression") {
        const seen = new Set<AnyNode>();
        const read = (source: AnyNode): AnyNode => {
          source = identity(state, source, environment);
          if (source?.type !== "ObjectExpression" || seen.has(source)) return node;
          seen.add(source);
          if (state.properties.get(source)?.has(key)) return state.properties.get(source)!.get(key);
          for (const item of [...source.properties].reverse()) {
            if (item.type === "SpreadElement") {
              const spread = read(item.argument);
              if (spread !== undefined) return spread;
            } else if (item.computed || (item.key?.name ?? item.key?.value) === "__proto__") {
              return node;
            } else if ((item.key?.name ?? item.key?.value) === key) {
              return item.kind === "init" ? identity(state, item.value, environment) : node;
            }
          }
          return undefined;
        };
        const value = read(object);
        if (value !== undefined) return value;
        if (
          !(key in Object.prototype) &&
          object.properties.every(
            (item: AnyNode) =>
              item.type !== "SpreadElement" &&
              !item.computed &&
              (item.key?.name ?? item.key?.value) !== "__proto__",
          )
        )
          return undefined;
      }
      if (!state.members.has(object)) state.members.set(object, new Map());
      const paths = state.members.get(object)!;
      if (!paths.has(key)) paths.set(key, { ...node, object });
      return paths.get(key);
    }
    return node;
  }
  const binding = state.resolve(node);
  return environment.has(binding)
    ? state.returned.has(environment.get(binding))
      ? identity(state, environment.get(binding), environment)
      : environment.get(binding)
    : (binding ?? memberPath(node) ?? node);
}

export function expand(
  state: InterpreterState,
  items: AnyNode[],
  environment: Map<AnyNode, AnyNode>,
  seen = new Set<AnyNode>(),
): AnyNode[] {
  return items.flatMap((item) => {
    if (item?.type !== "SpreadElement") return [item];
    const spread = identity(state, item.argument, environment);
    if (spread?.type !== "ArrayExpression" || seen.has(spread)) return [item];
    return expand(state, arrayElements(state, spread), environment, new Set([...seen, spread])).map(
      (value) => value ?? { type: "Identifier", name: "undefined" },
    );
  });
}

export function receiverIdentity(
  state: InterpreterState,
  node: AnyNode,
  environment: Map<AnyNode, AnyNode>,
): AnyNode {
  node = unwrapResourceExpression(node);
  return identity(state, node, environment);
}
