import type { AnyNode } from "../shared.js";
import { snapshot } from "./branches.js";
import { captureDisposalState, restoreDisposalState } from "./disposal.js";
import { inspect } from "./evaluate.js";
import { drainMicrotasks } from "./promises.js";
import { type EvaluationFrame, type InterpreterState, type Listener, UNHANDLED } from "./state.js";
import { effectiveProperties, identity, propertyKey, receiverIdentity } from "./values.js";

export function fireListener(state: InterpreterState, listener: Listener) {
  if (state.cleaned.has(listener.value)) return;
  const parentPath = state.currentPath;
  state.currentPath = new Map([...parentPath, ...listener.path]);
  const event = {
    type: "ObjectExpression",
    properties: [
      {
        type: "Property",
        key: { type: "Identifier", name: "type" },
        value: { type: "Literal", value: listener.event },
        kind: "init",
        computed: false,
      },
    ],
  };
  const functionListener =
    state.callbacks.has(listener.handler) ||
    state.lexicalEnvironments.has(listener.handler) ||
    ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(
      listener.handler?.type,
    );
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
      : identity(
          state,
          {
            type: "MemberExpression",
            object: listener.handler,
            property: { type: "Identifier", name: "handleEvent" },
            computed: false,
          },
          state.values,
        );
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

export function visitEventListenerCall(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
  method: AnyNode,
  replacedMethod: boolean | undefined,
): boolean | undefined | typeof UNHANDLED {
  const receiver =
    node.callee.type === "Identifier"
      ? (state.resolve(node.callee) ?? "window")
      : receiverIdentity(state, node.callee.object, frame.environment);
  const eventValue = identity(state, node.arguments[0], frame.environment);
  const event =
    eventValue?.type === "TemplateLiteral" && eventValue.expressions.length === 0
      ? eventValue.quasis[0].value.cooked
      : (eventValue?.value ?? eventValue);
  const handler = receiverIdentity(state, node.arguments[1], frame.environment);
  if (method === "addEventListener" && (handler === undefined || handler?.value === null))
    return true;
  const listenerOptions = identity(state, node.arguments[2], frame.environment);
  const captureDescriptor = effectiveProperties(state, listenerOptions, frame.environment).get(
    "capture",
  );
  const captureCompletion =
    captureDescriptor?.accessor &&
    captureDescriptor.property.kind === "get" &&
    !state.properties.get(listenerOptions)?.has("capture")
      ? inspect(
          state,
          captureDescriptor.property.value,
          [],
          frame.environment,
          frame.module,
          captureDescriptor.receiver,
        )
      : undefined;
  if (captureCompletion?.abrupt) {
    frame.abrupt = true;
    frame.exits.push(new Set(state.cleaned));
    frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
    frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
  }
  if (captureCompletion && !captureCompletion.normal) return false;
  const captureValue = !listenerOptions
    ? undefined
    : listenerOptions.type !== "ObjectExpression"
      ? listenerOptions
      : captureCompletion
        ? captureCompletion.value
        : captureDescriptor || state.properties.get(listenerOptions)?.has("capture")
          ? identity(
              state,
              {
                type: "MemberExpression",
                object: listenerOptions,
                property: { type: "Identifier", name: "capture" },
                computed: false,
              },
              frame.environment,
            )
          : undefined;
  const options =
    captureValue?.type === "Literal" ? Boolean(captureValue.value) : (captureValue ?? false);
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
  node: AnyNode,
  receiver: AnyNode,
  event: AnyNode,
  handler: AnyNode,
  listenerOptions: AnyNode,
  options: AnyNode,
): boolean | undefined | typeof UNHANDLED {
  const descriptor = effectiveProperties(state, listenerOptions, frame.environment).get("once");
  const onceCompletion =
    descriptor?.accessor &&
    descriptor.property.kind === "get" &&
    !state.properties.get(listenerOptions)?.has("once")
      ? inspect(
          state,
          descriptor.property.value,
          [],
          frame.environment,
          frame.module,
          descriptor.receiver,
        )
      : undefined;
  if (onceCompletion?.abrupt) {
    frame.abrupt = true;
    frame.exits.push(new Set(state.cleaned));
    frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
    frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
  }
  if (onceCompletion && !onceCompletion.normal) return false;
  const once = onceCompletion
    ? onceCompletion.value
    : identity(
        state,
        {
          type: "MemberExpression",
          object: listenerOptions,
          property: { type: "Identifier", name: "once" },
          computed: false,
        },
        frame.environment,
      );
  const passiveDescriptor = effectiveProperties(state, listenerOptions, frame.environment).get(
    "passive",
  );
  const passiveCompletion =
    passiveDescriptor?.accessor &&
    passiveDescriptor.property.kind === "get" &&
    !state.properties.get(listenerOptions)?.has("passive")
      ? inspect(
          state,
          passiveDescriptor.property.value,
          [],
          frame.environment,
          frame.module,
          passiveDescriptor.receiver,
        )
      : undefined;
  if (passiveCompletion?.abrupt) {
    frame.abrupt = true;
    frame.exits.push(new Set(state.cleaned));
    frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
    frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
  }
  if (passiveCompletion && !passiveCompletion.normal) return false;
  const signalDescriptor = effectiveProperties(state, listenerOptions, frame.environment).get(
    "signal",
  );
  const signalCompletion =
    signalDescriptor?.accessor &&
    signalDescriptor.property.kind === "get" &&
    !state.properties.get(listenerOptions)?.has("signal")
      ? inspect(
          state,
          signalDescriptor.property.value,
          [],
          frame.environment,
          frame.module,
          signalDescriptor.receiver,
        )
      : undefined;
  if (signalCompletion?.abrupt) {
    frame.abrupt = true;
    frame.exits.push(new Set(state.cleaned));
    frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
    frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
  }
  if (signalCompletion && !signalCompletion.normal) return false;
  const signal = signalCompletion
    ? signalCompletion.value
    : identity(
        state,
        {
          type: "MemberExpression",
          object: listenerOptions,
          property: { type: "Identifier", name: "signal" },
          computed: false,
        },
        frame.environment,
      );
  const controller =
    signal?.type === "MemberExpression" && propertyKey(state, signal) === "signal"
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
    once: once?.type === "Literal" && Boolean(once.value),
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
