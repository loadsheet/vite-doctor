import type { ObjectProperty } from "oxc-parser";
import { isNodeOf, type Node, type NodeOf } from "../../../../core/ast.js";
import { memberPath } from "../shared.js";
import { unwrapResourceExpression } from "./scope.js";
import type { Environment, InterpreterState, Value } from "./state.js";
import { identifier, unknownElements, withObject } from "./synthetic.js";

const ARRAY_INDEX = /^(0|[1-9]\d*)$/;

/** The `environment` slot of every name the module never declares, such as `x` in `x = 1`. */
const UNDECLARED = {};

/** The `environment` key of the binding `state.resolve` found, or the shared undeclared slot. */
export function bindingKey(binding: Node | undefined): object {
  return binding ?? UNDECLARED;
}

export function knownTruthyResource(state: InterpreterState, value: Value): boolean {
  return state.resources.some(
    (resource) =>
      resource.value === value &&
      ["interval", "timeout", "WebSocket", "EventSource"].includes(resource.kind),
  );
}

export function sameMapKey(left: Value, right: Value): boolean {
  return (
    left === right ||
    (isNodeOf(left, "Literal") && isNodeOf(right, "Literal") && Object.is(left.value, right.value))
  );
}

/** What a literal holds, or a key name. */
export type LiteralValue = NodeOf<"Literal">["value"] | undefined;

/** A string or number key as text; any other value is not a usable key. */
function keyText(key: unknown): string | undefined {
  return typeof key === "string" || typeof key === "number" ? String(key) : undefined;
}

/** The name or value a non-computed property key spells: `a`, `"a"` or `1`. */
export function keyValue(key: Node): LiteralValue {
  if (isNodeOf(key, "Identifier")) return key.name;
  return isNodeOf(key, "Literal") ? key.value : undefined;
}

export function memberKeyAt(
  state: InterpreterState,
  node: Value,
  environment: Environment = state.values,
): string | undefined {
  if (!isNodeOf(node, "MemberExpression")) return undefined;
  if (!node.computed) return keyText(node.property.name);
  const property = identity(state, node.property, environment);
  return keyText(isNodeOf(property, "Literal") ? property.value : undefined);
}

export function definitionKey(
  state: InterpreterState,
  node: ObjectProperty,
  environment: Environment = state.values,
): string | undefined {
  if (!node.computed) return keyText(keyValue(node.key));
  const key = identity(state, node.key, environment);
  return keyText(isNodeOf(key, "Literal") ? key.value : undefined);
}

type EffectiveProperty = {
  property: ObjectProperty;
  receiver: NodeOf<"ObjectExpression">;
  accessor: boolean;
};

export function effectiveProperties(
  state: InterpreterState,
  source: Value,
  environment: Environment,
  seen = new Set<Node>(),
): Map<string, EffectiveProperty> {
  const object = identity(state, source, environment);
  const result = new Map<string, EffectiveProperty>();
  if (!isNodeOf(object, "ObjectExpression") || seen.has(object)) return result;
  seen.add(object);
  for (const property of object.properties) {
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
      if (key !== undefined) result.set(key, { property, receiver: object, accessor: true });
    }
  }
  seen.delete(object);
  return result;
}

export function arrayElements(
  state: InterpreterState,
  array: NodeOf<"ArrayExpression">,
  knownProperties: InterpreterState["properties"] = state.properties,
): Value[] {
  const stored = knownProperties.get(array);
  if (!stored?.has("length")) return array.elements;
  const length = stored.get("length");
  if (
    !isNodeOf(length, "Literal") ||
    typeof length.value !== "number" ||
    !Number.isSafeInteger(length.value) ||
    length.value < 0 ||
    length.value > array.elements.length + stored.size
  )
    return [unknownElements()];
  return Array.from({ length: length.value }, (_, index) =>
    stored.has(String(index)) ? stored.get(String(index)) : array.elements[index],
  );
}

export function identity(
  state: InterpreterState,
  input: Value,
  environment: Environment = state.values,
): Value {
  const node = unwrapResourceExpression(input);
  if (isNodeOf(node, "AwaitExpression")) {
    let value = identity(state, node.argument, environment);
    while (state.promises.has(value))
      value = identity(state, state.promises.get(value), environment);
    return value;
  }
  if (isNodeOf(node, "ThisExpression")) return environment.get(state.thisBinding);
  if (state.returned.has(node)) return identity(state, state.returned.get(node), environment);
  if (isNodeOf(node, "MemberExpression")) return memberIdentity(state, node, environment);
  const binding = state.resolve(node);
  const slot = bindingKey(binding);
  if (!environment.has(slot)) return binding ?? memberPath(node) ?? node;
  const bound = environment.get(slot);
  return state.returned.has(bound) ? identity(state, bound, environment) : bound;
}

/** The value of `object.key`, or a member node that stands for it when it cannot be known. */
function memberIdentity(
  state: InterpreterState,
  node: NodeOf<"MemberExpression">,
  environment: Environment,
): Value {
  const key = memberKeyAt(state, node, environment);
  if (key === undefined) return node;
  const object = identity(state, node.object, environment);
  const stored = state.properties.get(object);
  if (stored?.has("__doctorUnknownOrder") && ARRAY_INDEX.test(key)) return node;
  if (stored?.has(key)) return stored.get(key);
  if (isNodeOf(object, "ArrayExpression") && ARRAY_INDEX.test(key)) {
    const elements = arrayElements(state, object);
    if (elements.slice(0, Number(key) + 1).some((item) => isNodeOf(item, "SpreadElement")))
      return node;
    return identity(state, elements[Number(key)], environment);
  }
  if (isNodeOf(object, "ObjectExpression")) {
    const seen = new Set<Node>();
    const read = (input: Value): Value => {
      const source = identity(state, input, environment);
      if (!isNodeOf(source, "ObjectExpression") || seen.has(source)) return node;
      seen.add(source);
      const own = state.properties.get(source);
      if (own?.has(key)) return own.get(key);
      for (const item of source.properties.toReversed()) {
        if (item.type === "SpreadElement") {
          const spread = read(item.argument);
          if (spread !== undefined) return spread;
        } else if (item.computed || keyValue(item.key) === "__proto__") {
          return node;
        } else if (keyValue(item.key) === key) {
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
        (item) =>
          item.type !== "SpreadElement" && !item.computed && keyValue(item.key) !== "__proto__",
      )
    )
      return undefined;
  }
  const paths = state.members.get(object) ?? new Map<string, Value>();
  state.members.set(object, paths);
  if (!paths.has(key)) paths.set(key, withObject(node, object));
  return paths.get(key);
}

export function expand(
  state: InterpreterState,
  items: readonly Value[],
  environment: Environment,
  seen = new Set<Node>(),
): Value[] {
  return items.flatMap((item) => {
    if (!isNodeOf(item, "SpreadElement")) return [item];
    const spread = identity(state, item.argument, environment);
    if (!isNodeOf(spread, "ArrayExpression") || seen.has(spread)) return [item];
    return expand(state, arrayElements(state, spread), environment, new Set([...seen, spread])).map(
      (value) => value ?? identifier("undefined"),
    );
  });
}

export function receiverIdentity(
  state: InterpreterState,
  node: Value,
  environment: Environment,
): Value {
  return identity(state, unwrapResourceExpression(node), environment);
}
