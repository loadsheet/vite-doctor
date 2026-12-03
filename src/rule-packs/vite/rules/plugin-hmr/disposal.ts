import type { AnyNode } from "../shared.js";
import { evaluate, inspect } from "./evaluate.js";
import { fireListener, fireOrders } from "./listeners.js";
import { drainMicrotasks } from "./promises.js";
import { resourceBindings } from "./scope.js";
import type { Completion, DisposalState, InterpreterState } from "./state.js";
import { identity } from "./values.js";

export function undisposedResource(program: AnyNode): string | null {
  const state: InterpreterState = {
    resolve: resourceBindings(program),
    resources: [],
    repeated: new Set<AnyNode>(),
    loopDepth: 0,
    listeners: [],
    abortedControllers: new Map<AnyNode, Map<object, boolean>[]>(),
    thisBinding: {},
    lexicalReceivers: new Map<AnyNode, AnyNode>(),
    lexicalEnvironments: new Map<AnyNode, Map<AnyNode, AnyNode>>(),
    evaluatingCall: 0,
    promises: new Map<AnyNode, AnyNode>(),
    promiseCompletions: new Map<AnyNode, Completion>(),
    pendingFetchPromises: new Set<AnyNode>(),
    pendingUserPromises: new Set<AnyNode>(),
    lateReactions: [],
    microtasks: [],
    subscriptions: [],
    promiseSettlers: new Map<AnyNode, (value: AnyNode) => void>(),
    pendingPromiseReactions: new Map<
      AnyNode,
      {
        fulfilled?: AnyNode;
        rejected?: AnyNode;
        finally?: AnyNode;
        environment: Map<AnyNode, AnyNode>;
        result: AnyNode;
        resumeAwait?: boolean;
        settled?: () => void;
      }[]
    >(),
    pendingTimeouts: [],
    timerSimulationDepth: 0,
    setCollections: new Set<AnyNode>(),
    mapCollections: new Set<AnyNode>(),
    setIterations: new Map<AnyNode, AnyNode[][]>(),
    truncatedSetIteration: false,
    arrayChoices: new Map<AnyNode, { array: AnyNode; path: Map<object, boolean> }[]>(),
    alternatives: new Map<AnyNode, AnyNode[]>(),
    callbackChoices: new Map<AnyNode, AnyNode[]>(),
    superConstructors: new Map<AnyNode, (args: AnyNode[]) => Completion>(),
    values: new Map<AnyNode, AnyNode>(),
    returned: new Map<AnyNode, AnyNode>(),
    optionalSkipped: new Set<AnyNode>(),
    callbacks: new Map<AnyNode, AnyNode>(),
    properties: new Map<AnyNode, Map<string, AnyNode>>(),
    classGetters: new Map<AnyNode, Map<string, AnyNode>>(),
    classSetters: new Map<AnyNode, Map<string, AnyNode>>(),
    members: new Map<AnyNode, Map<string, AnyNode>>(),
    cleaned: new Set<AnyNode>(),
    visited: new Set<AnyNode>(),
    currentPath: new Map<object, boolean>(),
    conditions: new Map<AnyNode, object>(),
    resourcePaths: new Map<AnyNode, Map<object, boolean>>(),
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
  const knownDelays = remaining.every(
    ({ delay }) => delay?.type === "Literal" && Number.isFinite(Number(delay.value)),
  );
  const earliest = knownDelays
    ? Math.min(...remaining.map(({ delay }) => Number(delay.value)))
    : undefined;
  for (const [index, { timeout, callback, args, environment, delay }] of remaining.entries()) {
    if (knownDelays && Number(delay.value) !== earliest) continue;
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
      [
        identity(state, {
          type: "MemberExpression",
          object: {
            type: "MemberExpression",
            object: {
              type: "MetaProperty",
              meta: { name: "import" },
              property: { name: "meta" },
            },
            property: { name: "hot" },
            computed: false,
          },
          property: { name: "data" },
          computed: false,
        }),
      ],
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

export function captureDisposalState(state: InterpreterState) {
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

function mayCreateResource(node: AnyNode, seen = new Set<object>()): boolean {
  if (!node || typeof node !== "object" || seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) return node.some((child) => mayCreateResource(child, seen));
  if (
    (node.type === "Identifier" &&
      ["setInterval", "setTimeout", "WebSocket", "EventSource"].includes(node.name)) ||
    (node.type === "CallExpression" && node.callee?.property?.name === "subscribe")
  )
    return true;
  return Object.entries(node).some(
    ([key, child]) => key !== "__doctorParent" && mayCreateResource(child, seen),
  );
}

function hasConditionalCreation(node: AnyNode, seen = new Set<object>()): boolean {
  if (!node || typeof node !== "object" || seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) return node.some((child) => hasConditionalCreation(child, seen));
  if (
    ["IfStatement", "ConditionalExpression", "LogicalExpression", "SwitchStatement"].includes(
      node.type,
    ) &&
    mayCreateResource(node)
  )
    return true;
  return Object.entries(node).some(
    ([key, child]) => key !== "__doctorParent" && hasConditionalCreation(child, seen),
  );
}
