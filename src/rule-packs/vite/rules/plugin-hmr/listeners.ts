import { type NodeOf, isNode, isNodeOf } from "../../../../core/ast.js";
import { recordThrow } from "./branches.js";
import { captureDisposalState, restoreDisposalState } from "./disposal.js";
import { inspect } from "./evaluate.js";
import { drainMicrotasks } from "./promises.js";
import {
  type EvaluationFrame,
  type EventKey,
  type InterpreterState,
  type Listener,
  UNHANDLED,
  type Value,
} from "./state.js";
import { eventObject, staticMember } from "./synthetic.js";
import { effectiveProperties, identity, memberKeyAt, receiverIdentity } from "./values.js";

function isFunctionValue(value: Value): boolean {
  return (
    isNode(value) &&
    (value.type === "ArrowFunctionExpression" ||
      value.type === "FunctionExpression" ||
      value.type === "FunctionDeclaration")
  );
}

export function fireListener(state: InterpreterState, listener: Listener) {
  if (state.cleaned.has(listener.value)) return;
  const parentPath = state.currentPath;
  state.currentPath = new Map([...parentPath, ...listener.path]);
  const event = eventObject(listener.event);
  const functionListener =
    state.callbacks.has(listener.handler) ||
    state.lexicalEnvironments.has(listener.handler) ||
    isFunctionValue(listener.handler);
  for (let firing = 0; firing < (listener.once ? 1 : 8); firing++) {
    if (state.cleaned.has(listener.value)) break;
    const beforeFiring = captureDisposalState(state);
    state.timerSimulationDepth = 1;
    if (listener.once) state.cleaned.add(listener.value);
    const descriptor = effectiveProperties(state, listener.handler, state.values).get(
      "handleEvent",
    );
    const classGetter = state.classGetters.get(listener.handler)?.get("handleEvent");
    const getter =
      !functionListener && !state.properties.get(listener.handler)?.has("handleEvent")
        ? classGetter
          ? inspect(state, classGetter, [], state.values, false, listener.handler)
          : descriptor?.accessor && descriptor.property.kind === "get"
            ? inspect(
                state,
                descriptor.property.value,
                [],
                state.values,
                false,
                descriptor.receiver,
              )
            : undefined
        : undefined;
    const handler = getter
      ? getter.value
      : identity(state, staticMember(listener.handler, "handleEvent"), state.values);
    if (!getter || getter.normal)
      inspect(
        state,
        functionListener ? listener.handler : handler,
        [event],
        state.values,
        false,
        functionListener ? listener.receiver : listener.handler,
      );
    state.timerSimulationDepth = 0;
    drainMicrotasks(state);
    const afterFiring = captureDisposalState(state);
    state.disposalStates.push(afterFiring);
    if (
      beforeFiring.resources.length === afterFiring.resources.length &&
      beforeFiring.cleaned.size === afterFiring.cleaned.size &&
      beforeFiring.values.size === afterFiring.values.size &&
      [...beforeFiring.values].every(([key, value]) => afterFiring.values.get(key) === value) &&
      [...beforeFiring.cleaned].every((value) => afterFiring.cleaned.has(value))
    )
      break;
    if (
      firing === 7 &&
      !state.cleaned.has(listener.value) &&
      beforeFiring.resources.length === afterFiring.resources.length
    )
      state.truncatedListenerOrders = true;
  }
  state.currentPath = parentPath;
}

export function fireOrders(state: InterpreterState, remaining: Listener[]) {
  if (state.listenerOrderCount++ >= 2048) {
    state.truncatedListenerOrders = true;
    return;
  }
  if (!remaining.length) {
    state.disposalStates.push(captureDisposalState(state));
    return;
  }
  const before = captureDisposalState(state);
  for (const [index, listener] of remaining.entries()) {
    restoreDisposalState(state, before);
    fireListener(state, listener);
    fireOrders(
      state,
      remaining.filter((_, position) => position !== index),
    );
  }
  restoreDisposalState(state, before);
}

/** The event name an `addEventListener` call spells: a string, or the value of another literal. */
function eventKey(value: Value): EventKey {
  if (!isNode(value)) return value;
  if (value.type === "TemplateLiteral" && value.expressions.length === 0)
    return value.quasis[0].value.cooked;
  return value.type === "Literal" ? (value.value ?? value) : value;
}

/** Runs the getter an options object defines for `name`, unless a plain property overrides it. */
function readOptionGetter(
  state: InterpreterState,
  frame: EvaluationFrame,
  options: Value,
  name: string,
) {
  const descriptor = effectiveProperties(state, options, frame.environment).get(name);
  const completion =
    descriptor?.accessor &&
    descriptor.property.kind === "get" &&
    !state.properties.get(options)?.has(name)
      ? inspect(
          state,
          descriptor.property.value,
          [],
          frame.environment,
          frame.module,
          descriptor.receiver,
        )
      : undefined;
  if (completion?.abrupt) recordThrow(state, frame);
  return { descriptor, completion };
}

export function visitEventListenerCall(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"CallExpression">,
  method: "addEventListener" | "removeEventListener",
  replacedMethod: boolean | undefined,
): boolean | typeof UNHANDLED {
  const receiver =
    node.callee.type === "MemberExpression"
      ? receiverIdentity(state, node.callee.object, frame.environment)
      : (state.resolve(node.callee) ?? "window");
  const event = eventKey(identity(state, node.arguments.at(0), frame.environment));
  const handler = receiverIdentity(state, node.arguments.at(1), frame.environment);
  if (
    method === "addEventListener" &&
    (handler === undefined || (isNodeOf(handler, "Literal") && handler.value === null))
  )
    return true;
  const listenerOptions = identity(state, node.arguments.at(2), frame.environment);
  const { descriptor: captureDescriptor, completion: captureCompletion } = readOptionGetter(
    state,
    frame,
    listenerOptions,
    "capture",
  );
  if (captureCompletion && !captureCompletion.normal) return false;
  const captureValue = !listenerOptions
    ? undefined
    : !isNodeOf(listenerOptions, "ObjectExpression")
      ? listenerOptions
      : captureCompletion
        ? captureCompletion.value
        : captureDescriptor || state.properties.get(listenerOptions)?.has("capture")
          ? identity(state, staticMember(listenerOptions, "capture"), frame.environment)
          : undefined;
  const options = isNodeOf(captureValue, "Literal")
    ? Boolean(captureValue.value)
    : (captureValue ?? false);
  if (method === "addEventListener") {
    const result = visitAddEventListener(
      state,
      frame,
      node,
      receiver,
      event,
      handler,
      listenerOptions,
      options,
    );
    if (result !== UNHANDLED) return result;
  }
  if (method === "removeEventListener" && !replacedMethod) {
    for (const listener of state.listeners) {
      if (
        receiver === listener.receiver &&
        event === listener.event &&
        handler &&
        handler === listener.handler &&
        options === listener.capture
      )
        state.cleaned.add(listener.value);
    }
  }
  return UNHANDLED;
}

function visitAddEventListener(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"CallExpression">,
  receiver: Value,
  event: EventKey,
  handler: Value,
  listenerOptions: Value,
  options: Listener["capture"],
): boolean | typeof UNHANDLED {
  const { completion: onceCompletion } = readOptionGetter(state, frame, listenerOptions, "once");
  if (onceCompletion && !onceCompletion.normal) return false;
  const once = onceCompletion
    ? onceCompletion.value
    : identity(state, staticMember(listenerOptions, "once"), frame.environment);
  const { completion: passiveCompletion } = readOptionGetter(
    state,
    frame,
    listenerOptions,
    "passive",
  );
  if (passiveCompletion && !passiveCompletion.normal) return false;
  const { completion: signalCompletion } = readOptionGetter(
    state,
    frame,
    listenerOptions,
    "signal",
  );
  if (signalCompletion && !signalCompletion.normal) return false;
  const signal = signalCompletion
    ? signalCompletion.value
    : identity(state, staticMember(listenerOptions, "signal"), frame.environment);
  const controller =
    isNodeOf(signal, "MemberExpression") && memberKeyAt(state, signal) === "signal"
      ? identity(state, signal.object, frame.environment)
      : undefined;
  if (
    controller &&
    state.abortedControllers
      .get(controller)
      ?.some((path) =>
        [...path].every(([condition, side]) => state.currentPath.get(condition) === side),
      )
  )
    return true;
  state.listeners.push({
    receiver,
    event,
    handler,
    capture: options,
    controller,
    value: node,
    once: isNodeOf(once, "Literal") && Boolean(once.value),
    path: new Map(state.currentPath),
  });
  state.resourcePaths.set(node, new Map(state.currentPath));
  state.resources.push({
    value: node,
    kind: "listener",
    cleanup: "removeEventListener",
    method: true,
  });
  return UNHANDLED;
}
