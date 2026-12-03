import { isNodeOf, type NodeOf } from "../../../../core/ast.js";
import { merge, restore, snapshot } from "./branches.js";
import { visit } from "./calls.js";
import { inspect } from "./evaluate.js";
import {
  type EvaluationFrame,
  type InterpreterState,
  type Snapshot,
  UNHANDLED,
  type Value,
} from "./state.js";
import {
  arrayExpression,
  callExpression,
  computedMember,
  isUndefinedLiteral,
  literal,
  opaque,
  undefinedLiteral,
  unknownElements,
  withObject,
} from "./synthetic.js";
import { arrayElements, expand, identity, sameMapKey } from "./values.js";

type Call = NodeOf<"CallExpression">;
type Array = NodeOf<"ArrayExpression">;
type CallResult = boolean | undefined | typeof UNHANDLED;

const MUTATING_METHODS = [
  "pop",
  "shift",
  "splice",
  "unshift",
  "reverse",
  "sort",
  "fill",
  "copyWithin",
];
const ITERATING_METHODS = [
  "forEach",
  "map",
  "flatMap",
  "filter",
  "some",
  "every",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "reduce",
  "reduceRight",
];
const SEARCHING_METHODS = ["find", "findIndex", "findLast", "findLastIndex"];

/** Stored on an array whose order is unknown after `sort`; readers only test that the key exists. */
const UNKNOWN_ORDER = literal(true);

function integerLiteral(value: Value): number | undefined {
  return isNodeOf(value, "Literal") &&
    typeof value.value === "number" &&
    Number.isInteger(value.value)
    ? value.value
    : undefined;
}

function numberLiteral(value: Value): number | undefined {
  return isNodeOf(value, "Literal") && typeof value.value === "number" ? value.value : undefined;
}

/** The `[key, value]` of a Map entry. The interpreter stores only arrays as entries. */
function entryOf(state: InterpreterState, entry: Value): Value[] {
  return isNodeOf(entry, "ArrayExpression") ? arrayElements(state, entry) : [];
}

export function visitArrayCall(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Call,
  receiver: Value,
  method: string | undefined,
  replacedMethod: boolean | undefined,
): CallResult {
  const callee = node.callee.type === "MemberExpression" ? node.callee : undefined;
  const value = callee ? identity(state, callee.object, frame.environment) : undefined;
  const array = isNodeOf(value, "ArrayExpression") ? value : undefined;
  if (array && state.mapCollections.has(array) && !replacedMethod) {
    const result = visitMapCall(state, frame, node, method, array);
    if (result !== UNHANDLED) return result;
  }
  if (array && state.setCollections.has(array) && !replacedMethod) {
    const result = visitSetCall(state, frame, node, method, array);
    if (result !== UNHANDLED) return result;
  }
  if (array && !state.arrayChoices.has(array) && !replacedMethod && method === "at") {
    const index = integerLiteral(identity(state, node.arguments[0], frame.environment));
    if (index !== undefined) {
      const elements = arrayElements(state, array);
      const position = index < 0 ? elements.length + index : index;
      state.returned.set(
        node,
        identity(state, computedMember(array, literal(position)), frame.environment),
      );
    }
    return true;
  }
  if (array && !state.arrayChoices.has(array) && !replacedMethod && method === "slice") {
    const bounds = node.arguments.map((argument) =>
      integerLiteral(identity(state, argument, frame.environment)),
    );
    if (bounds.every((bound) => bound !== undefined))
      state.returned.set(
        node,
        arrayExpression(arrayElements(state, array).slice(bounds[0], bounds[1])),
      );
    return true;
  }
  const choices = state.arrayChoices.get(array);
  if (callee && choices && !replacedMethod) {
    const before = snapshot(state, frame);
    const parentPath = state.currentPath;
    const resultBinding = {};
    let merged: Snapshot | undefined;
    let continues = true;
    for (const choice of choices) {
      restore(state, frame, before);
      state.currentPath = choice.path;
      const call = { ...node, callee: withObject(callee, choice.array) };
      continues = visit(state, frame, call, receiver) !== false && continues;
      frame.environment.set(resultBinding, state.returned.get(call));
      const after = snapshot(state, frame);
      if (merged) merge(state, frame, merged, after);
      merged = snapshot(state, frame);
    }
    state.currentPath = parentPath;
    state.returned.set(node, frame.environment.get(resultBinding));
    frame.environment.delete(resultBinding);
    return continues;
  }
  if (!array || replacedMethod || method === undefined) return UNHANDLED;
  if (MUTATING_METHODS.includes(method))
    return visitArrayMutation(state, frame, node, method, array);
  if (method === "push") {
    const elements = arrayElements(state, array);
    if (
      elements.some((element) => isNodeOf(element, "SpreadElement")) ||
      node.arguments.some((argument) => argument.type === "SpreadElement")
    )
      return true;
    const stored = state.properties.get(array) ?? new Map<string, Value>();
    state.properties.set(array, stored);
    for (const [index, argument] of node.arguments.entries())
      stored.set(String(elements.length + index), identity(state, argument, frame.environment));
    const length = literal(elements.length + node.arguments.length);
    stored.set("length", length);
    state.returned.set(node, length);
    return true;
  }
  if (ITERATING_METHODS.includes(method))
    return visitArrayIteration(state, frame, node, method, array);
  return UNHANDLED;
}

function visitMapCall(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Call,
  method: string | undefined,
  array: Array,
): CallResult {
  const entries = arrayElements(state, array);
  if (method === "get") {
    const key = identity(state, node.arguments[0], frame.environment);
    const entry = entries.find((item) => item && sameMapKey(entryOf(state, item)[0], key));
    state.returned.set(node, entry ? entryOf(state, entry)[1] : undefined);
    return true;
  }
  if (method === "set") {
    const key = identity(state, node.arguments[0], frame.environment);
    const value = identity(state, node.arguments[1], frame.environment);
    const index = entries.findIndex((entry) => entry && sameMapKey(entryOf(state, entry)[0], key));
    const stored = state.properties.get(array) ?? new Map<string, Value>();
    stored.set(String(index < 0 ? entries.length : index), arrayExpression([key, value]));
    stored.set("length", literal(index < 0 ? entries.length + 1 : entries.length));
    state.properties.set(array, stored);
    state.returned.set(node, array);
    return true;
  }
  if (method === "clear" || method === "delete") {
    const key = identity(state, node.arguments[0], frame.environment);
    const deleted = entries.some((entry) => entry && sameMapKey(entryOf(state, entry)[0], key));
    const stored = new Map<string, Value>();
    entries.forEach((entry, index) =>
      stored.set(
        String(index),
        method === "clear" || (entry && sameMapKey(entryOf(state, entry)[0], key)) ? null : entry,
      ),
    );
    stored.set("length", literal(entries.length));
    state.properties.set(array, stored);
    if (method === "delete") state.returned.set(node, literal(deleted));
    return true;
  }
  if (method === "forEach") {
    const iterationLimit = Math.max(2048, entries.length);
    for (let position = 0; position < arrayElements(state, array).length; position++) {
      if (position >= iterationLimit) {
        state.truncatedSetIteration ||= arrayElements(state, array)
          .slice(position)
          .some(
            (entry) =>
              entry &&
              state.resources.some(
                (resource) =>
                  resource.value === entryOf(state, entry)[1] && !state.cleaned.has(resource.value),
              ),
          );
        break;
      }
      const entry = arrayElements(state, array)[position];
      if (!entry) continue;
      const [key, value] = entryOf(state, entry);
      const call = callExpression(identity(state, node.arguments[0], frame.environment), [
        value,
        key,
        array,
      ]);
      if (
        visit(state, frame, call, identity(state, node.arguments[1], frame.environment)) === false
      )
        return false;
    }
    return true;
  }
  return UNHANDLED;
}

function visitSetCall(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Call,
  method: string | undefined,
  array: Array,
): CallResult {
  const elements = arrayElements(state, array);
  if (method === "add") {
    const value = identity(state, node.arguments[0], frame.environment);
    if (!elements.includes(value)) {
      const stored = state.properties.get(array) ?? new Map<string, Value>();
      stored.set(String(elements.length), value);
      stored.set("length", literal(elements.length + 1));
      state.properties.set(array, stored);
      for (const iteration of state.setIterations.get(array) ?? []) iteration.push(value);
    }
    state.returned.set(node, array);
    return true;
  }
  if (method === "delete") {
    const value = identity(state, node.arguments[0], frame.environment);
    const index = elements.findIndex(
      (element) =>
        element === value ||
        (state.resolve(node.arguments[0]) &&
          state.resolve(element) === state.resolve(node.arguments[0])),
    );
    if (index !== -1) {
      const remaining = elements.filter((_, position) => position !== index);
      const stored = new Map<string, Value>();
      remaining.forEach((element, position) => stored.set(String(position), element));
      stored.set("length", literal(remaining.length));
      state.properties.set(array, stored);
      for (const iteration of state.setIterations.get(array) ?? []) {
        for (let position = 0; position < iteration.length; position++)
          if (iteration[position] === value) iteration[position] = null;
      }
    }
    state.returned.set(node, literal(index !== -1));
    return true;
  }
  if (method === "clear") {
    state.properties.set(array, new Map<string, Value>([["length", literal(0)]]));
    for (const iteration of state.setIterations.get(array) ?? []) iteration.fill(null);
    return true;
  }
  if (method === "forEach") {
    const iteration = [...elements];
    const iterationLimit = Math.max(2048, iteration.length);
    const active = state.setIterations.get(array) ?? [];
    active.push(iteration);
    state.setIterations.set(array, active);
    for (let position = 0; position < iteration.length; position++) {
      if (position >= iterationLimit) {
        state.truncatedSetIteration ||= iteration
          .slice(position)
          .some((value) =>
            state.resources.some(
              (resource) => resource.value === value && !state.cleaned.has(value),
            ),
          );
        break;
      }
      const element = iteration[position];
      if (element === null) continue;
      const call = callExpression(identity(state, node.arguments[0], frame.environment), [
        element,
        element,
        array,
      ]);
      if (
        visit(state, frame, call, identity(state, node.arguments[1], frame.environment)) === false
      ) {
        active.pop();
        return false;
      }
    }
    active.pop();
    return true;
  }
  return UNHANDLED;
}

function visitArrayMutation(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Call,
  method: string,
  array: Array,
): boolean {
  const elements = [...arrayElements(state, array)];
  const args = node.arguments.map((argument) => identity(state, argument, frame.environment));
  const counts = args.slice(0, 2).map(numberLiteral);
  let result: Value;
  if (method === "pop") result = elements.pop();
  else if (method === "shift") result = elements.shift();
  else if (method === "unshift") result = literal(elements.unshift(...args));
  else if (method === "reverse") {
    elements.reverse();
    result = array;
  } else if (method === "sort") {
    const sortable = elements.filter(
      (element) =>
        element &&
        identity(state, element, frame.environment) !== "undefined" &&
        !isUndefinedLiteral(element),
    );
    if (sortable.length > 1 && args[0]) {
      const resourceStart = state.resources.length;
      state.loopDepth++;
      const completion = inspect(
        state,
        args[0],
        [opaque(), opaque()],
        frame.environment,
        frame.module,
      );
      state.loopDepth--;
      for (const resource of state.resources.slice(resourceStart))
        if (state.cleaned.has(resource.value)) state.repeated.delete(resource.value);
      if (completion.abrupt) {
        const exit = new Set(state.cleaned);
        frame.abrupt = true;
        frame.exits.push(exit);
        frame.thrownExits.add(exit);
        frame.throwStates.set(exit, snapshot(state, frame));
      }
      if (!completion.normal) return false;
    }
    result = array;
  } else if (method === "splice" && counts.every((count): count is number => count !== undefined)) {
    const removed =
      args.length === 0
        ? []
        : args.length === 1
          ? elements.splice(counts[0])
          : elements.splice(counts[0], counts[1], ...args.slice(2));
    result = arrayExpression(removed);
  } else {
    elements.splice(0, elements.length, unknownElements());
    result = opaque();
  }
  const stored = new Map<string, Value>(
    elements.map((element, index): [string, Value] => [String(index), element]),
  );
  stored.set("length", literal(elements.length));
  if (method === "sort" && elements.length > 1) stored.set("__doctorUnknownOrder", UNKNOWN_ORDER);
  state.properties.set(array, stored);
  state.returned.set(node, result);
  return true;
}

function visitArrayIteration(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Call,
  method: string,
  array: Array,
): boolean {
  const elements: Value[] = [];
  let knownSelection = true;
  let accumulator = identity(state, node.arguments[1], frame.environment);
  let hasAccumulator = node.arguments.length > 1;
  const searching = SEARCHING_METHODS.includes(method);
  const indexed = method.endsWith("Index");
  let selected: Value = indexed ? literal(-1) : undefinedLiteral();
  const reducing = method === "reduce" || method === "reduceRight";
  const entries = [...expand(state, arrayElements(state, array), frame.environment).entries()];
  if (["reduceRight", "findLast", "findLastIndex"].includes(method)) entries.reverse();
  let optionalTail: Snapshot | undefined;
  for (const [index] of entries) {
    const current = arrayElements(state, array);
    const element = current.some((item) => isNodeOf(item, "SpreadElement"))
      ? expand(state, current, frame.environment)[index]
      : current[index];
    if ((!element && !searching) || isNodeOf(element, "SpreadElement")) continue;
    if (reducing && !hasAccumulator) {
      accumulator = identity(state, element, frame.environment);
      hasAccumulator = true;
      continue;
    }
    const callArguments = [
      identity(state, element ?? undefined, frame.environment),
      literal(index),
      array,
    ];
    if (reducing) callArguments.unshift(accumulator);
    const call = callExpression(
      identity(state, node.arguments[0], frame.environment),
      callArguments,
    );
    if (
      visit(
        state,
        frame,
        call,
        reducing ? undefined : identity(state, node.arguments[1], frame.environment),
      ) === false
    )
      return false;
    const result = state.returned.get(call);
    if (reducing) accumulator = result;
    if (["some", "every", "find", "findIndex", "findLast", "findLastIndex"].includes(method)) {
      const promised = state.promises.has(result);
      const known = isNodeOf(result, "Literal") || promised;
      const truthy = promised || (isNodeOf(result, "Literal") && Boolean(result.value));
      if (known && (method === "every" ? !truthy : truthy)) {
        if (searching)
          selected = optionalTail
            ? opaque()
            : indexed
              ? literal(index)
              : identity(state, element, frame.environment);
        break;
      }
      if (!known) {
        if (optionalTail) merge(state, frame, optionalTail, snapshot(state, frame));
        optionalTail = snapshot(state, frame);
      }
    }
    if (method === "filter") {
      if (isNodeOf(result, "Literal")) {
        if (result.value) elements.push(identity(state, element, frame.environment));
      } else knownSelection = false;
    } else if (method === "flatMap" && isNodeOf(result, "ArrayExpression")) {
      elements.push(...arrayElements(state, result).filter((element) => element != null));
    } else elements.push(result);
  }
  if (optionalTail) merge(state, frame, optionalTail, snapshot(state, frame));
  if (searching) state.returned.set(node, optionalTail ? opaque() : selected);
  if (reducing) state.returned.set(node, accumulator);
  if (method === "map" || method === "flatMap" || (method === "filter" && knownSelection))
    state.returned.set(node, arrayExpression(elements));
  return true;
}
