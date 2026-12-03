import type { AnyNode } from "../shared.js";
import { merge, restore, snapshot } from "./branches.js";
import { visit } from "./calls.js";
import { inspect } from "./evaluate.js";
import { type EvaluationFrame, type InterpreterState, type Snapshot, UNHANDLED } from "./state.js";
import { arrayElements, expand, identity, sameMapKey } from "./values.js";

export function visitArrayCall(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
  receiver: AnyNode,
  method: AnyNode,
  replacedMethod: boolean | undefined,
): boolean | undefined | typeof UNHANDLED {
  const array =
    node.callee.type === "MemberExpression"
      ? identity(state, node.callee.object, frame.environment)
      : undefined;
  if (state.mapCollections.has(array) && !replacedMethod) {
    const result = visitMapCall(state, frame, node, method, array);
    if (result !== UNHANDLED) return result;
  }
  if (state.setCollections.has(array) && !replacedMethod) {
    const result = visitSetCall(state, frame, node, method, array);
    if (result !== UNHANDLED) return result;
  }
  if (
    array?.type === "ArrayExpression" &&
    !state.arrayChoices.has(array) &&
    !replacedMethod &&
    method === "at"
  ) {
    const index = identity(state, node.arguments[0], frame.environment);
    if (index?.type === "Literal" && Number.isInteger(index.value)) {
      const elements = arrayElements(state, array);
      const position = index.value < 0 ? elements.length + index.value : index.value;
      state.returned.set(
        node,
        identity(
          state,
          {
            type: "MemberExpression",
            object: array,
            property: { type: "Literal", value: position },
            computed: true,
          },
          frame.environment,
        ),
      );
    }
    return true;
  }
  if (
    array?.type === "ArrayExpression" &&
    !state.arrayChoices.has(array) &&
    !replacedMethod &&
    method === "slice"
  ) {
    const indices = node.arguments.map((argument: AnyNode) =>
      identity(state, argument, frame.environment),
    );
    if (
      indices.every((index: AnyNode) => index?.type === "Literal" && Number.isInteger(index.value))
    )
      state.returned.set(node, {
        type: "ArrayExpression",
        elements: arrayElements(state, array).slice(indices[0]?.value, indices[1]?.value),
      });
    return true;
  }
  if (state.arrayChoices.has(array) && !replacedMethod) {
    const before = snapshot(state, frame);
    const parentPath = state.currentPath;
    const resultBinding = {};
    let merged: Snapshot | undefined;
    let continues = true;
    for (const choice of state.arrayChoices.get(array)!) {
      restore(state, frame, before);
      state.currentPath = choice.path;
      const call = { ...node, callee: { ...node.callee, object: choice.array } };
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
  if (
    array?.type === "ArrayExpression" &&
    !replacedMethod &&
    ["pop", "shift", "splice", "unshift", "reverse", "sort", "fill", "copyWithin"].includes(method!)
  ) {
    return visitArrayMutation(state, frame, node, method, array);
  }
  if (array?.type === "ArrayExpression" && !replacedMethod && method === "push") {
    const elements = arrayElements(state, array);
    if (
      elements.some((element) => element?.type === "SpreadElement") ||
      node.arguments.some((argument: AnyNode) => argument.type === "SpreadElement")
    )
      return true;
    if (!state.properties.has(array)) state.properties.set(array, new Map());
    const stored = state.properties.get(array)!;
    for (const [index, argument] of node.arguments.entries())
      stored.set(String(elements.length + index), identity(state, argument, frame.environment));
    const length = { type: "Literal", value: elements.length + node.arguments.length };
    stored.set("length", length);
    state.returned.set(node, length);
    return true;
  }
  if (
    array?.type === "ArrayExpression" &&
    !replacedMethod &&
    [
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
    ].includes(method!)
  ) {
    return visitArrayIteration(state, frame, node, method, array);
  }
  return UNHANDLED;
}

function visitMapCall(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
  method: AnyNode,
  array: AnyNode,
): boolean | undefined | typeof UNHANDLED {
  const entries = arrayElements(state, array);
  if (method === "get") {
    const key = identity(state, node.arguments[0], frame.environment);
    const entry = entries.find(
      (item: AnyNode) => item && sameMapKey(arrayElements(state, item)[0], key),
    );
    state.returned.set(node, entry ? arrayElements(state, entry)[1] : undefined);
    return true;
  }
  if (method === "set") {
    const key = identity(state, node.arguments[0], frame.environment);
    const value = identity(state, node.arguments[1], frame.environment);
    const index = entries.findIndex(
      (entry: AnyNode) => entry && sameMapKey(arrayElements(state, entry)[0], key),
    );
    const stored = state.properties.get(array) ?? new Map<string, AnyNode>();
    stored.set(String(index < 0 ? entries.length : index), {
      type: "ArrayExpression",
      elements: [key, value],
    });
    stored.set("length", {
      type: "Literal",
      value: index < 0 ? entries.length + 1 : entries.length,
    });
    state.properties.set(array, stored);
    state.returned.set(node, array);
    return true;
  }
  if (method === "clear" || method === "delete") {
    const key = identity(state, node.arguments[0], frame.environment);
    const deleted = entries.some(
      (entry: AnyNode) => entry && sameMapKey(arrayElements(state, entry)[0], key),
    );
    const stored = new Map<string, AnyNode>();
    entries.forEach((entry: AnyNode, index: number) =>
      stored.set(
        String(index),
        method === "clear" || (entry && sameMapKey(arrayElements(state, entry)[0], key))
          ? null
          : entry,
      ),
    );
    stored.set("length", { type: "Literal", value: entries.length });
    state.properties.set(array, stored);
    if (method === "delete") state.returned.set(node, { type: "Literal", value: deleted });
    return true;
  }
  if (method === "forEach") {
    const iterationLimit = Math.max(2048, entries.length);
    for (let position = 0; position < arrayElements(state, array).length; position++) {
      if (position >= iterationLimit) {
        state.truncatedSetIteration ||= arrayElements(state, array)
          .slice(position)
          .some(
            (entry: AnyNode) =>
              entry &&
              state.resources.some(
                (resource) =>
                  resource.value === arrayElements(state, entry)[1] &&
                  !state.cleaned.has(resource.value),
              ),
          );
        break;
      }
      const entry = arrayElements(state, array)[position];
      if (!entry) continue;
      const [key, value] = arrayElements(state, entry);
      if (
        visit(
          state,
          frame,
          {
            type: "CallExpression",
            callee: identity(state, node.arguments[0], frame.environment),
            arguments: [value, key, array],
          },
          identity(state, node.arguments[1], frame.environment),
        ) === false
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
  node: AnyNode,
  method: AnyNode,
  array: AnyNode,
): boolean | undefined | typeof UNHANDLED {
  const elements = arrayElements(state, array);
  if (method === "add") {
    const value = identity(state, node.arguments[0], frame.environment);
    if (!elements.includes(value)) {
      const stored = state.properties.get(array) ?? new Map();
      stored.set(String(elements.length), value);
      stored.set("length", { type: "Literal", value: elements.length + 1 });
      state.properties.set(array, stored);
      for (const iteration of state.setIterations.get(array) ?? []) iteration.push(value);
    }
    state.returned.set(node, array);
    return true;
  }
  if (method === "delete") {
    const value = identity(state, node.arguments[0], frame.environment);
    const index = elements.findIndex(
      (element: AnyNode) =>
        element === value ||
        (state.resolve(node.arguments[0]) &&
          state.resolve(element) === state.resolve(node.arguments[0])),
    );
    if (index !== -1) {
      const remaining = elements.filter((_, position) => position !== index);
      const stored = new Map<string, AnyNode>();
      remaining.forEach((element, position) => stored.set(String(position), element));
      stored.set("length", { type: "Literal", value: remaining.length });
      state.properties.set(array, stored);
      for (const iteration of state.setIterations.get(array) ?? []) {
        for (let position = 0; position < iteration.length; position++)
          if (iteration[position] === value) iteration[position] = null;
      }
    }
    state.returned.set(node, { type: "Literal", value: index !== -1 });
    return true;
  }
  if (method === "clear") {
    state.properties.set(array, new Map([["length", { type: "Literal", value: 0 }]]));
    for (const iteration of state.setIterations.get(array) ?? []) iteration.fill(null);
    return true;
  }
  if (method === "forEach") {
    const iteration: AnyNode[] = [...elements];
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
      const call = {
        type: "CallExpression",
        callee: identity(state, node.arguments[0], frame.environment),
        arguments: [element, element, array],
      };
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
  node: AnyNode,
  method: AnyNode,
  array: AnyNode,
): boolean | undefined {
  const elements = [...arrayElements(state, array)];
  const args = node.arguments.map((argument: AnyNode) =>
    identity(state, argument, frame.environment),
  );
  let result: AnyNode;
  if (method === "pop") result = elements.pop();
  else if (method === "shift") result = elements.shift();
  else if (method === "unshift") result = { type: "Literal", value: elements.unshift(...args) };
  else if (method === "reverse") {
    elements.reverse();
    result = array;
  } else if (method === "sort") {
    const sortable = elements.filter(
      (element) =>
        element &&
        identity(state, element, frame.environment) !== "undefined" &&
        !(element.type === "Literal" && element.value === undefined),
    );
    if (sortable.length > 1 && args[0]) {
      const resourceStart = state.resources.length;
      state.loopDepth++;
      const completion = inspect(state, args[0], [{}, {}], frame.environment, frame.module);
      state.loopDepth--;
      for (const resource of state.resources.slice(resourceStart))
        if (state.cleaned.has(resource.value)) state.repeated.delete(resource.value);
      if (completion.abrupt) {
        frame.abrupt = true;
        frame.exits.push(new Set(state.cleaned));
        frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
        frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
      }
      if (!completion.normal) return false;
    }
    result = array;
  } else if (
    method === "splice" &&
    args
      .slice(0, 2)
      .every((arg: AnyNode) => arg?.type === "Literal" && typeof arg.value === "number")
  ) {
    const removed =
      args.length === 0
        ? []
        : args.length === 1
          ? elements.splice(args[0].value)
          : elements.splice(args[0].value, args[1].value, ...args.slice(2));
    result = { type: "ArrayExpression", elements: removed };
  } else {
    elements.splice(0, elements.length, { type: "SpreadElement", argument: {} });
    result = {};
  }
  const stored = new Map(elements.map((element, index) => [String(index), element]));
  stored.set("length", { type: "Literal", value: elements.length });
  if (method === "sort" && elements.length > 1) stored.set("__doctorUnknownOrder", true);
  state.properties.set(array, stored);
  state.returned.set(node, result);
  return true;
}

function visitArrayIteration(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
  method: AnyNode,
  array: AnyNode,
): boolean | undefined {
  const elements: AnyNode[] = [];
  let knownSelection = true;
  let accumulator = identity(state, node.arguments[1], frame.environment);
  let hasAccumulator = node.arguments.length > 1;
  const searching = ["find", "findIndex", "findLast", "findLastIndex"].includes(method!);
  let selected: AnyNode = {
    type: "Literal",
    value: method?.endsWith("Index") ? -1 : undefined,
  };
  const reducing = method === "reduce" || method === "reduceRight";
  const entries = [...expand(state, arrayElements(state, array), frame.environment).entries()];
  if (["reduceRight", "findLast", "findLastIndex"].includes(method!)) entries.reverse();
  let optionalTail: Snapshot | undefined;
  for (const [index] of entries) {
    const current = arrayElements(state, array);
    const element = current.some((item) => item?.type === "SpreadElement")
      ? expand(state, current, frame.environment)[index]
      : current[index];
    if ((!element && !searching) || element?.type === "SpreadElement") continue;
    if (reducing && !hasAccumulator) {
      accumulator = identity(state, element, frame.environment);
      hasAccumulator = true;
      continue;
    }
    const call = {
      type: "CallExpression",
      callee: identity(state, node.arguments[0], frame.environment),
      arguments: [
        identity(state, element ?? undefined, frame.environment),
        { type: "Literal", value: index },
        array,
      ],
    };
    if (reducing) call.arguments.unshift(accumulator);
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
    if (["some", "every", "find", "findIndex", "findLast", "findLastIndex"].includes(method!)) {
      const known = result?.type === "Literal" || state.promises.has(result);
      const truthy = state.promises.has(result) || Boolean(result?.value);
      if (known && (method === "every" ? !truthy : truthy)) {
        if (searching)
          selected = optionalTail
            ? {}
            : method?.endsWith("Index")
              ? { type: "Literal", value: index }
              : identity(state, element, frame.environment);
        break;
      }
      if (!known) {
        if (optionalTail) merge(state, frame, optionalTail, snapshot(state, frame));
        optionalTail = snapshot(state, frame);
      }
    }
    if (method === "filter") {
      if (result?.type === "Literal") {
        if (result.value) elements.push(identity(state, element, frame.environment));
      } else knownSelection = false;
    } else if (method === "flatMap" && result?.type === "ArrayExpression") {
      elements.push(...arrayElements(state, result).filter((element) => element != null));
    } else elements.push(result);
  }
  if (optionalTail) merge(state, frame, optionalTail, snapshot(state, frame));
  if (searching) state.returned.set(node, optionalTail ? {} : selected);
  if (reducing) state.returned.set(node, accumulator);
  if (method === "map" || method === "flatMap" || (method === "filter" && knownSelection))
    state.returned.set(node, { type: "ArrayExpression", elements });
  return true;
}
