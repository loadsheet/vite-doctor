import { isNodeOf, type Node, type NodeOf } from "../../../../core/ast.js";
import { memberPath } from "../shared.js";
import { recordThrow } from "./branches.js";
import { visitArrayCall } from "./collections.js";
import { bindResource, inspect, inspectEvaluatedCall } from "./evaluate.js";
import { visitEventListenerCall } from "./listeners.js";
import { visitPromiseCombinator, visitPromiseReaction } from "./promises.js";
import { isFunctionNode, unwrapResourceExpression } from "./scope.js";
import { type EvaluationFrame, type InterpreterState, UNHANDLED, type Value } from "./state.js";
import {
  arrayExpression,
  assignmentExpression,
  callExpression,
  computedMember,
  literal,
  opaque,
  withArguments,
} from "./synthetic.js";
import {
  arrayElements,
  bindingKey,
  effectiveProperties,
  expand,
  identity,
  knownTruthyResource,
  memberKeyAt,
} from "./values.js";

type Call = NodeOf<"CallExpression">;

const GLOBAL_OBJECTS = ["window", "globalThis", "self"];

function isGlobalObject(value: Value): boolean {
  return typeof value === "string" && GLOBAL_OBJECTS.includes(value);
}

/** The object of a member expression, `undefined` for any other value. */
function memberObject(value: Value): Value {
  return isNodeOf(value, "MemberExpression") ? value.object : undefined;
}

/** The properties the interpreter tracks for `object`, created when it has none yet. */
function propertiesOf(state: InterpreterState, object: Value): Map<string, Value> {
  const stored = state.properties.get(object) ?? new Map<string, Value>();
  state.properties.set(object, stored);
  return stored;
}

export function visit(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Node,
  receiver?: Value,
): boolean | undefined {
  if (node.type === "CallExpression") {
    const result = visitCallForwarding(state, frame, node, receiver);
    if (result !== UNHANDLED) return result;
  }
  if (node.type === "AssignmentExpression" && node.left.type === "MemberExpression") {
    const result = visitMemberAssignment(state, frame, node, node.left);
    if (result !== UNHANDLED) return result;
  }
  if (
    node.type === "UnaryExpression" &&
    node.operator === "delete" &&
    node.argument.type === "MemberExpression"
  ) {
    const key = memberKeyAt(state, node.argument, frame.environment);
    if (key !== undefined) {
      const object = identity(state, node.argument.object, frame.environment);
      propertiesOf(state, object).set(key, undefined);
    }
  }
  if (node.type === "VariableDeclarator" || node.type === "AssignmentExpression") {
    const handle = node.type === "VariableDeclarator" ? node.id : node.left;
    const init = node.type === "VariableDeclarator" ? (node.init ?? undefined) : node.right;
    if (handle.type === "ObjectPattern" || handle.type === "ArrayPattern") {
      if (
        !bindResource(
          state,
          handle,
          identity(state, init, frame.environment),
          frame.environment,
          frame.module,
        )
      ) {
        recordThrow(state, frame);
        return false;
      }
    }
    if (handle.type === "Identifier") {
      const binding = bindingKey(state.resolve(handle));
      const unwrapped = unwrapResourceExpression(init);
      if (unwrapped) {
        const value = identity(state, unwrapped, frame.environment);
        frame.environment.set(binding, value);
        if (isNodeOf(unwrapped, "FunctionExpression")) state.callbacks.set(value, unwrapped);
      } else if (node.type === "VariableDeclarator" && !frame.environment.has(binding)) {
        frame.environment.set(binding, undefined);
      }
    }
  }
  if (node.type !== "CallExpression" && node.type !== "NewExpression") return;
  visitResourceCreation(state, frame, node);
  if (node.type !== "CallExpression") return;
  return visitCallExpression(state, frame, node, receiver);
}

function visitCallExpression(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Call,
  receiver: Value,
): boolean | undefined {
  const calleeValue = identity(state, node.callee, frame.environment);
  const calleeGlobal = identity(
    state,
    memberObject(calleeValue) ?? memberObject(node.callee),
    frame.environment,
  );
  const globalAlias = isGlobalObject(calleeGlobal);
  const callee = globalAlias
    ? `window.${memberKeyAt(state, calleeValue) ?? memberKeyAt(state, node.callee)}`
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
      isNodeOf(value, "Literal") ||
      isNodeOf(value, "ArrayExpression") ||
      isNodeOf(value, "ObjectExpression") ||
      state.promises.has(value) ||
      knownTruthyResource(state, value)
    )
      state.returned.set(
        node,
        literal(isNodeOf(value, "Literal") ? Boolean(value.value) : value !== undefined),
      );
    return true;
  }
  const member = node.callee.type === "MemberExpression" ? node.callee : undefined;
  const method =
    node.callee.type === "Identifier" ? node.callee.name : memberKeyAt(state, node.callee);
  const replacedMethod =
    member &&
    method !== undefined &&
    state.properties.get(identity(state, member.object, frame.environment))?.has(method);
  if (
    method === "assign" &&
    member &&
    identity(state, member.object, frame.environment) === "Object" &&
    !replacedMethod
  ) {
    return visitObjectAssign(state, frame, node);
  }
  if (
    (method === "resolve" ||
      method === "reject" ||
      method === "all" ||
      method === "allSettled" ||
      method === "race" ||
      method === "any") &&
    member &&
    identity(state, member.object, frame.environment) === "Promise" &&
    !replacedMethod
  ) {
    return visitPromiseCombinator(state, frame, node, method);
  }
  if (identity(state, node.callee, frame.environment) === "fetch") {
    const promise = opaque();
    state.promiseCompletions.set(promise, { normal: true, abrupt: true });
    state.pendingFetchPromises.add(promise);
    state.returned.set(node, promise);
    return true;
  }
  if (
    (method === "then" || method === "catch" || method === "finally") &&
    member &&
    !replacedMethod &&
    state.promiseCompletions.has(identity(state, member.object, frame.environment))
  ) {
    return visitPromiseReaction(state, frame, node, member, method);
  }
  if (
    method === "from" &&
    member &&
    identity(state, member.object, frame.environment) === "Array" &&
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
    const controller = identity(state, member?.object, frame.environment);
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
          node.arguments.map((arg) => identity(state, arg, frame.environment)),
        ) ?? {
          normal: true,
          abrupt: false,
        })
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
  if (completion.abrupt) recordThrow(state, frame);
  return completion.normal;
}

function visitArrayFrom(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Call,
): boolean | undefined | typeof UNHANDLED {
  const input = identity(state, node.arguments[0], frame.environment);
  if (!isNodeOf(input, "ArrayExpression")) return UNHANDLED;
  const elements = expand(state, arrayElements(state, input), frame.environment);
  const mapper = node.arguments.at(1);
  if (!mapper) {
    state.returned.set(node, arrayExpression(elements));
    return true;
  }
  const mapped: Value[] = [];
  for (const [index, element] of elements.entries()) {
    const call = callExpression(identity(state, mapper, frame.environment), [
      identity(state, element, frame.environment),
      literal(index),
    ]);
    if (visit(state, frame, call, identity(state, node.arguments[2], frame.environment)) === false)
      return false;
    mapped.push(state.returned.get(call));
  }
  state.returned.set(node, arrayExpression(mapped));
  return true;
}

function visitResourceCleanup(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Call,
  calleeValue: Value,
  globalAlias: boolean,
  callee: string | null,
  replacedMethod: boolean | undefined,
): void {
  const object = memberObject(node.callee);
  for (const resource of state.resources) {
    if (resource.kind === "listener") continue;
    const receiver = resource.method ? object : node.arguments[0];
    const matches = resource.method
      ? memberKeyAt(state, node.callee) === resource.cleanup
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
    const global = resource.method ? undefined : (object ?? node.callee);
    if (!matches || replacedMethod) continue;
    const held = identity(state, receiver, frame.environment);
    if (
      (held === resource.value || state.alternatives.get(held)?.includes(resource.value)) &&
      (!global || !state.resolve(global) || globalAlias || typeof calleeValue === "string")
    )
      state.cleaned.add(resource.value);
  }
}

function visitCallForwarding(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Call,
  receiver: Value,
): boolean | undefined | typeof UNHANDLED {
  const queued = node.arguments.at(0);
  if (
    identity(state, node.callee, frame.environment) === "queueMicrotask" &&
    queued &&
    (node.callee.type !== "Identifier" || !state.resolve(node.callee))
  ) {
    state.microtasks.push({
      callback: identity(state, queued, frame.environment),
      environment: frame.environment,
    });
    return true;
  }
  if (node.arguments.some((argument) => isNodeOf(argument, "SpreadElement"))) {
    const expanded = expand(state, node.arguments, frame.environment);
    if (!expanded.some((argument) => isNodeOf(argument, "SpreadElement"))) {
      const call = withArguments(node, expanded);
      const normal = visit(state, frame, call, receiver);
      state.returned.set(node, state.returned.get(call));
      return normal;
    }
  }
  const target = identity(state, node.callee, frame.environment);
  const settle = state.promiseSettlers.get(target);
  if (settle) {
    settle(identity(state, node.arguments[0], frame.environment));
    return true;
  }
  const forwarding = isNodeOf(target, "MemberExpression") ? memberKeyAt(state, target) : undefined;
  if (isNodeOf(target, "MemberExpression") && (forwarding === "call" || forwarding === "apply")) {
    const args = node.arguments.map((argument) => identity(state, argument, frame.environment));
    const forwarded = args[1];
    if (
      forwarding === "apply" &&
      forwarded !== undefined &&
      !isNodeOf(forwarded, "ArrayExpression") &&
      !(isNodeOf(forwarded, "Literal") && forwarded.value == null)
    )
      return true;
    const call = callExpression(
      target.object,
      forwarding === "call"
        ? args.slice(1)
        : isNodeOf(forwarded, "ArrayExpression")
          ? arrayElements(state, forwarded)
          : [],
    );
    const continues = visit(state, frame, call, args[0]);
    if (state.returned.has(call)) state.returned.set(node, state.returned.get(call));
    return continues;
  }
  return UNHANDLED;
}

function visitMemberAssignment(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"AssignmentExpression">,
  left: NodeOf<"MemberExpression">,
): boolean | typeof UNHANDLED {
  const key = memberKeyAt(state, left, frame.environment);
  if (key === undefined) return UNHANDLED;
  const object = identity(state, left.object, frame.environment);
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
    if (completion.abrupt) recordThrow(state, frame);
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
    if (completion.abrupt) recordThrow(state, frame);
    return completion.normal;
  }
  propertiesOf(state, object).set(
    key,
    node.operator === "=" ? identity(state, node.right, frame.environment) : node,
  );
  return UNHANDLED;
}

function visitResourceCreation(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Call | NodeOf<"NewExpression">,
): void {
  const path = memberPath(node.callee);
  const target = identity(state, node.callee, frame.environment);
  const callees = (state.callbackChoices.get(target) ?? [target]).map((choice) => {
    const global = identity(
      state,
      memberObject(choice) ?? memberObject(node.callee),
      frame.environment,
    );
    return typeof choice === "string"
      ? choice
      : isGlobalObject(global)
        ? memberKeyAt(state, choice)
        : undefined;
  });
  const kinds = new Set(
    callees.map((callee) =>
      node.type === "CallExpression" && callee === "setInterval"
        ? "interval"
        : node.type === "CallExpression" && callee === "setTimeout"
          ? "timeout"
          : node.type === "NewExpression" && (callee === "WebSocket" || callee === "EventSource")
            ? callee
            : node.type === "CallExpression" && path?.endsWith(".subscribe")
              ? "subscription"
              : null,
    ),
  );
  const created: Value[] = [];
  for (const kind of kinds) {
    if (!kind) continue;
    const value = opaque();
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
    const value = opaque();
    state.alternatives.set(value, created);
    state.returned.set(node, value);
  }
  const first = node.arguments.at(0);
  if (frame.module && kinds.has("subscription") && first)
    state.subscriptions.push({
      callback: identity(state, first, frame.environment),
      environment: frame.environment,
    });
  if (
    (frame.module || state.timerSimulationDepth === 1) &&
    (kinds.has("timeout") || kinds.has("interval")) &&
    first
  ) {
    const callback = identity(state, first, frame.environment);
    if (
      state.lexicalEnvironments.has(callback) ||
      state.callbacks.has(callback) ||
      isFunctionNode(callback)
    ) {
      const timeout = created.at(0);
      if (timeout)
        state.pendingTimeouts.push({
          timeout,
          callback,
          args: node.arguments
            .slice(2)
            .map((argument) => identity(state, argument, frame.environment)),
          environment: frame.environment,
          delay: identity(state, node.arguments[1], frame.environment),
        });
    }
  }
}

function visitObjectAssign(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Call,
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
      let value: Value;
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
        if (completion.abrupt) recordThrow(state, frame);
        if (!completion.normal) return false;
        value = completion.value;
      } else if (!state.properties.get(source)?.has(key) && descriptor?.property.kind !== "init")
        continue;
      else value = identity(state, computedMember(source, literal(key)), frame.environment);
      if (
        visit(state, frame, assignmentExpression(computedMember(target, literal(key)), value)) ===
        false
      )
        return false;
    }
  }
  state.returned.set(node, target);
  return true;
}
