import { isNode, isNodeOf, type Node, type NodeOf } from "../../../../core/ast.js";
import { evaluate, inspect } from "./evaluate.js";
import { fireListener, fireOrders } from "./listeners.js";
import { drainMicrotasks } from "./promises.js";
import { resourceBindings } from "./scope.js";
import type { DisposalState, InterpreterState, Value } from "./state.js";
import { importMetaHotData } from "./synthetic.js";
import { identity } from "./values.js";

export function undisposedResource(program: NodeOf<"Program">): string | null {
  const state: InterpreterState = {
    resolve: resourceBindings(program),
    resources: [],
    repeated: new Set(),
    loopDepth: 0,
    listeners: [],
    abortedControllers: new Map(),
    thisBinding: {},
    lexicalReceivers: new Map(),
    lexicalEnvironments: new Map(),
    evaluatingCall: 0,
    promises: new Map(),
    promiseCompletions: new Map(),
    pendingFetchPromises: new Set(),
    pendingUserPromises: new Set(),
    lateReactions: [],
    microtasks: [],
    subscriptions: [],
    promiseSettlers: new Map(),
    pendingPromiseReactions: new Map(),
    pendingTimeouts: [],
    timerSimulationDepth: 0,
    setCollections: new Set(),
    mapCollections: new Set(),
    setIterations: new Map(),
    truncatedSetIteration: false,
    arrayChoices: new Map(),
    alternatives: new Map(),
    callbackChoices: new Map(),
    superConstructors: new Map(),
    values: new Map(),
    returned: new Map(),
    optionalSkipped: new Set(),
    callbacks: new Map(),
    properties: new Map(),
    classGetters: new Map(),
    classSetters: new Map(),
    members: new Map(),
    cleaned: new Set(),
    visited: new Set(),
    currentPath: new Map(),
    conditions: new Map(),
    resourcePaths: new Map(),
    disposers: [{ callback: undefined, path: new Map() }],
    disposalStates: [],
    truncatedListenerOrders: false,
    listenerOrderCount: 0,
    timerOrderCount: 0,
    truncatedTimerOrders: false,
  };
  evaluate(state, program, state.values, true);
  drainMicrotasks(state);
  state.disposalStates = [captureDisposalState(state)];
  const beforeListeners = captureDisposalState(state);
  fireOrders(state, state.listeners);
  restoreDisposalState(state, beforeListeners);
  fireSubscriptions(state, beforeListeners, 0);
  for (const listenerState of state.disposalStates.slice()) {
    restoreDisposalState(state, listenerState);
    fireTimeouts(state, state.pendingTimeouts.slice());
  }
  let disposalLeak: string | undefined;
  for (const checkpoint of state.disposalStates) {
    const leak = disposalLeakAt(state, checkpoint);
    disposalLeak ??= leak;
  }
  if (
    !disposalLeak &&
    (state.truncatedListenerOrders || state.truncatedSetIteration || state.truncatedTimerOrders)
  ) {
    if (mayCreateResource(program)) return "resource";
  }
  return disposalLeak ?? null;
}

function fireTimeouts(state: InterpreterState, remaining: InterpreterState["pendingTimeouts"]) {
  if (state.timerOrderCount++ >= 2048) {
    state.truncatedTimerOrders = true;
    return;
  }
  if (!remaining.length) return;
  const before = captureDisposalState(state);
  const delays = remaining.map(({ delay }) => literalDelay(delay));
  const earliest = delays.every((delay) => delay !== undefined) ? Math.min(...delays) : undefined;
  for (const [index, { timeout, callback, args, environment, delay }] of remaining.entries()) {
    if (earliest !== undefined && literalDelay(delay) !== earliest) continue;
    restoreDisposalState(state, before);
    const scheduledBefore = state.pendingTimeouts.length;
    if (
      state.resources.some((resource) => resource.value === timeout) &&
      !state.cleaned.has(timeout)
    ) {
      const listenerCount = state.listeners.length;
      state.timerSimulationDepth = 1;
      inspect(state, callback, args, environment, false);
      state.timerSimulationDepth = 0;
      drainMicrotasks(state);
      if (state.resources.find((resource) => resource.value === timeout)?.kind === "timeout")
        state.cleaned.add(timeout);
      state.disposalStates.push(captureDisposalState(state));
      for (const listener of state.listeners.slice(listenerCount)) fireListener(state, listener);
      if (state.resources.find((resource) => resource.value === timeout)?.kind === "interval") {
        for (let firing = 1; firing < 8 && !state.cleaned.has(timeout); firing++) {
          const nextListenerCount = state.listeners.length;
          inspect(state, callback, args, environment, false);
          drainMicrotasks(state);
          state.disposalStates.push(captureDisposalState(state));
          for (const listener of state.listeners.slice(nextListenerCount))
            fireListener(state, listener);
        }
        if (
          !state.cleaned.has(timeout) &&
          hasConditionalCreation(state.callbacks.get(callback) ?? callback)
        )
          state.truncatedTimerOrders = true;
      }
    }
    fireTimeouts(state, [
      ...remaining.filter((_, position) => position !== index),
      ...state.pendingTimeouts.slice(scheduledBefore),
    ]);
    state.pendingTimeouts.length = scheduledBefore;
  }
  restoreDisposalState(state, before);
}

/** The delay of a timer scheduled with a literal number, or `undefined` when the interpreter does not know it. */
function literalDelay(delay: Value): number | undefined {
  return isNodeOf(delay, "Literal") && Number.isFinite(Number(delay.value))
    ? Number(delay.value)
    : undefined;
}

function disposalLeakAt(state: InterpreterState, checkpoint: DisposalState): string | undefined {
  let disposalLeak: string | undefined;
  restoreDisposalState(state, checkpoint);
  const outcomes = state.disposers.map(({ callback: disposer, path: disposerPath }) => {
    const resourceStart = state.resources.length;
    state.cleaned.clear();
    for (const value of checkpoint.cleaned) state.cleaned.add(value);
    state.values.clear();
    for (const [key, value] of checkpoint.values) state.values.set(key, value);
    state.properties.clear();
    for (const [key, entries] of checkpoint.properties) state.properties.set(key, new Map(entries));
    inspect(
      state,
      state.callbacks.get(disposer) && !state.lexicalEnvironments.has(disposer)
        ? state.callbacks.get(disposer)
        : disposer,
      [identity(state, importMetaHotData())],
    );
    if (
      state.resources.some(
        (resource) => resource.value === disposer && resource.kind === "subscription",
      )
    )
      state.cleaned.add(disposer);
    disposalLeak ??= state.resources
      .slice(resourceStart)
      .find(
        (resource) => state.repeated.has(resource.value) || !state.cleaned.has(resource.value),
      )?.kind;
    for (const { callback, args, environment } of state.lateReactions) {
      const beforeReactionState = captureDisposalState(state);
      const beforeReaction = state.resources.length;
      inspect(state, callback, args, environment);
      disposalLeak ??= state.resources
        .slice(beforeReaction)
        .find(
          (resource) => state.repeated.has(resource.value) || !state.cleaned.has(resource.value),
        )?.kind;
      restoreDisposalState(state, beforeReactionState);
    }
    state.resources.splice(resourceStart);
    for (const resource of state.resources.slice(0, checkpoint.resourceCount)) {
      const createdPath = state.resourcePaths.get(resource.value);
      if (
        createdPath &&
        [...createdPath].some(
          ([choice, side]) => disposerPath.has(choice) && disposerPath.get(choice) !== side,
        )
      )
        state.cleaned.add(resource.value);
    }
    return new Set(state.cleaned);
  });
  disposalLeak ??= state.resources
    .slice(0, checkpoint.resourceCount)
    .find(
      (resource) =>
        state.repeated.has(resource.value) ||
        outcomes.some((outcome) => !outcome.has(resource.value)),
    )?.kind;
  return disposalLeak;
}

export function captureDisposalState(state: InterpreterState): DisposalState {
  return {
    cleaned: new Set(state.cleaned),
    values: new Map(state.values),
    properties: new Map([...state.properties].map(([key, entries]) => [key, new Map(entries)])),
    resources: [...state.resources],
    resourceCount: state.resources.length,
  };
}

export function restoreDisposalState(state: InterpreterState, checkpoint: DisposalState) {
  state.cleaned.clear();
  for (const value of checkpoint.cleaned) state.cleaned.add(value);
  state.values.clear();
  for (const [key, value] of checkpoint.values) state.values.set(key, value);
  state.properties.clear();
  for (const [key, entries] of checkpoint.properties) state.properties.set(key, new Map(entries));
  state.resources.splice(0, state.resources.length, ...checkpoint.resources);
}

function fireSubscriptions(state: InterpreterState, checkpoint: DisposalState, depth: number) {
  if (depth === 2) return;
  for (const { callback, environment } of state.subscriptions) {
    restoreDisposalState(state, checkpoint);
    state.timerSimulationDepth = 1;
    inspect(state, callback, [], environment);
    state.timerSimulationDepth = 0;
    drainMicrotasks(state);
    const emitted = captureDisposalState(state);
    state.disposalStates.push(emitted);
    fireSubscriptions(state, emitted, depth + 1);
  }
}

/**
 * Whether `predicate` holds for `value` or any node below it. It walks every object entry, not
 * only the parser's child keys, because the interpreter's own nodes (a resumed await's body)
 * hold children under keys the parser does not know.
 */
function someNode(
  value: unknown,
  predicate: (node: Node) => boolean,
  seen = new Set<object>(),
): boolean {
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((child) => someNode(child, predicate, seen));
  if (isNode(value) && predicate(value)) return true;
  return Object.values(value).some((child) => someNode(child, predicate, seen));
}

const RESOURCE_GLOBALS = ["setInterval", "setTimeout", "WebSocket", "EventSource"];

function createsResource(node: Node): boolean {
  if (isNodeOf(node, "Identifier")) return RESOURCE_GLOBALS.includes(node.name);
  if (!isNodeOf(node, "CallExpression") || !isNodeOf(node.callee, "MemberExpression")) return false;
  // `a.subscribe()` and `a.#subscribe()`; `a["subscribe"]()` is not matched, and `calleeName` would match it.
  const property = node.callee.property;
  return (
    (isNodeOf(property, "Identifier") || isNodeOf(property, "PrivateIdentifier")) &&
    property.name === "subscribe"
  );
}

function mayCreateResource(node: Node): boolean {
  return someNode(node, createsResource);
}

const CONDITIONAL_TYPES: ReadonlySet<string> = new Set([
  "IfStatement",
  "ConditionalExpression",
  "LogicalExpression",
  "SwitchStatement",
]);

function hasConditionalCreation(value: Value): boolean {
  return someNode(value, (node) => CONDITIONAL_TYPES.has(node.type) && mayCreateResource(node));
}
