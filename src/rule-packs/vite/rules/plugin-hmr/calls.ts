import { type AnyNode, memberPath } from "../shared.js";
import { snapshot } from "./branches.js";
import { visitArrayCall } from "./collections.js";
import { bindResource, inspect, inspectEvaluatedCall } from "./evaluate.js";
import { visitEventListenerCall } from "./listeners.js";
import { visitPromiseCombinator, visitPromiseReaction } from "./promises.js";
import { unwrapResourceExpression } from "./scope.js";
import { type EvaluationFrame, type InterpreterState, UNHANDLED } from "./state.js";
import {
  arrayElements,
  effectiveProperties,
  expand,
  identity,
  knownTruthyResource,
  propertyKey,
} from "./values.js";

export function visit(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
  receiver?: AnyNode,
): boolean | undefined {
  if (node.type === "CallExpression") {
    const result = visitCallForwarding(state, frame, node, receiver);
    if (result !== UNHANDLED) return result;
  }
  if (node.type === "AssignmentExpression" && node.left.type === "MemberExpression") {
    const result = visitMemberAssignment(state, frame, node);
    if (result !== UNHANDLED) return result;
  }
  if (node.type === "UnaryExpression" && node.operator === "delete") {
    const target = node.argument;
    if (target?.type === "MemberExpression") {
      const key = propertyKey(state, target, frame.environment);
      if (key !== undefined) {
        const object = identity(state, target.object, frame.environment);
        if (!state.properties.has(object)) state.properties.set(object, new Map());
        state.properties.get(object)!.set(key, undefined);
      }
    }
  }
  const handle =
    node.type === "VariableDeclarator"
      ? node.id
      : node.type === "AssignmentExpression"
        ? node.left
        : null;
  if (handle && ["ObjectPattern", "ArrayPattern"].includes(handle.type)) {
    if (
      !bindResource(
        state,
        handle,
        identity(state, node.init ?? node.right, frame.environment),
        frame.environment,
        frame.module,
      )
    ) {
      frame.abrupt = true;
      frame.exits.push(new Set(state.cleaned));
      frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
      frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
      return false;
    }
  }
  if (handle?.type === "Identifier") {
    const binding = state.resolve(handle);
    const init = unwrapResourceExpression(
      node.type === "VariableDeclarator" ? node.init : node.right,
    );
    if (init) {
      const value = identity(state, init, frame.environment);
      frame.environment.set(binding, value);
      if (init.type === "FunctionExpression") state.callbacks.set(value, init);
    } else if (node.type === "VariableDeclarator" && !frame.environment.has(binding)) {
      frame.environment.set(binding, undefined);
    }
  }
  visitResourceCreation(state, frame, node);
  if (node.type !== "CallExpression") return;
  return visitCallExpression(state, frame, node, receiver);
}

function visitCallExpression(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
  receiver: AnyNode,
): boolean | undefined {
  const calleeValue = identity(state, node.callee, frame.environment);
  const calleeGlobal = identity(
    state,
    calleeValue?.object ?? node.callee?.object,
    frame.environment,
  );
  const globalAlias = ["window", "globalThis", "self"].includes(calleeGlobal);
  const callee = globalAlias
    ? `window.${propertyKey(state, calleeValue) ?? propertyKey(state, node.callee)}`
    : typeof calleeValue === "string"
      ? calleeValue
      : memberPath(node.callee);
  if (frame.module && callee === "import.meta.hot.dispose") {
    const callback = identity(state, node.arguments[0], frame.environment);
    state.disposers = (state.callbackChoices.get(callback) ?? [callback]).map((callback) => ({
      callback,
      path: new Map(state.currentPath),
    }));
    return;
  }
  if (calleeValue === "Boolean") {
    const value = identity(state, node.arguments[0], frame.environment);
    if (
      value === undefined ||
      value?.type === "Literal" ||
      value?.type === "ArrayExpression" ||
      value?.type === "ObjectExpression" ||
      state.promises.has(value) ||
      knownTruthyResource(state, value)
    )
      state.returned.set(node, {
        type: "Literal",
        value: value?.type === "Literal" ? Boolean(value.value) : value !== undefined,
      });
    return true;
  }
  const method =
    node.callee.type === "Identifier" ? node.callee.name : propertyKey(state, node.callee);
  const replacedMethod =
    node.callee.type === "MemberExpression" &&
    state.properties.get(identity(state, node.callee.object, frame.environment))?.has(method!);
  if (
    method === "assign" &&
    node.callee.type === "MemberExpression" &&
    identity(state, node.callee.object, frame.environment) === "Object" &&
    !replacedMethod
  ) {
    return visitObjectAssign(state, frame, node);
  }
  if (
    ["resolve", "reject", "all", "allSettled", "race", "any"].includes(method!) &&
    node.callee.type === "MemberExpression" &&
    identity(state, node.callee.object, frame.environment) === "Promise" &&
    !replacedMethod
  ) {
    return visitPromiseCombinator(state, frame, node, method);
  }
  if (
    node.type === "CallExpression" &&
    identity(state, node.callee, frame.environment) === "fetch"
  ) {
    const promise = {};
    state.promiseCompletions.set(promise, { normal: true, abrupt: true });
    state.pendingFetchPromises.add(promise);
    state.returned.set(node, promise);
    return true;
  }
  if (
    (method === "then" || method === "catch" || method === "finally") &&
    node.callee.type === "MemberExpression" &&
    !replacedMethod &&
    state.promiseCompletions.has(identity(state, node.callee.object, frame.environment))
  ) {
    return visitPromiseReaction(state, frame, node, method);
  }
  if (
    method === "from" &&
    node.callee.type === "MemberExpression" &&
    identity(state, node.callee.object, frame.environment) === "Array" &&
    !replacedMethod
  ) {
    const result = visitArrayFrom(state, frame, node);
    if (result !== UNHANDLED) return result;
  }
  if (
    (method === "addEventListener" || method === "removeEventListener") &&
    !(node.callee.type === "Identifier" && state.resolve(node.callee))
  ) {
    const result = visitEventListenerCall(state, frame, node, method, replacedMethod);
    if (result !== UNHANDLED) return result;
  }
  if (method === "abort" && !replacedMethod) {
    const controller = identity(state, node.callee.object, frame.environment);
    state.abortedControllers.set(controller, [
      ...(state.abortedControllers.get(controller) ?? []),
      new Map(state.currentPath),
    ]);
    for (const listener of state.listeners) {
      if (listener.controller && listener.controller === controller)
        state.cleaned.add(listener.value);
    }
  }
  visitResourceCleanup(state, frame, node, calleeValue, globalAlias, callee, replacedMethod);
  const result = visitArrayCall(state, frame, node, receiver, method, replacedMethod);
  if (result !== UNHANDLED) return result;
  const completion =
    node.callee.type === "Super"
      ? (state.superConstructors.get(frame.environment.get(state.thisBinding))?.(
          node.arguments.map((arg: AnyNode) => identity(state, arg, frame.environment)),
        ) ?? { normal: true, abrupt: false })
      : inspectEvaluatedCall(
          state,
          node.callee,
          node.arguments,
          frame.environment,
          frame.module,
          receiver,
        );
  if (completion.value) {
    state.returned.set(node, completion.value);
    if (node.callee.type === "Super") frame.environment.set(state.thisBinding, completion.value);
  }
  if (completion.abrupt) {
    frame.abrupt = true;
    frame.exits.push(new Set(state.cleaned));
    frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
    frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
  }
  return completion.normal;
}

function visitArrayFrom(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
): boolean | undefined | typeof UNHANDLED {
  const input = identity(state, node.arguments[0], frame.environment);
  if (input?.type === "ArrayExpression") {
    const elements = expand(state, arrayElements(state, input), frame.environment);
    if (node.arguments[1]) {
      const mapped: AnyNode[] = [];
      for (const [index, element] of elements.entries()) {
        const call = {
          type: "CallExpression",
          callee: identity(state, node.arguments[1], frame.environment),
          arguments: [
            identity(state, element, frame.environment),
            { type: "Literal", value: index },
          ],
        };
        if (
          visit(state, frame, call, identity(state, node.arguments[2], frame.environment)) === false
        )
          return false;
        mapped.push(state.returned.get(call));
      }
      state.returned.set(node, { type: "ArrayExpression", elements: mapped });
    } else state.returned.set(node, { type: "ArrayExpression", elements });
    return true;
  }
  return UNHANDLED;
}

function visitResourceCleanup(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
  calleeValue: AnyNode,
  globalAlias: boolean,
  callee: string | null,
  replacedMethod: boolean | undefined,
): void {
  for (const resource of state.resources) {
    if (resource.kind === "listener") continue;
    const receiver = resource.method ? node.callee.object : node.arguments[0];
    const matches = resource.method
      ? propertyKey(state, node.callee) === resource.cleanup
      : [
          resource.cleanup,
          ...(["interval", "timeout"].includes(resource.kind)
            ? ["clearInterval", "clearTimeout"].flatMap((name) => [
                name,
                `window.${name}`,
                `globalThis.${name}`,
                `self.${name}`,
              ])
            : []),
          `window.${resource.cleanup}`,
          `globalThis.${resource.cleanup}`,
          `self.${resource.cleanup}`,
        ].includes(callee ?? "");
    const global = resource.method ? null : (node.callee.object ?? node.callee);
    if (
      matches &&
      !replacedMethod &&
      (identity(state, receiver, frame.environment) === resource.value ||
        state.alternatives
          .get(identity(state, receiver, frame.environment))
          ?.includes(resource.value)) &&
      (!global || !state.resolve(global) || globalAlias || typeof calleeValue === "string")
    )
      state.cleaned.add(resource.value);
  }
}

function visitCallForwarding(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
  receiver: AnyNode,
): boolean | undefined | typeof UNHANDLED {
  if (
    identity(state, node.callee, frame.environment) === "queueMicrotask" &&
    node.arguments[0] &&
    (node.callee.type !== "Identifier" || !state.resolve(node.callee))
  ) {
    state.microtasks.push({
      callback: identity(state, node.arguments[0], frame.environment),
      environment: frame.environment,
    });
    return true;
  }
  if (node.arguments.some((argument: AnyNode) => argument?.type === "SpreadElement")) {
    const expanded = expand(state, node.arguments, frame.environment);
    if (!expanded.some((argument: AnyNode) => argument?.type === "SpreadElement")) {
      const call = { ...node, arguments: expanded };
      const normal = visit(state, frame, call, receiver);
      state.returned.set(node, state.returned.get(call));
      return normal;
    }
  }
  const target = identity(state, node.callee, frame.environment);
  if (state.promiseSettlers.has(target)) {
    state.promiseSettlers.get(target)!(identity(state, node.arguments[0], frame.environment));
    return true;
  }
  if (
    target?.type === "MemberExpression" &&
    ["call", "apply"].includes(propertyKey(state, target)!)
  ) {
    const args = node.arguments.map((argument: AnyNode) =>
      identity(state, argument, frame.environment),
    );
    const forwarded = args[1];
    if (
      propertyKey(state, target) === "apply" &&
      forwarded !== undefined &&
      forwarded?.type !== "ArrayExpression" &&
      !(forwarded?.type === "Literal" && forwarded.value == null)
    )
      return true;
    const call = {
      type: "CallExpression",
      callee: target.object,
      arguments:
        propertyKey(state, target) === "call"
          ? args.slice(1)
          : forwarded?.type === "ArrayExpression"
            ? arrayElements(state, forwarded)
            : [],
    };
    const continues = visit(state, frame, call, args[0]);
    if (state.returned.has(call)) state.returned.set(node, state.returned.get(call));
    return continues;
  }
  return UNHANDLED;
}

function visitMemberAssignment(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
): boolean | undefined | typeof UNHANDLED {
  const key = propertyKey(state, node.left, frame.environment);
  if (key !== undefined) {
    const object = identity(state, node.left.object, frame.environment);
    const descriptor = effectiveProperties(state, object, frame.environment).get(key);
    const classSetter = state.classSetters.get(object)?.get(key);
    if (classSetter && !state.properties.get(object)?.has(key)) {
      const completion = inspect(
        state,
        classSetter,
        [node.right],
        frame.environment,
        frame.module,
        object,
      );
      if (completion.abrupt) {
        frame.abrupt = true;
        frame.exits.push(new Set(state.cleaned));
        frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
        frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
      }
      return completion.normal;
    }
    if (
      descriptor?.accessor &&
      descriptor.property.kind === "set" &&
      !state.properties.get(object)?.has(key)
    ) {
      const completion = inspect(
        state,
        descriptor.property.value,
        [node.right],
        frame.environment,
        frame.module,
        descriptor.receiver,
      );
      if (completion.abrupt) {
        frame.abrupt = true;
        frame.exits.push(new Set(state.cleaned));
        frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
        frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
      }
      return completion.normal;
    }
    if (!state.properties.has(object)) state.properties.set(object, new Map());
    state.properties
      .get(object)!
      .set(key, node.operator === "=" ? identity(state, node.right, frame.environment) : node);
  }
  return UNHANDLED;
}

function visitResourceCreation(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
): void {
  const path = memberPath(node.callee);
  const target = identity(state, node.callee, frame.environment);
  const callees = (state.callbackChoices.get(target) ?? [target]).map((choice) => {
    const global = identity(state, choice?.object ?? node.callee?.object, frame.environment);
    return typeof choice === "string"
      ? choice
      : ["window", "globalThis", "self"].includes(global)
        ? propertyKey(state, choice)
        : undefined;
  });
  const kinds = new Set(
    callees.map((callee) =>
      node.type === "CallExpression" && callee === "setInterval"
        ? "interval"
        : node.type === "CallExpression" && callee === "setTimeout"
          ? "timeout"
          : node.type === "NewExpression" && ["WebSocket", "EventSource"].includes(callee ?? "")
            ? callee!
            : node.type === "CallExpression" && path?.endsWith(".subscribe")
              ? "subscription"
              : null,
    ),
  );
  const created = [];
  for (const kind of kinds) {
    if (!kind) continue;
    const value = {};
    created.push(value);
    if (state.loopDepth) state.repeated.add(value);
    state.resourcePaths.set(value, new Map(state.currentPath));
    state.resources.push({
      value,
      kind,
      cleanup:
        kind === "interval"
          ? "clearInterval"
          : kind === "timeout"
            ? "clearTimeout"
            : kind === "subscription"
              ? "unsubscribe"
              : "close",
      method: !["interval", "timeout"].includes(kind),
    });
  }
  if (created.length === 1) state.returned.set(node, created[0]);
  else if (created.length) {
    const value = {};
    state.alternatives.set(value, created);
    state.returned.set(node, value);
  }
  if (frame.module && kinds.has("subscription") && node.arguments[0])
    state.subscriptions.push({
      callback: identity(state, node.arguments[0], frame.environment),
      environment: frame.environment,
    });
  if (
    (frame.module || state.timerSimulationDepth === 1) &&
    (kinds.has("timeout") || kinds.has("interval")) &&
    node.arguments[0]
  ) {
    const callback = identity(state, node.arguments[0], frame.environment);
    if (
      state.lexicalEnvironments.has(callback) ||
      state.callbacks.has(callback) ||
      ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(
        callback?.type,
      )
    ) {
      const timeout = created[0];
      if (timeout)
        state.pendingTimeouts.push({
          timeout,
          callback,
          args: node.arguments
            .slice(2)
            .map((argument: AnyNode) => identity(state, argument, frame.environment)),
          environment: frame.environment,
          delay: identity(state, node.arguments[1], frame.environment),
        });
    }
  }
}

function visitObjectAssign(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
): boolean | undefined {
  const target = identity(state, node.arguments[0], frame.environment);
  for (const argument of node.arguments.slice(1)) {
    const source = identity(state, argument, frame.environment);
    const descriptors = effectiveProperties(state, source, frame.environment);
    for (const key of new Set([
      ...descriptors.keys(),
      ...(state.properties.get(source)?.keys() ?? []),
    ])) {
      const descriptor = descriptors.get(key);
      let value: AnyNode;
      if (
        !state.properties.get(source)?.has(key) &&
        descriptor?.accessor &&
        descriptor.property.kind === "get"
      ) {
        const completion = inspect(
          state,
          descriptor.property.value,
          [],
          frame.environment,
          frame.module,
          descriptor.receiver,
        );
        if (completion.abrupt) {
          frame.abrupt = true;
          frame.exits.push(new Set(state.cleaned));
          frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
          frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
        }
        if (!completion.normal) return false;
        value = completion.value;
      } else if (!state.properties.get(source)?.has(key) && descriptor?.property.kind !== "init")
        continue;
      else
        value = identity(
          state,
          {
            type: "MemberExpression",
            object: source,
            property: { type: "Literal", value: key },
            computed: true,
          },
          frame.environment,
        );
      if (
        visit(state, frame, {
          type: "AssignmentExpression",
          operator: "=",
          left: {
            type: "MemberExpression",
            object: target,
            property: { type: "Literal", value: key },
            computed: true,
          },
          right: value,
        }) === false
      )
        return false;
    }
  }
  state.returned.set(node, target);
  return true;
}
