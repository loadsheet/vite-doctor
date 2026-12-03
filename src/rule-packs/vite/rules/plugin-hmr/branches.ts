import type { AnyNode } from "../shared.js";
import { walk } from "./control-flow.js";
import { unwrapResourceExpression } from "./scope.js";
import type { EvaluationFrame, InterpreterState, Snapshot } from "./state.js";
import { arrayElements, identity } from "./values.js";

export function snapshot(state: InterpreterState, frame: EvaluationFrame) {
  return {
    path: new Map(state.currentPath),
    disposers: [...state.disposers],
    cleaned: new Set(state.cleaned),
    values: new Map(frame.environment),
    properties: new Map([...state.properties].map(([key, entries]) => [key, new Map(entries)])),
  };
}

export function restore(state: InterpreterState, frame: EvaluationFrame, checkpoint: Snapshot) {
  state.disposers = [...checkpoint.disposers];
  state.cleaned.clear();
  for (const value of checkpoint.cleaned) state.cleaned.add(value);
  frame.environment.clear();
  for (const [key, value] of checkpoint.values) frame.environment.set(key, value);
  state.properties.clear();
  for (const [key, entries] of checkpoint.properties) state.properties.set(key, new Map(entries));
}

export function merge(
  state: InterpreterState,
  frame: EvaluationFrame,
  left: Snapshot,
  right: Snapshot,
) {
  restore(state, frame, left);
  state.disposers = [...new Set([...left.disposers, ...right.disposers])];
  const absent = (value: AnyNode, checkpoint: Snapshot) =>
    [...(state.resourcePaths.get(value) ?? [])].some(
      ([condition, side]) =>
        checkpoint.path.has(condition) && checkpoint.path.get(condition) !== side,
    );
  for (const value of new Set([...left.cleaned, ...right.cleaned])) {
    if (
      (left.cleaned.has(value) || absent(value, left)) &&
      (right.cleaned.has(value) || absent(value, right))
    )
      state.cleaned.add(value);
    else state.cleaned.delete(value);
  }
  const mergedObjects = new Map<AnyNode, Map<AnyNode, AnyNode>>();
  const mergeValue = (a: AnyNode, b: AnyNode): AnyNode => {
    if (a === b) return a;
    if (a?.type === "ArrayExpression" && b?.type === "ArrayExpression") {
      const previous = mergedObjects.get(a)?.get(b);
      if (previous) return previous;
      const value = { type: "ArrayExpression", elements: [] as AnyNode[] };
      if (!mergedObjects.has(a)) mergedObjects.set(a, new Map());
      mergedObjects.get(a)!.set(b, value);
      state.arrayChoices.set(value, [
        ...(state.arrayChoices.get(a) ?? [
          {
            array: {
              type: "ArrayExpression",
              elements: arrayElements(state, a, left.properties).map((item) =>
                identity(state, item, left.values),
              ),
            },
            path: left.path,
          },
        ]),
        ...(state.arrayChoices.get(b) ?? [
          {
            array: {
              type: "ArrayExpression",
              elements: arrayElements(state, b, right.properties).map((item) =>
                identity(state, item, right.values),
              ),
            },
            path: right.path,
          },
        ]),
      ]);
      const first = arrayElements(state, a, left.properties);
      const second = arrayElements(state, b, right.properties);
      for (let index = 0; index < Math.max(first.length, second.length); index++)
        value.elements.push(
          mergeValue(
            identity(state, first[index], left.values),
            identity(state, second[index], right.values),
          ),
        );
      return value;
    }
    if (a?.type === "ObjectExpression" && b?.type === "ObjectExpression") {
      const previous = mergedObjects.get(a)?.get(b);
      if (previous) return previous;
      const value = { type: "ObjectExpression", properties: [] as AnyNode[] };
      if (!mergedObjects.has(a)) mergedObjects.set(a, new Map());
      mergedObjects.get(a)!.set(b, value);
      const readMembers = (object: AnyNode, checkpoint: Snapshot) => {
        const entries = new Map<string, AnyNode>();
        for (const property of object.properties) {
          if (property.type !== "Property" || property.computed || property.kind !== "init")
            continue;
          entries.set(
            String(property.key.name ?? property.key.value),
            identity(state, property.value, checkpoint.values),
          );
        }
        for (const [key, member] of checkpoint.properties.get(object) ?? [])
          entries.set(key, member);
        return entries;
      };
      const first = readMembers(a, left);
      const second = readMembers(b, right);
      for (const key of new Set([...first.keys(), ...second.keys()])) {
        value.properties.push({
          type: "Property",
          kind: "init",
          computed: false,
          key: { type: "Literal", value: key },
          value: mergeValue(first.get(key), second.get(key)),
        });
      }
      return value;
    }
    const value = {};
    state.callbackChoices.set(
      value,
      [a, b].flatMap((choice) => state.callbackChoices.get(choice) ?? [choice]),
    );
    const handles = [a, b]
      .flatMap((choice) => state.alternatives.get(choice) ?? [choice])
      .filter((choice) => state.resources.some((resource) => resource.value === choice));
    if (
      handles.length &&
      handles.every((handle) =>
        [left, right].every(
          (checkpoint, index) =>
            (state.alternatives.get([a, b][index]) ?? [[a, b][index]]).includes(handle) ||
            absent(handle, checkpoint),
        ),
      )
    )
      state.alternatives.set(value, handles);
    return value;
  };
  for (const key of new Set([...left.values.keys(), ...right.values.keys()])) {
    if (!left.values.has(key)) frame.environment.set(key, right.values.get(key));
    else if (right.values.has(key))
      frame.environment.set(key, mergeValue(left.values.get(key), right.values.get(key)));
  }
  for (const object of new Set([...left.properties.keys(), ...right.properties.keys()])) {
    const a = left.properties.get(object) ?? new Map();
    const b = right.properties.get(object) ?? new Map();
    if (!state.properties.has(object)) state.properties.set(object, new Map());
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      state.properties.get(object)!.set(key, mergeValue(a.get(key), b.get(key)));
    }
  }
}

export function branch(
  state: InterpreterState,
  frame: EvaluationFrame,
  left: AnyNode,
  right: AnyNode,
  expression?: AnyNode,
  includeAbrupt = false,
  catches = false,
  condition?: AnyNode,
): boolean {
  const resourceStart = state.resources.length;
  const before = snapshot(state, frame);
  const parentPath = state.currentPath;
  let inverted = false;
  condition = unwrapResourceExpression(condition);
  while (condition?.type === "UnaryExpression" && condition.operator === "!") {
    inverted = !inverted;
    condition = unwrapResourceExpression(condition.argument);
  }
  const conditionValue = ["Identifier", "MemberExpression"].includes(condition?.type)
    ? identity(state, condition, frame.environment)
    : undefined;
  if (conditionValue !== undefined && !state.conditions.has(conditionValue))
    state.conditions.set(conditionValue, {});
  const choice = state.conditions.get(conditionValue) ?? {};
  if (parentPath.has(choice)) {
    const selected = parentPath.get(choice) === !inverted ? left : right;
    const continues = walk(state, frame, selected);
    if (expression) state.returned.set(expression, identity(state, selected, frame.environment));
    return continues;
  }
  const selectPath = (side: boolean) => {
    if (includeAbrupt) return;
    state.currentPath = new Map(parentPath).set(choice, side);
    if (frame.module)
      state.disposers = state.disposers.map((disposer) => ({
        callback: disposer.callback,
        path: new Map(disposer.path).set(choice, side),
      }));
  };
  selectPath(!inverted);
  const firstExit = frame.exits.length;
  const beforeAbrupt = frame.abrupt;
  const leftContinues = walk(state, frame, left);
  const leftExits = frame.exits.slice(firstExit);
  const leftAbrupt = frame.abrupt;
  frame.abrupt = beforeAbrupt;
  const leftValue = identity(state, left, frame.environment);
  const afterLeft = snapshot(state, frame);
  restore(state, frame, before);
  if (catches) {
    const throws = leftExits.filter((exit) => frame.thrownExits.has(exit));
    if (!throws.length) {
      restore(state, frame, afterLeft);
      state.currentPath = parentPath;
      frame.abrupt ||= leftAbrupt;
      return leftContinues;
    }
    restore(state, frame, frame.throwStates.get(throws[0])!);
    for (const exit of throws.slice(1))
      merge(state, frame, snapshot(state, frame), frame.throwStates.get(exit)!);
  }
  selectPath(inverted);
  const rightContinues = walk(state, frame, right);
  frame.abrupt ||=
    leftAbrupt && (!catches || leftExits.some((exit) => !frame.thrownExits.has(exit)));
  const rightValue = identity(state, right, frame.environment);
  const afterRight = snapshot(state, frame);
  const arrayExpression =
    expression && leftValue?.type === "ArrayExpression" && rightValue?.type === "ArrayExpression";
  if (arrayExpression) {
    afterLeft.values.set(expression, leftValue);
    afterRight.values.set(expression, rightValue);
  }
  state.currentPath = parentPath;
  if (expression && leftContinues && rightContinues) {
    const choices = [leftValue, rightValue].flatMap(
      (value) => state.alternatives.get(value) ?? [value],
    );
    const callbacksValue = {};
    state.callbackChoices.set(
      callbacksValue,
      [leftValue, rightValue].flatMap((value) => state.callbackChoices.get(value) ?? [value]),
    );
    state.returned.set(expression, callbacksValue);
    const created = new Set(state.resources.slice(resourceStart).map((resource) => resource.value));
    if (choices.some((value) => created.has(value))) {
      const value = {};
      state.alternatives.set(value, choices);
      state.returned.set(expression, value);
    }
  }
  const caughtThrowOnly =
    catches &&
    !leftContinues &&
    leftExits.length > 0 &&
    leftExits.every((exit) => frame.thrownExits.has(exit));
  if (catches) {
    for (const exit of leftExits) {
      if (frame.thrownExits.has(exit)) frame.exits.splice(frame.exits.indexOf(exit), 1);
    }
  }
  if (caughtThrowOnly) restore(state, frame, afterRight);
  else if (includeAbrupt || (leftContinues && rightContinues))
    merge(state, frame, afterLeft, afterRight);
  else if (leftContinues) restore(state, frame, afterLeft);
  if (arrayExpression) {
    state.returned.set(expression, frame.environment.get(expression));
    frame.environment.delete(expression);
  }
  if (leftContinues !== rightContinues)
    state.currentPath = new Map(leftContinues ? afterLeft.path : afterRight.path);
  return leftContinues || rightContinues;
}
