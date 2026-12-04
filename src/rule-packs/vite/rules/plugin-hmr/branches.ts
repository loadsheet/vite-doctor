import { isNodeOf, type Node, type NodeOf } from "../../../../core/ast.js";
import { interpretNode } from "./control-flow.js";
import { unwrapResourceExpression } from "./scope.js";
import type { EvaluationFrame, InterpreterState, Snapshot, Value } from "./state.js";
import {
  arrayExpression,
  initProperty,
  objectExpression,
  opaque,
  pushElement,
} from "./synthetic.js";
import { arrayElements, identity } from "./values.js";

export function snapshot(state: InterpreterState, frame: EvaluationFrame): Snapshot {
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
  const absent = (value: Value, checkpoint: Snapshot) =>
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
  const mergedObjects = new Map<Node, Map<Node, Node>>();
  const remember = (a: Node, b: Node, value: Node) => {
    const merged = mergedObjects.get(a) ?? new Map<Node, Node>();
    merged.set(b, value);
    mergedObjects.set(a, merged);
  };
  const mergeValue = (a: Value, b: Value): Value => {
    if (a === b) return a;
    if (isNodeOf(a, "ArrayExpression") && isNodeOf(b, "ArrayExpression")) {
      const previous = mergedObjects.get(a)?.get(b);
      if (previous) return previous;
      const value = arrayExpression([]);
      remember(a, b, value);
      state.arrayChoices.set(value, [
        ...(state.arrayChoices.get(a) ?? [
          {
            array: arrayExpression(
              arrayElements(state, a, left.properties).map((item) =>
                identity(state, item, left.values),
              ),
            ),
            path: left.path,
          },
        ]),
        ...(state.arrayChoices.get(b) ?? [
          {
            array: arrayExpression(
              arrayElements(state, b, right.properties).map((item) =>
                identity(state, item, right.values),
              ),
            ),
            path: right.path,
          },
        ]),
      ]);
      const first = arrayElements(state, a, left.properties);
      const second = arrayElements(state, b, right.properties);
      for (let index = 0; index < Math.max(first.length, second.length); index++)
        pushElement(
          value,
          mergeValue(
            identity(state, first[index], left.values),
            identity(state, second[index], right.values),
          ),
        );
      return value;
    }
    if (isNodeOf(a, "ObjectExpression") && isNodeOf(b, "ObjectExpression")) {
      const previous = mergedObjects.get(a)?.get(b);
      if (previous) return previous;
      const value = objectExpression([]);
      remember(a, b, value);
      const readMembers = (object: NodeOf<"ObjectExpression">, checkpoint: Snapshot) => {
        const entries = new Map<string, Value>();
        for (const property of object.properties) {
          if (property.type !== "Property" || property.computed || property.kind !== "init")
            continue;
          const key = property.key;
          // A key that is not computed is an identifier or a literal.
          if (isNodeOf(key, "Identifier"))
            entries.set(key.name, identity(state, property.value, checkpoint.values));
          else if (isNodeOf(key, "Literal"))
            entries.set(String(key.value), identity(state, property.value, checkpoint.values));
        }
        for (const [key, member] of checkpoint.properties.get(object) ?? [])
          entries.set(key, member);
        return entries;
      };
      const first = readMembers(a, left);
      const second = readMembers(b, right);
      for (const key of new Set([...first.keys(), ...second.keys()])) {
        value.properties.push(initProperty(key, mergeValue(first.get(key), second.get(key))));
      }
      return value;
    }
    const value = opaque();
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
    const a = left.properties.get(object) ?? new Map<string, Value>();
    const b = right.properties.get(object) ?? new Map<string, Value>();
    const merged = state.properties.get(object) ?? new Map<string, Value>();
    state.properties.set(object, merged);
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      merged.set(key, mergeValue(a.get(key), b.get(key)));
    }
  }
}

export function branch(
  state: InterpreterState,
  frame: EvaluationFrame,
  left: Node | null,
  right: Node | null,
  expression?: Node,
  includeAbrupt = false,
  catches = false,
  condition?: Node,
): boolean {
  const resourceStart = state.resources.length;
  const before = snapshot(state, frame);
  const parentPath = state.currentPath;
  let inverted = false;
  let unwrapped = unwrapResourceExpression(condition);
  while (isNodeOf(unwrapped, "UnaryExpression") && unwrapped.operator === "!") {
    inverted = !inverted;
    unwrapped = unwrapResourceExpression(unwrapped.argument);
  }
  const conditionValue =
    isNodeOf(unwrapped, "Identifier") || isNodeOf(unwrapped, "MemberExpression")
      ? identity(state, unwrapped, frame.environment)
      : undefined;
  if (conditionValue !== undefined && !state.conditions.has(conditionValue))
    state.conditions.set(conditionValue, {});
  const choice = state.conditions.get(conditionValue) ?? {};
  if (parentPath.has(choice)) {
    const selected = parentPath.get(choice) === !inverted ? left : right;
    const continues = interpretNode(state, frame, selected);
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
  const leftContinues = interpretNode(state, frame, left);
  const leftExits = frame.exits.slice(firstExit);
  const leftAbrupt = frame.abrupt;
  frame.abrupt = beforeAbrupt;
  const leftValue = identity(state, left, frame.environment);
  const afterLeft = snapshot(state, frame);
  restore(state, frame, before);
  if (catches) {
    const throws = leftExits.filter((exit) => frame.thrownExits.has(exit));
    const firstThrow = throws.at(0);
    if (!firstThrow) {
      restore(state, frame, afterLeft);
      state.currentPath = parentPath;
      frame.abrupt ||= leftAbrupt;
      return leftContinues;
    }
    restore(state, frame, stateAtThrow(frame, firstThrow));
    for (const exit of throws.slice(1))
      merge(state, frame, snapshot(state, frame), stateAtThrow(frame, exit));
  }
  selectPath(inverted);
  const rightContinues = interpretNode(state, frame, right);
  frame.abrupt ||=
    leftAbrupt && (!catches || leftExits.some((exit) => !frame.thrownExits.has(exit)));
  const rightValue = identity(state, right, frame.environment);
  const afterRight = snapshot(state, frame);
  const arrays =
    expression && isNodeOf(leftValue, "ArrayExpression") && isNodeOf(rightValue, "ArrayExpression");
  if (arrays) {
    afterLeft.values.set(expression, leftValue);
    afterRight.values.set(expression, rightValue);
  }
  state.currentPath = parentPath;
  if (expression && leftContinues && rightContinues) {
    const choices = [leftValue, rightValue].flatMap(
      (value) => state.alternatives.get(value) ?? [value],
    );
    const callbacksValue = opaque();
    state.callbackChoices.set(
      callbacksValue,
      [leftValue, rightValue].flatMap((value) => state.callbackChoices.get(value) ?? [value]),
    );
    state.returned.set(expression, callbacksValue);
    const created = new Set(state.resources.slice(resourceStart).map((resource) => resource.value));
    if (choices.some((value) => created.has(value))) {
      const value = opaque();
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
  if (arrays) {
    state.returned.set(expression, frame.environment.get(expression));
    frame.environment.delete(expression);
  }
  if (leftContinues !== rightContinues)
    state.currentPath = new Map(leftContinues ? afterLeft.path : afterRight.path);
  return leftContinues || rightContinues;
}

/** The state recorded when `exit` threw: `thrownExits` and `throwStates` are always set together. */
function stateAtThrow(frame: EvaluationFrame, exit: Set<Value>): Snapshot {
  // Invariant above; every writer of `thrownExits` also writes `throwStates`.
  return frame.throwStates.get(exit)!;
}

/** Marks that the code being evaluated can throw here, so the enclosing `try` sees this exit. */
export function recordThrow(state: InterpreterState, frame: EvaluationFrame): void {
  const exit = new Set(state.cleaned);
  frame.abrupt = true;
  frame.exits.push(exit);
  frame.thrownExits.add(exit);
  frame.throwStates.set(exit, snapshot(state, frame));
}
