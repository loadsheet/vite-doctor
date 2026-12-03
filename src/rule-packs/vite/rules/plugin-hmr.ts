import { createRule } from "../../../core/index.js";
import { isViteConfigFile, memberPath, type AnyNode } from "./shared.js";
import { diagnostics } from "../../../diagnostics.js";

export const requirePluginName = createRule({
  meta: {
    id: "vite/plugin/require-name",
    title: "Name Vite plugins",
    category: "plugins",
    severity: "warn",
    confidence: "heuristic-medium",
    docsUrl: "https://vite.dev/guide/api-plugin.html#authoring-a-plugin",
    requires: { script: true },
  },
  create(ctx) {
    const origin = pluginSource(ctx.file.relativePath, ctx.file.scriptAst);
    if (!origin) return;
    return {
      ObjectExpression(node: AnyNode) {
        if (!isPluginObject(node, origin, ctx.file.scriptAst) || isSpreadFragment(node)) return;
        const hasName = (node.properties ?? []).some(
          (property: AnyNode) => (property.key?.name ?? property.key?.value) === "name",
        );
        if (hasName) return;
        ctx.report(
          diagnostics.VITE0015({
            why: "Inline Vite plugin objects should declare a stable name.",
            fix: "Add a name property so Vite logs, ordering, and diagnostics are traceable.",
          }),
          {
            ruleId: "vite/plugin/require-name",
            severity: ctx.severity,
            category: "plugins",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

export const preferTransformFilter = createRule({
  meta: {
    id: "vite/plugin/prefer-transform-filter",
    title: "Filter broad Vite plugin transforms",
    category: "plugins",
    severity: "info",
    confidence: "heuristic-medium",
    docsUrl: "https://vite.dev/guide/api-plugin.html#hook-filters",
    requires: { script: true },
  },
  create(ctx) {
    const origin = pluginSource(ctx.file.relativePath, ctx.file.scriptAst);
    if (!origin) return;
    return {
      Property(node: AnyNode) {
        if (!isTransformProperty(node)) return;
        if (
          origin !== "path" &&
          (!isHook(node.value, ctx.file.scriptAst) ||
            !isPluginObject(node.__doctorParent, origin, ctx.file.scriptAst))
        )
          return;
        const value = hookFunction(node.value, ctx.file.scriptAst) ?? node.value;
        const source = ctx.file.text.slice(node.start ?? 0, node.end ?? 0);
        if (value?.params?.length >= 2 || /\bfilter\s*:/.test(source)) return;
        ctx.report(
          diagnostics.VITE0014({
            why: "Vite plugin transform hooks should filter by module id.",
            fix: "Accept the id parameter and skip files this plugin does not transform.",
          }),
          {
            ruleId: "vite/plugin/prefer-transform-filter",
            severity: ctx.severity,
            category: "plugins",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

export const requireDisposeForSideEffects = createRule({
  meta: {
    id: "vite/hmr/require-dispose-for-side-effects",
    title: "Dispose HMR side effects",
    category: "hmr",
    severity: "warn",
    confidence: "heuristic-medium",
    docsUrl: "https://vite.dev/guide/api-hmr.html#hot-dispose-cb",
    requires: { script: true },
  },
  create(ctx) {
    return {
      Program(node: AnyNode) {
        if (isServerSidePath(ctx.file.relativePath) || isFixturePath(ctx.file.relativePath)) return;
        const text = stripCommentsAndStrings(ctx.file.text);
        if (!/import\.meta\.hot\.accept\s*\(/.test(text)) return;
        const hasDispose = /import\.meta\.hot(?:\?\.|\.)dispose(?:\?\.)?\s*\(/.test(text);
        const undisposed = hasDispose ? undisposedResource(node) : null;
        if (hasDispose && !undisposed) return;
        if (
          !undisposed &&
          !/(addEventListener|setInterval|setTimeout|new\s+WebSocket|EventSource\s*\(|\.subscribe\s*\()/.test(
            text,
          )
        )
          return;
        ctx.report(
          diagnostics.VITE0013({
            why: undisposed
              ? `This HMR-accepting module does not dispose its ${undisposed} resource.`
              : "This HMR-accepting module creates side effects without a hot dispose handler.",
            fix: "Clean up listeners, timers, and sockets in import.meta.hot.dispose().",
          }),
          {
            ruleId: "vite/hmr/require-dispose-for-side-effects",
            severity: ctx.severity,
            category: "hmr",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

type Resource = { value: AnyNode; kind: string; cleanup: string; method: boolean };
type Listener = {
  receiver: AnyNode;
  event: unknown;
  handler: AnyNode;
  capture: unknown;
  controller: AnyNode;
  value: AnyNode;
  once: boolean;
  path: Map<object, boolean>;
};
type Completion = { normal: boolean; abrupt: boolean; value?: AnyNode; suspended?: boolean };
type Disposer = { callback: AnyNode; path: Map<object, boolean> };
/** The parts of an evaluation's state that branches and loops save and restore. */
interface Snapshot {
  path: Map<object, boolean>;
  disposers: Disposer[];
  cleaned: Set<AnyNode>;
  values: Map<AnyNode, AnyNode>;
  properties: Map<AnyNode, Map<string, AnyNode>>;
}
/** The module state saved before listeners, subscriptions and timers fire, restored between orders. */
interface DisposalState {
  cleaned: Set<AnyNode>;
  values: Map<AnyNode, AnyNode>;
  properties: Map<AnyNode, Map<string, AnyNode>>;
  resources: Resource[];
  resourceCount: number;
}

/** Module-wide facts the HMR interpreter learns while it evaluates one module. */
interface InterpreterState {
  /** Resolves an identifier to the declaration it binds in this module. */
  resolve: ReturnType<typeof resourceBindings>;
  /** Resources the module created, in creation order. */
  resources: Resource[];
  /** Resources created inside a loop, so one cleanup cannot cover every copy. */
  repeated: Set<AnyNode>;
  /** How many loops enclose the code being evaluated. */
  loopDepth: number;
  /** Event listeners the module registered. */
  listeners: Listener[];
  /** AbortControllers aborted, with the branch paths on which they were aborted. */
  abortedControllers: Map<AnyNode, Map<object, boolean>[]>;
  /** Key under which an environment stores the current `this` value. */
  thisBinding: object;
  /** The `this` an arrow function captured where it was created. */
  lexicalReceivers: Map<AnyNode, AnyNode>;
  /** The environment a closure captured where it was created. */
  lexicalEnvironments: Map<AnyNode, Map<AnyNode, AnyNode>>;
  /** How many function calls are being evaluated right now. */
  evaluatingCall: number;
  /** The fulfilled value of each settled promise. */
  promises: Map<AnyNode, AnyNode>;
  /** How each settled promise completed. */
  promiseCompletions: Map<AnyNode, Completion>;
  /** Promises returned by `fetch` that never settle during evaluation. */
  pendingFetchPromises: Set<AnyNode>;
  /** Promises created with `new Promise` that have not settled yet. */
  pendingUserPromises: Set<AnyNode>;
  /** Reactions to a fetch that is still pending, run after the module finished. */
  lateReactions: {
    callback: AnyNode;
    args: AnyNode[];
    environment: Map<AnyNode, AnyNode>;
  }[];
  /** The microtask queue: callbacks, promise reactions and resumed awaits waiting to run. */
  microtasks: {
    callback?: AnyNode;
    args?: AnyNode[];
    environment: Map<AnyNode, AnyNode>;
    result?: AnyNode;
    resumeAwait?: boolean;
    task?: () => void;
  }[];
  /** Callbacks passed to `.subscribe()`, fired after the module finished. */
  subscriptions: { callback: AnyNode; environment: Map<AnyNode, AnyNode> }[];
  /** The resolve and reject functions handed to a `new Promise` executor. */
  promiseSettlers: Map<AnyNode, (value: AnyNode) => void>;
  /** Reactions waiting on a promise that has not settled yet. */
  pendingPromiseReactions: Map<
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
  >;
  /** Timeouts scheduled but not fired, run after the module finished. */
  pendingTimeouts: {
    timeout: AnyNode;
    callback: AnyNode;
    args: AnyNode[];
    environment: Map<AnyNode, AnyNode>;
    delay: AnyNode;
  }[];
  /** 1 while a timer callback runs after the module finished, 0 otherwise. */
  timerSimulationDepth: number;
  /** Values known to be `Set` instances. */
  setCollections: Set<AnyNode>;
  /** Values known to be `Map` instances. */
  mapCollections: Set<AnyNode>;
  /** Open `for...of` iterations over a set, which see values added while they run. */
  setIterations: Map<AnyNode, AnyNode[][]>;
  /** Whether a set iteration hit its limit, so the result is partial. */
  truncatedSetIteration: boolean;
  /** Array elements that exist only on some branch paths. */
  arrayChoices: Map<AnyNode, { array: AnyNode; path: Map<object, boolean> }[]>;
  /** A value that is one of several resources, depending on the branch taken. */
  alternatives: Map<AnyNode, AnyNode[]>;
  /** A value that is one of several callbacks, depending on the branch taken. */
  callbackChoices: Map<AnyNode, AnyNode[]>;
  /** How to run the base class constructor for an instance under construction. */
  superConstructors: Map<AnyNode, (args: AnyNode[]) => Completion>;
  /** The module's top-level environment: each binding and its current value. */
  values: Map<AnyNode, AnyNode>;
  /** The value each call or expression node evaluated to. */
  returned: Map<AnyNode, AnyNode>;
  /** Optional chains whose base was nullish, so the rest of the chain was skipped. */
  optionalSkipped: Set<AnyNode>;
  /** Function declarations by their identifier. */
  callbacks: Map<AnyNode, AnyNode>;
  /** The properties of each object value, by key. */
  properties: Map<AnyNode, Map<string, AnyNode>>;
  /** The getters of each class or instance, by key. */
  classGetters: Map<AnyNode, Map<string, AnyNode>>;
  /** The setters of each class or instance, by key. */
  classSetters: Map<AnyNode, Map<string, AnyNode>>;
  /** One member node per object and key, so reading the same member twice gives the same value. */
  members: Map<AnyNode, Map<string, AnyNode>>;
  /** Resources cleaned up on the current path. */
  cleaned: Set<AnyNode>;
  /** Functions already being evaluated, to stop recursion. */
  visited: Set<AnyNode>;
  /** The branch conditions taken to reach the code being evaluated, and which side of each. */
  currentPath: Map<object, boolean>;
  /** A unique key for each branch condition value. */
  conditions: Map<AnyNode, object>;
  /** The branch path on which each resource was created. */
  resourcePaths: Map<AnyNode, Map<object, boolean>>;
  /** Callbacks registered with `import.meta.hot.dispose` and the paths on which they were registered. */
  disposers: Disposer[];
  /** Module states to check for leaks: after the module ran and after each order of listener and timer firing. */
  disposalStates: DisposalState[];
  /** Whether listener firing orders hit their limit, so the result is partial. */
  truncatedListenerOrders: boolean;
  /** How many listener firing orders were tried. */
  listenerOrderCount: number;
}

/** One call of `evaluate`: its inputs and how its body completed so far. */
interface EvaluationFrame {
  /** The bindings visible to the code being evaluated. */
  environment: Map<AnyNode, AnyNode>;
  /** Whether this evaluation is the module body rather than a function body. */
  module: boolean;
  /** Whether the evaluated function is async. */
  asyncFunction: boolean;
  /** The promise an async function returns, settled when the body completes. */
  resultPromise: AnyNode;
  /** The resources cleaned on each path that left the body. */
  exits: Set<AnyNode>[];
  /** Disposers registered on paths that left the body early. */
  exitedDisposers: Disposer[];
  /** The exits that ended in a throw. */
  thrownExits: Set<Set<AnyNode>>;
  /** The state at each throw, restored by the enclosing catch. */
  throwStates: Map<Set<AnyNode>, Snapshot>;
  /** Whether the body can complete normally. */
  normal: boolean;
  /** Whether the body can throw. */
  abrupt: boolean;
  /** The value of each return. */
  returns: AnyNode[];
  /** The branch path of each return. */
  returnPaths: Map<object, boolean>[];
  /** The await the body is suspended on, if any. */
  pendingAwait: unknown;
  /** The await expression the body last suspended on, resumed as a microtask. */
  suspendedAwait: AnyNode;
  /** Enclosing loops and switches, with the states that reach their continue and break. */
  controls: {
    node: AnyNode;
    loop: boolean;
    continues: Snapshot[];
    breaks?: Snapshot[];
  }[];
  /** For each label, the states that break out of it. */
  labels: Map<string, { exit: Set<AnyNode>; state: Snapshot }[]>;
  /** Nodes already evaluated before an await suspended, so resuming skips them. */
  completed: Set<AnyNode>;
}

function undisposedResource(program: AnyNode): string | null {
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
  };
  const knownTruthyResource = (value: AnyNode): boolean =>
    state.resources.some(
      (resource) =>
        resource.value === value &&
        ["interval", "timeout", "WebSocket", "EventSource"].includes(resource.kind),
    );
  const enqueueReactions = (promise: AnyNode, completion: Completion) => {
    for (const reaction of state.pendingPromiseReactions.get(promise) ?? []) {
      if (reaction.finally) {
        state.microtasks.push({
          environment: reaction.environment,
          task: () => {
            const final = adoptPromise(inspect(reaction.finally, [], reaction.environment, true));
            const settled = final.abrupt
              ? { normal: completion.normal && final.normal, abrupt: true, value: final.value }
              : completion;
            state.promiseCompletions.set(reaction.result, settled);
            if (settled.normal) state.promises.set(reaction.result, settled.value);
            enqueueReactions(reaction.result, settled);
          },
        });
        continue;
      }
      if (reaction.settled) {
        state.microtasks.push({ environment: reaction.environment, task: reaction.settled });
        continue;
      }
      if (completion.normal && completion.abrupt) {
        const response = (callback: AnyNode, fulfilled: boolean): AnyNode =>
          callback
            ? {
                type: "ReturnStatement",
                argument: {
                  type: "CallExpression",
                  callee: callback,
                  arguments: [completion.value],
                },
              }
            : fulfilled
              ? { type: "ReturnStatement", argument: completion.value }
              : { type: "ThrowStatement", argument: completion.value };
        state.microtasks.push({
          callback: {
            type: "ArrowFunctionExpression",
            params: [],
            body: {
              type: "BlockStatement",
              body: [
                {
                  type: "IfStatement",
                  test: { type: "Identifier", name: "__doctorMixedPromiseSettlement" },
                  consequent: response(reaction.fulfilled, true),
                  alternate: response(reaction.rejected, false),
                },
              ],
            },
          },
          environment: reaction.environment,
          result: reaction.result,
          resumeAwait: reaction.resumeAwait,
          args: [completion.value],
        });
        continue;
      }
      const callback = completion.normal ? reaction.fulfilled : reaction.rejected;
      if (callback)
        state.microtasks.push({
          callback,
          environment: reaction.environment,
          result: reaction.result,
          resumeAwait: reaction.resumeAwait,
          args: [completion.value],
        });
      else
        state.microtasks.push({
          environment: reaction.environment,
          task: () => {
            state.promiseCompletions.set(reaction.result, completion);
            if (completion.normal) state.promises.set(reaction.result, completion.value);
            enqueueReactions(reaction.result, completion);
          },
        });
    }
  };
  const sameMapKey = (left: AnyNode, right: AnyNode): boolean =>
    left === right ||
    (left?.type === "Literal" && right?.type === "Literal" && Object.is(left.value, right.value));
  const propertyKey = (node: AnyNode, environment = state.values): string | undefined => {
    const property = node?.computed ? identity(node.property, environment) : node?.property;
    const key = node?.computed ? property?.value : property?.name;
    return typeof key === "string" || typeof key === "number" ? String(key) : undefined;
  };
  const definitionKey = (node: AnyNode, environment = state.values): string | undefined => {
    const key = node.computed
      ? identity(node.key, environment)?.value
      : (node.key?.name ?? node.key?.value);
    return typeof key === "string" || typeof key === "number" ? String(key) : undefined;
  };
  const effectiveProperties = (
    source: AnyNode,
    environment: Map<AnyNode, AnyNode>,
    seen = new Set<AnyNode>(),
  ): Map<string, { property: AnyNode; receiver: AnyNode; accessor: boolean }> => {
    source = identity(source, environment);
    const result = new Map<string, { property: AnyNode; receiver: AnyNode; accessor: boolean }>();
    if (source?.type !== "ObjectExpression" || seen.has(source)) return result;
    seen.add(source);
    for (const property of source.properties) {
      if (property.type === "SpreadElement") {
        for (const [key, descriptor] of effectiveProperties(property.argument, environment, seen))
          result.set(key, { ...descriptor, accessor: false });
      } else {
        const key = definitionKey(property, environment);
        if (key !== undefined) result.set(key, { property, receiver: source, accessor: true });
      }
    }
    seen.delete(source);
    return result;
  };
  const arrayElements = (array: AnyNode, checkpoint = state.properties): AnyNode[] => {
    const stored = checkpoint.get(array);
    const length = stored?.get("length");
    if (!stored?.has("length")) return array.elements;
    if (
      length?.type !== "Literal" ||
      !Number.isSafeInteger(length.value) ||
      length.value < 0 ||
      length.value > array.elements.length + stored.size
    )
      return [{ type: "SpreadElement", argument: {} }];
    return Array.from({ length: length.value }, (_, index) =>
      stored.has(String(index)) ? stored.get(String(index)) : array.elements[index],
    );
  };
  const identity = (node: AnyNode, environment = state.values): AnyNode => {
    node = unwrapResourceExpression(node);
    if (node?.type === "AwaitExpression") {
      let value = identity(node.argument, environment);
      while (state.promises.has(value)) value = identity(state.promises.get(value), environment);
      return value;
    }
    if (node?.type === "ThisExpression") return environment.get(state.thisBinding);
    if (state.returned.has(node)) return identity(state.returned.get(node), environment);
    if (node?.type === "MemberExpression") {
      const key = propertyKey(node, environment);
      if (key !== undefined) {
        const object = identity(node.object, environment);
        const stored = state.properties.get(object);
        if (stored?.has("__doctorUnknownOrder") && /^(0|[1-9]\d*)$/.test(key)) return node;
        if (stored?.has(key)) return stored.get(key);
        if (object?.type === "ArrayExpression" && /^(0|[1-9]\d*)$/.test(String(key))) {
          if (
            arrayElements(object)
              .slice(0, Number(key) + 1)
              .some((item: AnyNode) => item?.type === "SpreadElement")
          )
            return node;
          return identity(arrayElements(object)[Number(key)], environment);
        }
        if (object?.type === "ObjectExpression") {
          const seen = new Set<AnyNode>();
          const read = (source: AnyNode): AnyNode => {
            source = identity(source, environment);
            if (source?.type !== "ObjectExpression" || seen.has(source)) return node;
            seen.add(source);
            if (state.properties.get(source)?.has(key))
              return state.properties.get(source)!.get(key);
            for (const item of [...source.properties].reverse()) {
              if (item.type === "SpreadElement") {
                const spread = read(item.argument);
                if (spread !== undefined) return spread;
              } else if (item.computed || (item.key?.name ?? item.key?.value) === "__proto__") {
                return node;
              } else if ((item.key?.name ?? item.key?.value) === key) {
                return item.kind === "init" ? identity(item.value, environment) : node;
              }
            }
            return undefined;
          };
          const value = read(object);
          if (value !== undefined) return value;
          if (
            !(key in Object.prototype) &&
            object.properties.every(
              (item: AnyNode) =>
                item.type !== "SpreadElement" &&
                !item.computed &&
                (item.key?.name ?? item.key?.value) !== "__proto__",
            )
          )
            return undefined;
        }
        if (!state.members.has(object)) state.members.set(object, new Map());
        const paths = state.members.get(object)!;
        if (!paths.has(key)) paths.set(key, { ...node, object });
        return paths.get(key);
      }
      return node;
    }
    const binding = state.resolve(node);
    return environment.has(binding)
      ? state.returned.has(environment.get(binding))
        ? identity(environment.get(binding), environment)
        : environment.get(binding)
      : (binding ?? memberPath(node) ?? node);
  };
  const expand = (
    items: AnyNode[],
    environment: Map<AnyNode, AnyNode>,
    seen = new Set<AnyNode>(),
  ): AnyNode[] =>
    items.flatMap((item) => {
      if (item?.type !== "SpreadElement") return [item];
      const spread = identity(item.argument, environment);
      if (spread?.type !== "ArrayExpression" || seen.has(spread)) return [item];
      return expand(arrayElements(spread), environment, new Set([...seen, spread])).map(
        (value) => value ?? { type: "Identifier", name: "undefined" },
      );
    });
  const receiverIdentity = (node: AnyNode, environment: Map<AnyNode, AnyNode>): AnyNode => {
    node = unwrapResourceExpression(node);
    return identity(node, environment);
  };
  function bindResource(
    pattern: AnyNode,
    argument: AnyNode,
    local: Map<AnyNode, AnyNode>,
    module = false,
  ): boolean {
    const abruptBinding = {};
    const read = (object: AnyNode, key: string): AnyNode => {
      const descriptor = effectiveProperties(object, local).get(key);
      if (
        descriptor?.accessor &&
        descriptor.property.kind === "get" &&
        !state.properties.get(object)?.has(key)
      ) {
        const completion = inspect(
          descriptor.property.value,
          [],
          local,
          module,
          descriptor.receiver,
        );
        if (!completion.normal) throw abruptBinding;
        return completion.value;
      }
      const member = {
        type: "MemberExpression",
        object,
        property: { type: "Literal", value: key },
        computed: true,
      };
      return identity(member, local);
    };
    const bind = (pattern: AnyNode, argument: AnyNode): void => {
      if (!pattern) return;
      if (pattern.type === "Identifier") local.set(pattern, argument);
      else if (pattern.type === "AssignmentPattern") {
        const useDefault =
          argument === undefined ||
          argument === "undefined" ||
          (argument?.type === "UnaryExpression" && argument.operator === "void");
        if (useDefault && !evaluate(pattern.right, local, module).normal) throw abruptBinding;
        bind(pattern.left, useDefault ? identity(pattern.right, local) : argument);
      } else if (pattern.type === "ArrayPattern" && argument?.type === "ArrayExpression") {
        for (const [index, element] of pattern.elements.entries()) {
          if (element?.type === "RestElement")
            bind(element.argument, {
              type: "ArrayExpression",
              elements: arrayElements(argument)
                .slice(index)
                .map((_: AnyNode, offset: number) => read(argument, String(index + offset))),
            });
          else bind(element, read(argument, String(index)));
        }
      } else if (pattern.type === "ObjectPattern") {
        const excluded = new Set<string>();
        let unknownExclusion = false;
        for (const property of pattern.properties) {
          if (property.type === "RestElement") {
            if (argument?.type !== "ObjectExpression" || unknownExclusion) {
              bind(property.argument, {});
              continue;
            }
            const rest = { type: "ObjectExpression", properties: [] };
            const entries = new Map<string, AnyNode>();
            for (const item of argument.properties) {
              const key = item.computed ? item.key?.value : (item.key?.name ?? item.key?.value);
              if (key !== undefined && !excluded.has(String(key)))
                entries.set(String(key), read(argument, String(key)));
            }
            for (const key of state.properties.get(argument)?.keys() ?? [])
              if (!excluded.has(key)) entries.set(key, read(argument, key));
            state.properties.set(rest, entries);
            bind(property.argument, rest);
          } else {
            const key = property.computed
              ? identity(property.key, local)?.value
              : (property.key?.name ?? property.key?.value);
            if (key === undefined) {
              unknownExclusion = true;
              bind(property.value, {});
              continue;
            }
            excluded.add(String(key));
            const missing =
              argument?.type === "ObjectExpression" &&
              !state.properties.get(argument)?.has(String(key)) &&
              !argument.properties.some(
                (item: AnyNode) =>
                  item.type === "SpreadElement" ||
                  item.computed ||
                  String(item.key?.name ?? item.key?.value) === String(key),
              );
            bind(property.value, missing ? undefined : read(argument, String(key)));
          }
        }
      }
    };
    try {
      bind(pattern, argument);
      return true;
    } catch (error) {
      if (error !== abruptBinding) throw error;
      return false;
    }
  }
  const adoptPromise = (completion: Completion): Completion => {
    let settled = completion;
    const seen = new Set<AnyNode>();
    while (settled.normal && settled.value && !seen.has(settled.value)) {
      seen.add(settled.value);
      const choices = state.callbackChoices.get(settled.value);
      const adopted = choices
        ? {
            normal: choices.some((choice) => state.promiseCompletions.get(choice)?.normal ?? true),
            abrupt: choices.some((choice) => state.promiseCompletions.get(choice)?.abrupt),
          }
        : state.promiseCompletions.get(settled.value);
      if (!adopted) break;
      settled = {
        ...adopted,
        normal: adopted.normal,
        abrupt: settled.abrupt || adopted.abrupt,
      };
    }
    return settled;
  };
  function inspect(
    target: AnyNode,
    args: AnyNode[] = [],
    environment = state.values,
    module = false,
    receiver?: AnyNode,
  ): Completion {
    target = unwrapResourceExpression(target);
    if (target?.type === "MemberExpression") receiver = identity(target.object, environment);
    if (target?.type === "Identifier" || target?.type === "MemberExpression") {
      const value = identity(target, environment);
      if (
        state.resources.some(
          (resource) => resource.value === value && resource.kind === "subscription",
        )
      )
        state.cleaned.add(value);
      target = state.lexicalEnvironments.has(value) ? value : (state.callbacks.get(value) ?? value);
    }
    if (target?.type === "MemberExpression" && ["call", "apply"].includes(propertyKey(target)!)) {
      const forwarded = identity(args[1], environment);
      if (
        propertyKey(target) === "apply" &&
        forwarded !== undefined &&
        forwarded?.type !== "ArrayExpression" &&
        !(forwarded?.type === "Literal" && forwarded.value == null)
      )
        return { normal: true, abrupt: false };
      return inspect(
        target.object,
        propertyKey(target) === "call"
          ? args.slice(1)
          : forwarded?.type === "ArrayExpression"
            ? arrayElements(forwarded)
            : [],
        environment,
        module,
        identity(args[0], environment),
      );
    }
    if (["clearInterval", "clearTimeout"].includes(target)) {
      const handle = identity(args[0], environment);
      for (const resource of state.resources)
        if (
          ["interval", "timeout"].includes(resource.kind) &&
          (resource.value === handle || state.alternatives.get(handle)?.includes(resource.value))
        )
          state.cleaned.add(resource.value);
      return { normal: true, abrupt: false };
    }
    if (["setInterval", "setTimeout"].includes(target) && !state.evaluatingCall) {
      const callee = { type: "Identifier", name: target };
      return evaluate({ type: "CallExpression", callee, arguments: args }, environment, module);
    }
    if (["setInterval", "setTimeout"].includes(target)) return { normal: true, abrupt: false };
    const captured = state.lexicalEnvironments.get(target);
    if (captured) {
      if (state.lexicalReceivers.has(target)) receiver = state.lexicalReceivers.get(target);
      target = state.callbacks.get(target) ?? target;
    }
    if (
      target?.type === "CallExpression" &&
      target.callee?.type === "MemberExpression" &&
      propertyKey(target.callee) === "bind" &&
      !state.visited.has(target)
    ) {
      state.visited.add(target);
      const bound = target.callee.object;
      const boundArgs = [...target.arguments.slice(1), ...args];
      let completion: Completion = { normal: true, abrupt: false };
      if (bound.type === "MemberExpression") {
        if (identity(bound.object, environment) === identity(target.arguments[0], environment))
          completion = evaluate(
            { type: "CallExpression", callee: bound, arguments: boundArgs },
            environment,
            module,
          );
      } else {
        const callable = identity(bound, environment);
        if (callable === "setInterval" || callable === "setTimeout")
          completion = evaluate(
            { type: "CallExpression", callee: bound, arguments: boundArgs },
            environment,
            module,
          );
        else
          completion = inspect(
            bound,
            boundArgs,
            environment,
            module,
            identity(target.arguments[0], environment),
          );
      }
      state.visited.delete(target);
      return completion;
    }
    if (state.visited.has(target)) return { normal: false, abrupt: true };
    if (
      !target ||
      target.generator ||
      !["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(
        target.type,
      )
    )
      return { normal: true, abrupt: false };
    state.visited.add(target);
    const local = new Map([...environment, ...(captured ?? [])]);
    if (target.type === "FunctionExpression" && target.id) local.set(target.id, target);
    local.set(state.thisBinding, receiver);
    for (const [index, param] of target.params.entries()) {
      const bound =
        param.type === "RestElement"
          ? bindResource(
              param.argument,
              {
                type: "ArrayExpression",
                elements: args.slice(index).map((arg) => identity(arg, environment)),
              },
              local,
            )
          : bindResource(param, identity(args[index], environment), local, module);
      if (!bound) {
        state.visited.delete(target);
        return { normal: false, abrupt: true };
      }
    }
    const parentPath = state.currentPath;
    const promise = target.async ? {} : undefined;
    if (promise) {
      state.pendingUserPromises.add(promise);
      state.promiseCompletions.set(promise, { normal: false, abrupt: false });
    }
    const completion = evaluate(target.body, local, module, Boolean(target.async), promise);
    state.currentPath = parentPath;
    for (const binding of environment.keys()) {
      if (binding !== state.thisBinding && local.has(binding))
        environment.set(binding, local.get(binding));
    }
    state.visited.delete(target);
    if (target.async) {
      if (completion.suspended) return { normal: true, abrupt: false, value: promise };
      state.promises.set(promise, completion.value);
      const settled = adoptPromise(completion);
      state.promiseCompletions.set(promise, settled);
      return { normal: true, abrupt: false, value: promise };
    }
    return completion;
  }
  function inspectEvaluatedCall(
    target: AnyNode,
    args: AnyNode[],
    environment: Map<AnyNode, AnyNode>,
    module: boolean,
    receiver?: AnyNode,
  ): Completion {
    state.evaluatingCall++;
    try {
      return inspect(target, args, environment, module, receiver);
    } finally {
      state.evaluatingCall--;
    }
  }
  function evaluate(
    root: AnyNode,
    environment: Map<AnyNode, AnyNode>,
    module: boolean,
    asyncFunction = false,
    resultPromise?: AnyNode,
  ): Completion {
    const frame: EvaluationFrame = {
      environment,
      module,
      asyncFunction,
      resultPromise,
      exits: [],
      exitedDisposers: [],
      thrownExits: new Set<Set<AnyNode>>(),
      throwStates: new Map<Set<AnyNode>, Snapshot>(),
      normal: false,
      abrupt: false,
      returns: [],
      returnPaths: [],
      pendingAwait: undefined,
      suspendedAwait: undefined,
      controls: [],
      labels: new Map<string, { exit: Set<AnyNode>; state: Snapshot }[]>(),
      completed: new Set<AnyNode>(),
    };
    walkEvaluation(root, (node) => {
      if (node.type === "FunctionDeclaration" && node.id) state.callbacks.set(node.id, node);
    });
    const visit = (node: AnyNode, receiver?: AnyNode): boolean | undefined => {
      if (node.type === "CallExpression") {
        if (
          identity(node.callee, frame.environment) === "queueMicrotask" &&
          node.arguments[0] &&
          (node.callee.type !== "Identifier" || !state.resolve(node.callee))
        ) {
          state.microtasks.push({
            callback: identity(node.arguments[0], frame.environment),
            environment: frame.environment,
          });
          return true;
        }
        if (node.arguments.some((argument: AnyNode) => argument?.type === "SpreadElement")) {
          const expanded = expand(node.arguments, frame.environment);
          if (!expanded.some((argument: AnyNode) => argument?.type === "SpreadElement")) {
            const call = { ...node, arguments: expanded };
            const normal = visit(call, receiver);
            state.returned.set(node, state.returned.get(call));
            return normal;
          }
        }
        const target = identity(node.callee, frame.environment);
        if (state.promiseSettlers.has(target)) {
          state.promiseSettlers.get(target)!(identity(node.arguments[0], frame.environment));
          return true;
        }
        if (
          target?.type === "MemberExpression" &&
          ["call", "apply"].includes(propertyKey(target)!)
        ) {
          const args = node.arguments.map((argument: AnyNode) =>
            identity(argument, frame.environment),
          );
          const forwarded = args[1];
          if (
            propertyKey(target) === "apply" &&
            forwarded !== undefined &&
            forwarded?.type !== "ArrayExpression" &&
            !(forwarded?.type === "Literal" && forwarded.value == null)
          )
            return true;
          const call = {
            type: "CallExpression",
            callee: target.object,
            arguments:
              propertyKey(target) === "call"
                ? args.slice(1)
                : forwarded?.type === "ArrayExpression"
                  ? arrayElements(forwarded)
                  : [],
          };
          const continues = visit(call, args[0]);
          if (state.returned.has(call)) state.returned.set(node, state.returned.get(call));
          return continues;
        }
      }
      if (node.type === "AssignmentExpression" && node.left.type === "MemberExpression") {
        const key = propertyKey(node.left, frame.environment);
        if (key !== undefined) {
          const object = identity(node.left.object, frame.environment);
          const descriptor = effectiveProperties(object, frame.environment).get(key);
          const classSetter = state.classSetters.get(object)?.get(key);
          if (classSetter && !state.properties.get(object)?.has(key)) {
            const completion = inspect(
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
              frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
            }
            return completion.normal;
          }
          if (
            descriptor?.accessor &&
            descriptor.property.kind === "set" &&
            !state.properties.get(object)?.has(key)
          ) {
            const completion = inspect(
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
              frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
            }
            return completion.normal;
          }
          if (!state.properties.has(object)) state.properties.set(object, new Map());
          state.properties
            .get(object)!
            .set(key, node.operator === "=" ? identity(node.right, frame.environment) : node);
        }
      }
      if (node.type === "UnaryExpression" && node.operator === "delete") {
        const target = node.argument;
        if (target?.type === "MemberExpression") {
          const key = propertyKey(target, frame.environment);
          if (key !== undefined) {
            const object = identity(target.object, frame.environment);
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
            handle,
            identity(node.init ?? node.right, frame.environment),
            frame.environment,
            frame.module,
          )
        ) {
          frame.abrupt = true;
          frame.exits.push(new Set(state.cleaned));
          frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
          frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
          return false;
        }
      }
      if (handle?.type === "Identifier") {
        const binding = state.resolve(handle);
        const init = unwrapResourceExpression(
          node.type === "VariableDeclarator" ? node.init : node.right,
        );
        if (init) {
          const value = identity(init, frame.environment);
          frame.environment.set(binding, value);
          if (init.type === "FunctionExpression") state.callbacks.set(value, init);
        } else if (node.type === "VariableDeclarator" && !frame.environment.has(binding)) {
          frame.environment.set(binding, undefined);
        }
      }
      {
        const path = memberPath(node.callee);
        const target = identity(node.callee, frame.environment);
        const callees = (state.callbackChoices.get(target) ?? [target]).map((choice) => {
          const global = identity(choice?.object ?? node.callee?.object, frame.environment);
          return typeof choice === "string"
            ? choice
            : ["window", "globalThis", "self"].includes(global)
              ? propertyKey(choice)
              : undefined;
        });
        const kinds = new Set(
          callees.map((callee) =>
            node.type === "CallExpression" && callee === "setInterval"
              ? "interval"
              : node.type === "CallExpression" && callee === "setTimeout"
                ? "timeout"
                : node.type === "NewExpression" &&
                    ["WebSocket", "EventSource"].includes(callee ?? "")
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
            callback: identity(node.arguments[0], frame.environment),
            environment: frame.environment,
          });
        if (
          (frame.module || state.timerSimulationDepth === 1) &&
          (kinds.has("timeout") || kinds.has("interval")) &&
          node.arguments[0]
        ) {
          const callback = identity(node.arguments[0], frame.environment);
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
                  .map((argument: AnyNode) => identity(argument, frame.environment)),
                environment: frame.environment,
                delay: identity(node.arguments[1], frame.environment),
              });
          }
        }
      }
      if (node.type !== "CallExpression") return;
      const calleeValue = identity(node.callee, frame.environment);
      const calleeGlobal = identity(calleeValue?.object ?? node.callee?.object, frame.environment);
      const globalAlias = ["window", "globalThis", "self"].includes(calleeGlobal);
      const callee = globalAlias
        ? `window.${propertyKey(calleeValue) ?? propertyKey(node.callee)}`
        : typeof calleeValue === "string"
          ? calleeValue
          : memberPath(node.callee);
      if (frame.module && callee === "import.meta.hot.dispose") {
        const callback = identity(node.arguments[0], frame.environment);
        state.disposers = (state.callbackChoices.get(callback) ?? [callback]).map((callback) => ({
          callback,
          path: new Map(state.currentPath),
        }));
        return;
      }
      if (calleeValue === "Boolean") {
        const value = identity(node.arguments[0], frame.environment);
        if (
          value === undefined ||
          value?.type === "Literal" ||
          value?.type === "ArrayExpression" ||
          value?.type === "ObjectExpression" ||
          state.promises.has(value) ||
          knownTruthyResource(value)
        )
          state.returned.set(node, {
            type: "Literal",
            value: value?.type === "Literal" ? Boolean(value.value) : value !== undefined,
          });
        return true;
      }
      const method =
        node.callee.type === "Identifier" ? node.callee.name : propertyKey(node.callee);
      const replacedMethod =
        node.callee.type === "MemberExpression" &&
        state.properties.get(identity(node.callee.object, frame.environment))?.has(method!);
      if (
        method === "assign" &&
        node.callee.type === "MemberExpression" &&
        identity(node.callee.object, frame.environment) === "Object" &&
        !replacedMethod
      ) {
        const target = identity(node.arguments[0], frame.environment);
        for (const argument of node.arguments.slice(1)) {
          const source = identity(argument, frame.environment);
          const descriptors = effectiveProperties(source, frame.environment);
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
                frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
              }
              if (!completion.normal) return false;
              value = completion.value;
            } else if (
              !state.properties.get(source)?.has(key) &&
              descriptor?.property.kind !== "init"
            )
              continue;
            else
              value = identity(
                {
                  type: "MemberExpression",
                  object: source,
                  property: { type: "Literal", value: key },
                  computed: true,
                },
                frame.environment,
              );
            if (
              visit({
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
      if (
        ["resolve", "reject", "all", "allSettled", "race", "any"].includes(method!) &&
        node.callee.type === "MemberExpression" &&
        identity(node.callee.object, frame.environment) === "Promise" &&
        !replacedMethod
      ) {
        const promise = {};
        const value = identity(node.arguments[0], frame.environment);
        const aggregate = ["all", "allSettled", "race", "any"].includes(method!);
        if (aggregate && value?.type !== "ArrayExpression") return true;
        if (
          aggregate &&
          arrayElements(value).some((item: AnyNode) => item?.type === "SpreadElement")
        )
          return true;
        if (aggregate) {
          const items = arrayElements(value).map((item: AnyNode) =>
            identity(item, frame.environment),
          );
          const updateAggregate = () => {
            const settled = (item: AnyNode) => {
              const completion = state.promiseCompletions.get(item);
              return !completion || completion.normal || completion.abrupt;
            };
            const canFulfill = (item: AnyNode) =>
              state.promiseCompletions.get(item)?.normal !== false;
            const canReject = (item: AnyNode) =>
              state.promiseCompletions.get(item)?.abrupt ?? !state.promises.has(item);
            const firstSettledIndex = items.findIndex(settled);
            const firstCompletion = state.promiseCompletions.get(items[firstSettledIndex]);
            const firstSettled =
              method === "race" &&
              firstSettledIndex >= 0 &&
              (!firstCompletion || firstCompletion.normal !== firstCompletion.abrupt);
            const candidates = firstSettled
              ? items.slice(firstSettledIndex, firstSettledIndex + 1)
              : items.filter(settled);
            const completion = {
              normal:
                method === "allSettled"
                  ? items.every(settled)
                  : method === "all"
                    ? items.every((item: AnyNode) => settled(item) && canFulfill(item))
                    : candidates.some(canFulfill),
              abrupt:
                method === "allSettled"
                  ? false
                  : method === "any"
                    ? items.every((item: AnyNode) => settled(item) && canReject(item))
                    : candidates.some(canReject),
            };
            if (method === "all" || method === "allSettled")
              state.promises.set(promise, {
                type: "ArrayExpression",
                elements: items.map((item: AnyNode) => {
                  const settled = state.promiseCompletions.get(item);
                  const result = state.promises.has(item) ? state.promises.get(item) : item;
                  if (method === "all") return result;
                  const fulfilled = settled?.normal !== false;
                  return {
                    type: "ObjectExpression",
                    properties: [
                      {
                        type: "Property",
                        kind: "init",
                        key: { type: "Identifier", name: "status" },
                        value: { type: "Literal", value: fulfilled ? "fulfilled" : "rejected" },
                      },
                      {
                        type: "Property",
                        kind: "init",
                        key: { type: "Identifier", name: fulfilled ? "value" : "reason" },
                        value: fulfilled ? result : settled?.value,
                      },
                    ],
                  };
                }),
              });
            else if (method === "race" || method === "any") {
              const winner = method === "any" ? candidates.find(canFulfill) : candidates[0];
              state.promises.set(
                promise,
                winner ? (state.promises.get(winner) ?? winner) : undefined,
              );
            }
            if (method === "any" && !items.length) completion.abrupt = true;
            const previous = state.promiseCompletions.get(promise);
            const next = {
              ...completion,
              value: method === "race" && !completion.normal ? firstCompletion?.value : undefined,
            };
            state.promiseCompletions.set(promise, next);
            if ((next.normal || next.abrupt) && !previous?.normal && !previous?.abrupt)
              enqueueReactions(promise, {
                ...next,
                value: next.normal ? state.promises.get(promise) : next.value,
              });
          };
          updateAggregate();
          for (const item of new Set(items)) {
            if (!state.pendingUserPromises.has(item)) continue;
            const reactions = state.pendingPromiseReactions.get(item) ?? [];
            reactions.push({
              environment: frame.environment,
              result: promise,
              settled: updateAggregate,
            });
            state.pendingPromiseReactions.set(item, reactions);
          }
          if (items.some((item: AnyNode) => state.pendingUserPromises.has(item)))
            state.pendingUserPromises.add(promise);
          state.returned.set(node, promise);
          return true;
        }
        if (method === "resolve") state.promises.set(promise, state.promises.get(value) ?? value);
        state.promiseCompletions.set(
          promise,
          method === "resolve"
            ? (state.promiseCompletions.get(value) ?? {
                normal: true,
                abrupt:
                  value?.type !== "Literal" &&
                  value?.type !== "ObjectExpression" &&
                  value?.type !== "ArrayExpression" &&
                  value !== undefined &&
                  !state.resources.some((resource) => resource.value === value),
                value,
              })
            : { normal: false, abrupt: true, value },
        );
        state.returned.set(node, promise);
        return true;
      }
      if (node.type === "CallExpression" && identity(node.callee, frame.environment) === "fetch") {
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
        state.promiseCompletions.has(identity(node.callee.object, frame.environment))
      ) {
        const promise = identity(node.callee.object, frame.environment);
        const previous = state.promiseCompletions.get(promise)!;
        const fulfilledHandler = method === "then" ? node.arguments[0] : undefined;
        const rejectedHandler =
          method === "then"
            ? node.arguments[1]
            : method === "catch"
              ? node.arguments[0]
              : undefined;
        const finallyHandler = method === "finally" ? node.arguments[0] : undefined;
        const result = {};
        if (!previous.normal && !previous.abrupt) {
          const reactions = state.pendingPromiseReactions.get(promise) ?? [];
          reactions.push({
            fulfilled: fulfilledHandler ?? finallyHandler,
            rejected: rejectedHandler ?? finallyHandler,
            finally: finallyHandler,
            environment: frame.environment,
            result,
          });
          state.pendingPromiseReactions.set(promise, reactions);
          state.pendingUserPromises.add(result);
          state.promiseCompletions.set(result, { normal: false, abrupt: false });
          state.returned.set(node, result);
          return true;
        }
        if (state.pendingFetchPromises.has(promise)) {
          for (const callback of [
            previous.normal ? fulfilledHandler : undefined,
            previous.abrupt ? rejectedHandler : undefined,
            previous.normal || previous.abrupt ? finallyHandler : undefined,
          ]) {
            if (callback)
              state.lateReactions.push({ callback, args: [], environment: frame.environment });
          }
        }
        state.promiseCompletions.set(result, { normal: false, abrupt: false });
        state.returned.set(node, result);
        state.microtasks.push({
          environment: frame.environment,
          task: () => {
            const mixed = previous.normal && previous.abrupt;
            const before = mixed ? snapshot() : undefined;
            const parentPath = state.currentPath;
            const settlement = {};
            const runFinally = (incoming: Completion | undefined): Completion | undefined => {
              if (!finallyHandler || !incoming) return incoming;
              const final = adoptPromise(
                inspect(finallyHandler, [], frame.environment, frame.module),
              );
              return final.abrupt
                ? {
                    normal: incoming.normal && final.normal,
                    abrupt: true,
                    value: final.value,
                  }
                : incoming;
            };
            if (mixed) state.currentPath = new Map(parentPath).set(settlement, true);
            const fulfilled = runFinally(
              previous.normal
                ? fulfilledHandler
                  ? inspect(
                      fulfilledHandler,
                      [state.promises.get(promise)],
                      frame.environment,
                      frame.module,
                    )
                  : { normal: true, abrupt: false, value: state.promises.get(promise) }
                : undefined,
            );
            const afterFulfilled = mixed ? snapshot() : undefined;
            if (before) {
              restore(before);
              state.currentPath = new Map(parentPath).set(settlement, false);
            }
            const rejected = runFinally(
              previous.abrupt
                ? rejectedHandler
                  ? inspect(rejectedHandler, [previous.value], frame.environment, frame.module)
                  : { normal: false, abrupt: true, value: previous.value }
                : undefined,
            );
            if (afterFulfilled) merge(afterFulfilled, snapshot());
            state.currentPath = parentPath;
            const completion: Completion = {
              normal: Boolean(fulfilled?.normal || rejected?.normal),
              abrupt: Boolean(fulfilled?.abrupt || rejected?.abrupt),
              value: fulfilled?.value ?? rejected?.value,
            };
            const settled = adoptPromise(completion);
            if (state.pendingFetchPromises.has(promise)) state.pendingFetchPromises.add(result);
            if (settled.normal) state.promises.set(result, settled.value);
            state.promiseCompletions.set(result, settled);
            enqueueReactions(result, settled);
          },
        });
        return true;
      }
      if (
        method === "from" &&
        node.callee.type === "MemberExpression" &&
        identity(node.callee.object, frame.environment) === "Array" &&
        !replacedMethod
      ) {
        const input = identity(node.arguments[0], frame.environment);
        if (input?.type === "ArrayExpression") {
          const elements = expand(arrayElements(input), frame.environment);
          if (node.arguments[1]) {
            const mapped: AnyNode[] = [];
            for (const [index, element] of elements.entries()) {
              const call = {
                type: "CallExpression",
                callee: identity(node.arguments[1], frame.environment),
                arguments: [
                  identity(element, frame.environment),
                  { type: "Literal", value: index },
                ],
              };
              if (visit(call, identity(node.arguments[2], frame.environment)) === false)
                return false;
              mapped.push(state.returned.get(call));
            }
            state.returned.set(node, { type: "ArrayExpression", elements: mapped });
          } else state.returned.set(node, { type: "ArrayExpression", elements });
          return true;
        }
      }
      if (
        (method === "addEventListener" || method === "removeEventListener") &&
        !(node.callee.type === "Identifier" && state.resolve(node.callee))
      ) {
        const receiver =
          node.callee.type === "Identifier"
            ? (state.resolve(node.callee) ?? "window")
            : receiverIdentity(node.callee.object, frame.environment);
        const eventValue = identity(node.arguments[0], frame.environment);
        const event =
          eventValue?.type === "TemplateLiteral" && eventValue.expressions.length === 0
            ? eventValue.quasis[0].value.cooked
            : (eventValue?.value ?? eventValue);
        const handler = receiverIdentity(node.arguments[1], frame.environment);
        if (method === "addEventListener" && (handler === undefined || handler?.value === null))
          return true;
        const listenerOptions = identity(node.arguments[2], frame.environment);
        const captureDescriptor = effectiveProperties(listenerOptions, frame.environment).get(
          "capture",
        );
        const captureCompletion =
          captureDescriptor?.accessor &&
          captureDescriptor.property.kind === "get" &&
          !state.properties.get(listenerOptions)?.has("capture")
            ? inspect(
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
          frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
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
          const descriptor = effectiveProperties(listenerOptions, frame.environment).get("once");
          const onceCompletion =
            descriptor?.accessor &&
            descriptor.property.kind === "get" &&
            !state.properties.get(listenerOptions)?.has("once")
              ? inspect(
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
            frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
          }
          if (onceCompletion && !onceCompletion.normal) return false;
          const once = onceCompletion
            ? onceCompletion.value
            : identity(
                {
                  type: "MemberExpression",
                  object: listenerOptions,
                  property: { type: "Identifier", name: "once" },
                  computed: false,
                },
                frame.environment,
              );
          const passiveDescriptor = effectiveProperties(listenerOptions, frame.environment).get(
            "passive",
          );
          const passiveCompletion =
            passiveDescriptor?.accessor &&
            passiveDescriptor.property.kind === "get" &&
            !state.properties.get(listenerOptions)?.has("passive")
              ? inspect(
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
            frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
          }
          if (passiveCompletion && !passiveCompletion.normal) return false;
          const signalDescriptor = effectiveProperties(listenerOptions, frame.environment).get(
            "signal",
          );
          const signalCompletion =
            signalDescriptor?.accessor &&
            signalDescriptor.property.kind === "get" &&
            !state.properties.get(listenerOptions)?.has("signal")
              ? inspect(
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
            frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
          }
          if (signalCompletion && !signalCompletion.normal) return false;
          const signal = signalCompletion
            ? signalCompletion.value
            : identity(
                {
                  type: "MemberExpression",
                  object: listenerOptions,
                  property: { type: "Identifier", name: "signal" },
                  computed: false,
                },
                frame.environment,
              );
          const controller =
            signal?.type === "MemberExpression" && propertyKey(signal) === "signal"
              ? identity(signal.object, frame.environment)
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
      }
      if (method === "abort" && !replacedMethod) {
        const controller = identity(node.callee.object, frame.environment);
        state.abortedControllers.set(controller, [
          ...(state.abortedControllers.get(controller) ?? []),
          new Map(state.currentPath),
        ]);
        for (const listener of state.listeners) {
          if (listener.controller && listener.controller === controller)
            state.cleaned.add(listener.value);
        }
      }
      for (const resource of state.resources) {
        if (resource.kind === "listener") continue;
        const receiver = resource.method ? node.callee.object : node.arguments[0];
        const matches = resource.method
          ? propertyKey(node.callee) === resource.cleanup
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
          (identity(receiver, frame.environment) === resource.value ||
            state.alternatives
              .get(identity(receiver, frame.environment))
              ?.includes(resource.value)) &&
          (!global || !state.resolve(global) || globalAlias || typeof calleeValue === "string")
        )
          state.cleaned.add(resource.value);
      }
      const array =
        node.callee.type === "MemberExpression"
          ? identity(node.callee.object, frame.environment)
          : undefined;
      if (state.mapCollections.has(array) && !replacedMethod) {
        const entries = arrayElements(array);
        if (method === "get") {
          const key = identity(node.arguments[0], frame.environment);
          const entry = entries.find(
            (item: AnyNode) => item && sameMapKey(arrayElements(item)[0], key),
          );
          state.returned.set(node, entry ? arrayElements(entry)[1] : undefined);
          return true;
        }
        if (method === "set") {
          const key = identity(node.arguments[0], frame.environment);
          const value = identity(node.arguments[1], frame.environment);
          const index = entries.findIndex(
            (entry: AnyNode) => entry && sameMapKey(arrayElements(entry)[0], key),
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
          const key = identity(node.arguments[0], frame.environment);
          const deleted = entries.some(
            (entry: AnyNode) => entry && sameMapKey(arrayElements(entry)[0], key),
          );
          const stored = new Map<string, AnyNode>();
          entries.forEach((entry: AnyNode, index: number) =>
            stored.set(
              String(index),
              method === "clear" || (entry && sameMapKey(arrayElements(entry)[0], key))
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
          for (let position = 0; position < arrayElements(array).length; position++) {
            if (position >= iterationLimit) {
              state.truncatedSetIteration ||= arrayElements(array)
                .slice(position)
                .some(
                  (entry: AnyNode) =>
                    entry &&
                    state.resources.some(
                      (resource) =>
                        resource.value === arrayElements(entry)[1] &&
                        !state.cleaned.has(resource.value),
                    ),
                );
              break;
            }
            const entry = arrayElements(array)[position];
            if (!entry) continue;
            const [key, value] = arrayElements(entry);
            if (
              visit(
                {
                  type: "CallExpression",
                  callee: identity(node.arguments[0], frame.environment),
                  arguments: [value, key, array],
                },
                identity(node.arguments[1], frame.environment),
              ) === false
            )
              return false;
          }
          return true;
        }
      }
      if (state.setCollections.has(array) && !replacedMethod) {
        const elements = arrayElements(array);
        if (method === "add") {
          const value = identity(node.arguments[0], frame.environment);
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
          const value = identity(node.arguments[0], frame.environment);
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
              callee: identity(node.arguments[0], frame.environment),
              arguments: [element, element, array],
            };
            if (visit(call, identity(node.arguments[1], frame.environment)) === false) {
              active.pop();
              return false;
            }
          }
          active.pop();
          return true;
        }
      }
      if (
        array?.type === "ArrayExpression" &&
        !state.arrayChoices.has(array) &&
        !replacedMethod &&
        method === "at"
      ) {
        const index = identity(node.arguments[0], frame.environment);
        if (index?.type === "Literal" && Number.isInteger(index.value)) {
          const elements = arrayElements(array);
          const position = index.value < 0 ? elements.length + index.value : index.value;
          state.returned.set(
            node,
            identity(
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
          identity(argument, frame.environment),
        );
        if (
          indices.every(
            (index: AnyNode) => index?.type === "Literal" && Number.isInteger(index.value),
          )
        )
          state.returned.set(node, {
            type: "ArrayExpression",
            elements: arrayElements(array).slice(indices[0]?.value, indices[1]?.value),
          });
        return true;
      }
      if (state.arrayChoices.has(array) && !replacedMethod) {
        const before = snapshot();
        const parentPath = state.currentPath;
        const resultBinding = {};
        let merged: Snapshot | undefined;
        let continues = true;
        for (const choice of state.arrayChoices.get(array)!) {
          restore(before);
          state.currentPath = choice.path;
          const call = { ...node, callee: { ...node.callee, object: choice.array } };
          continues = visit(call, receiver) !== false && continues;
          frame.environment.set(resultBinding, state.returned.get(call));
          const after = snapshot();
          if (merged) merge(merged, after);
          merged = snapshot();
        }
        state.currentPath = parentPath;
        state.returned.set(node, frame.environment.get(resultBinding));
        frame.environment.delete(resultBinding);
        return continues;
      }
      if (
        array?.type === "ArrayExpression" &&
        !replacedMethod &&
        ["pop", "shift", "splice", "unshift", "reverse", "sort", "fill", "copyWithin"].includes(
          method!,
        )
      ) {
        const elements = [...arrayElements(array)];
        const args = node.arguments.map((argument: AnyNode) =>
          identity(argument, frame.environment),
        );
        let result: AnyNode;
        if (method === "pop") result = elements.pop();
        else if (method === "shift") result = elements.shift();
        else if (method === "unshift")
          result = { type: "Literal", value: elements.unshift(...args) };
        else if (method === "reverse") {
          elements.reverse();
          result = array;
        } else if (method === "sort") {
          const sortable = elements.filter(
            (element) =>
              element &&
              identity(element, frame.environment) !== "undefined" &&
              !(element.type === "Literal" && element.value === undefined),
          );
          if (sortable.length > 1 && args[0]) {
            const resourceStart = state.resources.length;
            state.loopDepth++;
            const completion = inspect(args[0], [{}, {}], frame.environment, frame.module);
            state.loopDepth--;
            for (const resource of state.resources.slice(resourceStart))
              if (state.cleaned.has(resource.value)) state.repeated.delete(resource.value);
            if (completion.abrupt) {
              frame.abrupt = true;
              frame.exits.push(new Set(state.cleaned));
              frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
              frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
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
      if (array?.type === "ArrayExpression" && !replacedMethod && method === "push") {
        const elements = arrayElements(array);
        if (
          elements.some((element) => element?.type === "SpreadElement") ||
          node.arguments.some((argument: AnyNode) => argument.type === "SpreadElement")
        )
          return true;
        if (!state.properties.has(array)) state.properties.set(array, new Map());
        const stored = state.properties.get(array)!;
        for (const [index, argument] of node.arguments.entries())
          stored.set(String(elements.length + index), identity(argument, frame.environment));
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
        const elements: AnyNode[] = [];
        let knownSelection = true;
        let accumulator = identity(node.arguments[1], frame.environment);
        let hasAccumulator = node.arguments.length > 1;
        const searching = ["find", "findIndex", "findLast", "findLastIndex"].includes(method!);
        let selected: AnyNode = {
          type: "Literal",
          value: method?.endsWith("Index") ? -1 : undefined,
        };
        const reducing = method === "reduce" || method === "reduceRight";
        const entries = [...expand(arrayElements(array), frame.environment).entries()];
        if (["reduceRight", "findLast", "findLastIndex"].includes(method!)) entries.reverse();
        let optionalTail: Snapshot | undefined;
        for (const [index] of entries) {
          const current = arrayElements(array);
          const element = current.some((item) => item?.type === "SpreadElement")
            ? expand(current, frame.environment)[index]
            : current[index];
          if ((!element && !searching) || element?.type === "SpreadElement") continue;
          if (reducing && !hasAccumulator) {
            accumulator = identity(element, frame.environment);
            hasAccumulator = true;
            continue;
          }
          const call = {
            type: "CallExpression",
            callee: identity(node.arguments[0], frame.environment),
            arguments: [
              identity(element ?? undefined, frame.environment),
              { type: "Literal", value: index },
              array,
            ],
          };
          if (reducing) call.arguments.unshift(accumulator);
          if (
            visit(call, reducing ? undefined : identity(node.arguments[1], frame.environment)) ===
            false
          )
            return false;
          const result = state.returned.get(call);
          if (reducing) accumulator = result;
          if (
            ["some", "every", "find", "findIndex", "findLast", "findLastIndex"].includes(method!)
          ) {
            const known = result?.type === "Literal" || state.promises.has(result);
            const truthy = state.promises.has(result) || Boolean(result?.value);
            if (known && (method === "every" ? !truthy : truthy)) {
              if (searching)
                selected = optionalTail
                  ? {}
                  : method?.endsWith("Index")
                    ? { type: "Literal", value: index }
                    : identity(element, frame.environment);
              break;
            }
            if (!known) {
              if (optionalTail) merge(optionalTail, snapshot());
              optionalTail = snapshot();
            }
          }
          if (method === "filter") {
            if (result?.type === "Literal") {
              if (result.value) elements.push(identity(element, frame.environment));
            } else knownSelection = false;
          } else if (method === "flatMap" && result?.type === "ArrayExpression") {
            elements.push(...arrayElements(result).filter((element) => element != null));
          } else elements.push(result);
        }
        if (optionalTail) merge(optionalTail, snapshot());
        if (searching) state.returned.set(node, optionalTail ? {} : selected);
        if (reducing) state.returned.set(node, accumulator);
        if (method === "map" || method === "flatMap" || (method === "filter" && knownSelection))
          state.returned.set(node, { type: "ArrayExpression", elements });
        return true;
      }
      const completion =
        node.callee.type === "Super"
          ? (state.superConstructors.get(frame.environment.get(state.thisBinding))?.(
              node.arguments.map((arg: AnyNode) => identity(arg, frame.environment)),
            ) ?? { normal: true, abrupt: false })
          : inspectEvaluatedCall(
              node.callee,
              node.arguments,
              frame.environment,
              frame.module,
              receiver,
            );
      if (completion.value) {
        state.returned.set(node, completion.value);
        if (node.callee.type === "Super")
          frame.environment.set(state.thisBinding, completion.value);
      }
      if (completion.abrupt) {
        frame.abrupt = true;
        frame.exits.push(new Set(state.cleaned));
        frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
        frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
      }
      return completion.normal;
    };
    const snapshot = () => ({
      path: new Map(state.currentPath),
      disposers: [...state.disposers],
      cleaned: new Set(state.cleaned),
      values: new Map(frame.environment),
      properties: new Map([...state.properties].map(([key, entries]) => [key, new Map(entries)])),
    });
    const restore = (checkpoint: Snapshot) => {
      state.disposers = [...checkpoint.disposers];
      state.cleaned.clear();
      for (const value of checkpoint.cleaned) state.cleaned.add(value);
      frame.environment.clear();
      for (const [key, value] of checkpoint.values) frame.environment.set(key, value);
      state.properties.clear();
      for (const [key, entries] of checkpoint.properties)
        state.properties.set(key, new Map(entries));
    };
    const merge = (left: Snapshot, right: Snapshot) => {
      restore(left);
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
                  elements: arrayElements(a, left.properties).map((item) =>
                    identity(item, left.values),
                  ),
                },
                path: left.path,
              },
            ]),
            ...(state.arrayChoices.get(b) ?? [
              {
                array: {
                  type: "ArrayExpression",
                  elements: arrayElements(b, right.properties).map((item) =>
                    identity(item, right.values),
                  ),
                },
                path: right.path,
              },
            ]),
          ]);
          const first = arrayElements(a, left.properties);
          const second = arrayElements(b, right.properties);
          for (let index = 0; index < Math.max(first.length, second.length); index++)
            value.elements.push(
              mergeValue(
                identity(first[index], left.values),
                identity(second[index], right.values),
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
                identity(property.value, checkpoint.values),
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
    };
    const branch = (
      left: AnyNode,
      right: AnyNode,
      expression?: AnyNode,
      includeAbrupt = false,
      catches = false,
      condition?: AnyNode,
    ): boolean => {
      const resourceStart = state.resources.length;
      const before = snapshot();
      const parentPath = state.currentPath;
      let inverted = false;
      condition = unwrapResourceExpression(condition);
      while (condition?.type === "UnaryExpression" && condition.operator === "!") {
        inverted = !inverted;
        condition = unwrapResourceExpression(condition.argument);
      }
      const conditionValue = ["Identifier", "MemberExpression"].includes(condition?.type)
        ? identity(condition, frame.environment)
        : undefined;
      if (conditionValue !== undefined && !state.conditions.has(conditionValue))
        state.conditions.set(conditionValue, {});
      const choice = state.conditions.get(conditionValue) ?? {};
      if (parentPath.has(choice)) {
        const selected = parentPath.get(choice) === !inverted ? left : right;
        const continues = walk(selected);
        if (expression) state.returned.set(expression, identity(selected, frame.environment));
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
      const leftContinues = walk(left);
      const leftExits = frame.exits.slice(firstExit);
      const leftAbrupt = frame.abrupt;
      frame.abrupt = beforeAbrupt;
      const leftValue = identity(left, frame.environment);
      const afterLeft = snapshot();
      restore(before);
      if (catches) {
        const throws = leftExits.filter((exit) => frame.thrownExits.has(exit));
        if (!throws.length) {
          restore(afterLeft);
          state.currentPath = parentPath;
          frame.abrupt ||= leftAbrupt;
          return leftContinues;
        }
        restore(frame.throwStates.get(throws[0])!);
        for (const exit of throws.slice(1)) merge(snapshot(), frame.throwStates.get(exit)!);
      }
      selectPath(inverted);
      const rightContinues = walk(right);
      frame.abrupt ||=
        leftAbrupt && (!catches || leftExits.some((exit) => !frame.thrownExits.has(exit)));
      const rightValue = identity(right, frame.environment);
      const afterRight = snapshot();
      const arrayExpression =
        expression &&
        leftValue?.type === "ArrayExpression" &&
        rightValue?.type === "ArrayExpression";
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
        const created = new Set(
          state.resources.slice(resourceStart).map((resource) => resource.value),
        );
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
      if (caughtThrowOnly) restore(afterRight);
      else if (includeAbrupt || (leftContinues && rightContinues)) merge(afterLeft, afterRight);
      else if (leftContinues) restore(afterLeft);
      if (arrayExpression) {
        state.returned.set(expression, frame.environment.get(expression));
        frame.environment.delete(expression);
      }
      if (leftContinues !== rightContinues)
        state.currentPath = new Map(leftContinues ? afterLeft.path : afterRight.path);
      return leftContinues || rightContinues;
    };
    const resumeExpression = (node: AnyNode, captured: Map<AnyNode, AnyNode>): AnyNode => {
      if (!node || typeof node !== "object") return node;
      if (Array.isArray(node)) return node.map((child) => resumeExpression(child, captured));
      if (node.type === "AwaitExpression" || frame.completed.has(node)) {
        const saved = { type: "Identifier", name: "__doctorAwaitValue" };
        state.returned.set(
          saved,
          node.type === "AwaitExpression" ? node : identity(node, captured),
        );
        return saved;
      }
      return Object.fromEntries(
        Object.entries(node)
          .filter(([key]) => key !== "__doctorParent")
          .map(([key, child]) => [key, resumeExpression(child, captured)]),
      );
    };
    let walk: (node: AnyNode) => boolean;
    const walkNode = (node: AnyNode): boolean => {
      if (!node || typeof node !== "object") return true;
      if (Array.isArray(node)) return node.every(walk);
      if (typeof node.type !== "string") return true;
      if (node.type === "Program" || node.type === "BlockStatement") {
        for (const [index, statement] of node.body.entries()) {
          const continues = walk(statement);
          if (frame.pendingAwait) {
            const awaited = frame.pendingAwait;
            frame.pendingAwait = undefined;
            frame.suspendedAwait = awaited;
            if (!continues || index + 1 < node.body.length || frame.resultPromise) {
              const captured = new Map(frame.environment);
              const callback = {
                type: "ArrowFunctionExpression",
                params: [],
                body: {
                  type: "BlockStatement",
                  body: [
                    ...(!continues ? [resumeExpression(statement, captured)] : []),
                    ...node.body.slice(index + 1),
                  ],
                },
              };
              if (state.pendingUserPromises.has(awaited)) {
                const reactions = state.pendingPromiseReactions.get(awaited) ?? [];
                reactions.push({
                  fulfilled: callback,
                  environment: captured,
                  result: frame.resultPromise ?? {},
                  resumeAwait: true,
                });
                state.pendingPromiseReactions.set(awaited, reactions);
              } else state.lateReactions.push({ callback, args: [], environment: captured });
            }
            return true;
          }
          if (!continues) return false;
        }
        return true;
      }
      if (
        ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node.type)
      ) {
        if (node.type !== "FunctionDeclaration" || frame.environment !== state.values) {
          const closure = {};
          state.lexicalEnvironments.set(closure, frame.environment);
          if (node.type === "ArrowFunctionExpression")
            state.lexicalReceivers.set(closure, frame.environment.get(state.thisBinding));
          state.callbacks.set(closure, node);
          if (node.type === "FunctionDeclaration") state.callbacks.set(node.id, closure);
          else state.returned.set(node, closure);
        }
        visit(node);
        return true;
      }
      if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
        if (node.id) frame.environment.set(state.resolve(node.id), node);
        if (!state.properties.has(node)) state.properties.set(node, new Map());
        for (const field of node.body.body) {
          if (
            field.static &&
            field.type === "MethodDefinition" &&
            ["method", "get", "set"].includes(field.kind)
          ) {
            const key = field.computed
              ? identity(field.key, frame.environment)?.value
              : (field.key?.name ?? field.key?.value);
            if (key !== undefined) {
              if (field.kind === "get" || field.kind === "set") {
                const accessors = field.kind === "get" ? state.classGetters : state.classSetters;
                if (!accessors.has(node)) accessors.set(node, new Map());
                accessors.get(node)!.set(String(key), field.value);
              } else state.properties.get(node)!.set(String(key), field.value);
            }
          }
        }
        if (!walk(node.superClass)) return false;
        const superclass = identity(node.superClass, frame.environment);
        for (const [key, value] of state.properties.get(superclass) ?? []) {
          if (
            !state.properties.get(node)!.has(key) &&
            !state.classGetters.get(node)?.has(key) &&
            !state.classSetters.get(node)?.has(key)
          )
            state.properties.get(node)!.set(key, value);
        }
        for (const [key, getter] of state.classGetters.get(superclass) ?? []) {
          if (
            !state.properties.get(node)!.has(key) &&
            !state.classGetters.get(node)?.has(key) &&
            !state.classSetters.get(node)?.has(key)
          ) {
            if (!state.classGetters.has(node)) state.classGetters.set(node, new Map());
            state.classGetters.get(node)!.set(key, getter);
          }
        }
        for (const [key, setter] of state.classSetters.get(superclass) ?? []) {
          if (
            !state.properties.get(node)!.has(key) &&
            !state.classGetters.get(node)?.has(key) &&
            !state.classSetters.get(node)?.has(key)
          ) {
            if (!state.classSetters.has(node)) state.classSetters.set(node, new Map());
            state.classSetters.get(node)!.set(key, setter);
          }
        }
        const walkStatic = (field: AnyNode, key?: string): boolean => {
          const hadReceiver = frame.environment.has(state.thisBinding);
          const receiver = frame.environment.get(state.thisBinding);
          frame.environment.set(state.thisBinding, node);
          try {
            if (field.type === "PropertyDefinition") {
              if (!walk(field.value)) return false;
              if (key !== undefined)
                state.properties
                  .get(node)!
                  .set(String(key), identity(field.value, frame.environment));
              return true;
            }
            return walk(field);
          } finally {
            if (hadReceiver) frame.environment.set(state.thisBinding, receiver);
            else frame.environment.delete(state.thisBinding);
          }
        };
        for (const field of node.body.body) {
          if (field.computed && !walk(field.key)) return false;
          if (field.type === "PropertyDefinition" && field.static) {
            const key = field.computed
              ? identity(field.key, frame.environment)?.value
              : (field.key?.name ?? field.key?.value);
            if (!walkStatic(field, key)) return false;
          } else if (field.type === "StaticBlock" && !walkStatic(field)) return false;
        }
        return true;
      }
      if (node.type === "ObjectExpression") {
        const spreadGetters = (source: AnyNode): boolean => {
          for (const [key, { property, receiver, accessor }] of effectiveProperties(
            source,
            frame.environment,
          )) {
            if (!accessor || property.kind !== "get") continue;
            const completion = inspect(
              property.value,
              [],
              frame.environment,
              frame.module,
              receiver,
            );
            if (!completion.normal) return false;
            if (!state.properties.has(node)) state.properties.set(node, new Map());
            state.properties.get(node)!.set(key, completion.value);
          }
          return true;
        };
        for (const property of node.properties) {
          if (!walk(property)) return false;
          if (property.type === "SpreadElement" && !spreadGetters(property.argument)) return false;
          if (property.type === "Property") {
            const key = definitionKey(property, frame.environment);
            if (key !== undefined && state.properties.get(node)?.has(key))
              state.properties.get(node)!.set(key, identity(property.value, frame.environment));
          }
        }
        return true;
      }
      if (node.type === "NewExpression") {
        if (!walk(node.callee)) return false;
        const value = identity(node.callee, frame.environment);
        const target = state.callbacks.get(value) ?? value;
        if (value === "Map" && !state.resolve(node.callee)) {
          if (!walk(node.arguments)) return false;
          const source = identity(node.arguments[0], frame.environment);
          if (!source || source?.type === "ArrayExpression") {
            const entries: AnyNode[] = [];
            for (const entry of source ? expand(arrayElements(source), frame.environment) : []) {
              const known = identity(entry, frame.environment);
              if (known?.type !== "ArrayExpression") return true;
              const [key, item] = arrayElements(known);
              const index = entries.findIndex((existing) =>
                sameMapKey(arrayElements(existing)[0], identity(key, frame.environment)),
              );
              const updated = {
                type: "ArrayExpression",
                elements: [identity(key, frame.environment), identity(item, frame.environment)],
              };
              if (index < 0) entries.push(updated);
              else entries[index] = updated;
            }
            const collection = {
              type: "ArrayExpression",
              elements: entries,
            };
            state.mapCollections.add(collection);
            state.returned.set(node, collection);
          }
          return true;
        }
        if (value === "Set" && !state.resolve(node.callee) && !node.arguments[0]) {
          const collection = { type: "ArrayExpression", elements: [] };
          state.setCollections.add(collection);
          state.returned.set(node, collection);
          return true;
        }
        if (value === "Set" && !state.resolve(node.callee)) {
          if (!walk(node.arguments)) return false;
          const source = identity(node.arguments[0], frame.environment);
          if (source?.type === "ArrayExpression") {
            const collection = {
              type: "ArrayExpression",
              elements: expand(arrayElements(source), frame.environment)
                .map((element: AnyNode) => identity(element, frame.environment))
                .filter(
                  (element: AnyNode, index: number, elements: AnyNode[]) =>
                    elements.findIndex((other) => sameMapKey(element, other)) === index,
                ),
            };
            state.setCollections.add(collection);
            state.returned.set(node, collection);
          }
          return true;
        }
        if (
          value === "Promise" ||
          (value?.type === "MemberExpression" &&
            propertyKey(value) === "Promise" &&
            ["window", "globalThis", "self"].includes(identity(value.object, frame.environment)))
        ) {
          if (!walk(node.arguments)) return false;
          const promise = {};
          state.pendingUserPromises.add(promise);
          const resolve = {};
          const reject = {};
          let completion: Completion = { normal: false, abrupt: false };
          const settledPaths: Map<object, boolean>[] = [];
          const alreadySettled = () => {
            const covers = (path: Map<object, boolean>): boolean => {
              if (
                settledPaths.some((settled) =>
                  [...settled].every(([condition, value]) => path.get(condition) === value),
                )
              )
                return true;
              const choice = settledPaths
                .flatMap((settled) => [...settled.keys()])
                .find((condition) => !path.has(condition));
              return (
                choice !== undefined &&
                covers(new Map(path).set(choice, true)) &&
                covers(new Map(path).set(choice, false))
              );
            };
            return covers(state.currentPath);
          };
          state.promiseSettlers.set(resolve, (value) => {
            if (alreadySettled()) return;
            settledPaths.push(new Map(state.currentPath));
            const adopted = adoptPromise({ normal: true, abrupt: false, value });
            completion = {
              ...completion,
              normal: completion.normal || adopted.normal,
              abrupt: completion.abrupt || adopted.abrupt,
              value: adopted.value,
            };
            state.promiseCompletions.set(promise, completion);
            if (completion.normal) state.promises.set(promise, completion.value);
            enqueueReactions(promise, completion);
          });
          state.promiseSettlers.set(reject, (value) => {
            if (alreadySettled()) return;
            settledPaths.push(new Map(state.currentPath));
            completion = { ...completion, abrupt: true, value };
            state.promiseCompletions.set(promise, completion);
            enqueueReactions(promise, completion);
          });
          const executor = inspect(
            node.arguments[0],
            [resolve, reject],
            frame.environment,
            frame.module,
          );
          if (executor.abrupt && !alreadySettled()) completion.abrupt = true;
          state.promiseCompletions.set(promise, completion);
          if (completion.normal) state.promises.set(promise, completion.value);
          state.returned.set(node, promise);
          return true;
        }
        if (
          [
            "ClassDeclaration",
            "ClassExpression",
            "FunctionDeclaration",
            "FunctionExpression",
          ].includes(target?.type) &&
          !target.async &&
          !target.generator
        ) {
          if (!walk(node.arguments)) return false;
          const constructing = new Set<AnyNode>();
          const construct = (
            target: AnyNode,
            args: AnyNode[],
            allocated: AnyNode = {},
          ): Completion => {
            if (constructing.has(target)) return { normal: false, abrupt: true };
            constructing.add(target);
            let instance: AnyNode = allocated;
            state.properties.set(instance, new Map());
            const local = new Map(frame.environment);
            local.set(state.thisBinding, instance);
            const fields = ["ClassDeclaration", "ClassExpression"].includes(target.type)
              ? target.body.body
              : [];
            const initialize = (): Completion => {
              for (const field of fields) {
                if (field.static) continue;
                const key = field.computed
                  ? identity(field.key, local)?.value
                  : (field.key?.name ?? field.key?.value);
                if (field.type === "PropertyDefinition") {
                  if (field.value) {
                    const completion = evaluate(field.value, local, frame.module);
                    if (!completion.normal) return completion;
                  }
                  if (key !== undefined)
                    state.properties.get(instance)!.set(key, identity(field.value, local));
                } else if (key !== undefined && ["get", "set"].includes(field.kind)) {
                  const accessors = field.kind === "get" ? state.classGetters : state.classSetters;
                  if (!accessors.has(instance)) accessors.set(instance, new Map());
                  accessors.get(instance)!.set(String(key), field.value);
                } else if (key !== undefined && field.kind !== "constructor") {
                  state.properties.get(instance)!.set(key, field.value);
                }
              }
              return { normal: true, abrupt: false };
            };
            const baseValue = identity(target.superClass, frame.environment);
            const base = state.callbacks.get(baseValue) ?? baseValue;
            const derived = Boolean(target.superClass);
            const constructableBase =
              [
                "ClassDeclaration",
                "ClassExpression",
                "FunctionDeclaration",
                "FunctionExpression",
              ].includes(base?.type) &&
              !base.async &&
              !base.generator;
            const builtInResource =
              !constructableBase && ["WebSocket", "EventSource"].includes(base);
            const initializeBase = (baseArgs: AnyNode[]): Completion => {
              const completion = constructableBase
                ? construct(base, baseArgs, instance)
                : { normal: true, abrupt: false };
              if (!completion.normal) return completion;
              if (builtInResource) {
                state.resourcePaths.set(instance, new Map(state.currentPath));
                state.resources.push({
                  value: instance,
                  kind: base,
                  cleanup: "close",
                  method: true,
                });
              }
              if (completion.value) {
                instance = completion.value;
                local.set(state.thisBinding, instance);
                if (!state.properties.has(instance)) state.properties.set(instance, new Map());
              }
              const initialized = initialize();
              return initialized.normal ? completion : initialized;
            };
            const constructor =
              fields.find((field: AnyNode) => field.kind === "constructor")?.value ??
              (["FunctionDeclaration", "FunctionExpression"].includes(target.type)
                ? target
                : undefined);
            let completion: Completion = { normal: true, abrupt: false };
            if (derived) {
              if (constructor) state.superConstructors.set(instance, initializeBase);
              else completion = initializeBase(args);
            } else completion = initialize();
            if (constructor && completion.normal)
              completion = inspect(constructor, args, frame.environment, frame.module, instance);
            state.superConstructors.delete(allocated);
            constructing.delete(target);
            const replacement = completion.value;
            const returnsUndefined =
              replacement == null ||
              replacement === "undefined" ||
              (replacement.type === "UnaryExpression" && replacement.operator === "void");
            const primitive =
              !returnsUndefined &&
              !replacement.regex &&
              [
                "Literal",
                "UnaryExpression",
                "TemplateLiteral",
                "BinaryExpression",
                "UpdateExpression",
              ].includes(replacement.type);
            if (derived && primitive) return { normal: false, abrupt: true };
            if (!returnsUndefined && !primitive) instance = replacement;
            return { ...completion, value: instance };
          };
          const completion = construct(target, node.arguments);
          state.returned.set(node, completion.value);
          if (completion.abrupt) {
            frame.abrupt = true;
            frame.exits.push(new Set(state.cleaned));
            if (frame.module) frame.exitedDisposers.push(...state.disposers);
          }
          return completion.normal;
        }
      }
      if (node.type === "PropertyDefinition" && !node.static)
        return !node.computed || walk(node.key);
      if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
        if (!walk(node.test)) return false;
        const test = identity(node.test, frame.environment);
        const constant = (expression: AnyNode): unknown => {
          const value = identity(expression, frame.environment);
          if (value?.type === "Literal") return value.value;
          if (knownTruthyResource(value)) return true;
          if (value?.type === "UnaryExpression" && value.operator === "typeof") {
            const argument = identity(value.argument, frame.environment);
            if (argument?.type === "Literal") return typeof argument.value;
            if (knownTruthyResource(argument))
              return state.resources.some(
                (resource) =>
                  resource.value === argument && ["interval", "timeout"].includes(resource.kind),
              )
                ? "number"
                : "object";
          }
          if (value?.type === "UnaryExpression" && value.operator === "!") {
            const argument = constant(value.argument);
            if (argument !== undefined) return !argument;
          }
          if (value?.type === "BinaryExpression") {
            const left = constant(value.left);
            const right = constant(value.right);
            if (left === undefined || right === undefined) {
              if (
                ["===", "!==", "==", "!="].includes(value.operator) &&
                ((knownTruthyResource(identity(value.left, frame.environment)) && right === null) ||
                  (knownTruthyResource(identity(value.right, frame.environment)) && left === null))
              )
                return value.operator === "!==" || value.operator === "!=";
              return undefined;
            }
            if (value.operator === "===") return left === right;
            if (value.operator === "!==") return left !== right;
            if (value.operator === "==") return left == right;
            if (value.operator === "!=") return left != right;
          }
          return undefined;
        };
        const known = constant(node.test);
        if (
          known !== undefined ||
          memberPath(node.test) === "import.meta.hot" ||
          knownTruthyResource(test)
        ) {
          const selected = known !== undefined && !known ? node.alternate : node.consequent;
          const continues = walk(selected);
          if (node.type === "ConditionalExpression")
            state.returned.set(node, identity(selected, frame.environment));
          return continues;
        }
        return branch(
          node.consequent,
          node.alternate,
          node.type === "ConditionalExpression" ? node : undefined,
          false,
          false,
          node.test,
        );
      }
      if (node.type === "LabeledStatement") {
        const breaks: { exit: Set<AnyNode>; state: Snapshot }[] = [];
        frame.labels.set(node.label.name, breaks);
        const continues = walk(node.body);
        frame.labels.delete(node.label.name);
        if (!continues && breaks.length) restore(breaks[0].state);
        for (const item of breaks) {
          merge(snapshot(), item.state);
          frame.exits.splice(frame.exits.indexOf(item.exit), 1);
        }
        return continues || breaks.length > 0;
      }
      if (node.type === "AssignmentExpression" && ["||=", "&&=", "??="].includes(node.operator)) {
        if (!walk(node.left)) return false;
        const left = identity(node.left, frame.environment);
        const resource = knownTruthyResource(left);
        const known = resource || left?.type === "Literal" || left == null || left === "undefined";
        const assignment = { ...node, operator: "=" };
        if (!known) return branch(assignment, null);
        const value = resource ? true : left?.value;
        const useRight =
          node.operator === "&&="
            ? Boolean(value)
            : node.operator === "||="
              ? !value
              : value == null;
        if (useRight && !walk(assignment)) return false;
        state.returned.set(node, useRight ? identity(node.right, frame.environment) : left);
        return true;
      }
      if (node.type === "LogicalExpression") {
        if (!walk(node.left)) return false;
        if (memberPath(node.left) === "import.meta.hot" && node.operator === "&&")
          return walk(node.right);
        const left = identity(node.left, frame.environment);
        const known = left?.type === "Literal" || left === "undefined" || knownTruthyResource(left);
        if (known) {
          const value = knownTruthyResource(left)
            ? true
            : left === "undefined"
              ? undefined
              : left.value;
          const useRight =
            node.operator === "&&"
              ? Boolean(value)
              : node.operator === "||"
                ? !value
                : value == null;
          if (useRight && !walk(node.right)) return false;
          state.returned.set(node, useRight ? identity(node.right, frame.environment) : left);
          return true;
        }
        return branch(
          node.operator === "||" ? null : node.right,
          node.operator === "||" ? node.right : null,
          node,
          false,
          false,
          node.operator === "??" ? undefined : node.left,
        );
      }
      if (node.type === "TryStatement") {
        const priorAwait = frame.suspendedAwait;
        frame.suspendedAwait = undefined;
        const firstExit = frame.exits.length;
        const continues = branch(
          node.block,
          node.handler?.body ?? { type: "ThrowStatement" },
          undefined,
          true,
          Boolean(node.handler),
        );
        if (
          frame.suspendedAwait &&
          node.handler &&
          state.pendingUserPromises.has(frame.suspendedAwait)
        ) {
          const reactions = state.pendingPromiseReactions.get(frame.suspendedAwait) ?? [];
          reactions.push({
            rejected: {
              type: "ArrowFunctionExpression",
              params: [],
              body: node.handler.body,
            },
            environment: new Map(frame.environment),
            result: {},
            resumeAwait: true,
          });
          state.pendingPromiseReactions.set(frame.suspendedAwait, reactions);
        }
        frame.suspendedAwait = priorAwait;
        if (!node.finalizer) return continues;
        const beforeFinally = new Set(state.cleaned);
        const finalizerExit = frame.exits.length;
        const finallyContinues = walk(node.finalizer);
        for (const exit of frame.exits.slice(firstExit, finalizerExit)) {
          for (const value of state.cleaned) if (!beforeFinally.has(value)) exit.add(value);
        }
        return continues && finallyContinues;
      }
      if (node.type === "ForOfStatement") {
        if (!walk(node.right)) return false;
        const iterable = identity(node.right, frame.environment);
        if (
          iterable?.type === "ArrayExpression" &&
          !arrayElements(iterable).some((item: AnyNode) => item?.type === "SpreadElement")
        ) {
          const control = {
            node,
            loop: true,
            continues: [] as Snapshot[],
            breaks: [] as Snapshot[],
          };
          frame.controls.push(control);
          let continues = true;
          for (const element of arrayElements(iterable)) {
            bindResource(
              node.left.type === "VariableDeclaration" ? node.left.declarations[0].id : node.left,
              identity(element, frame.environment),
              frame.environment,
              frame.module,
            );
            control.continues = [];
            continues = walk(node.body);
            let next = continues ? snapshot() : undefined;
            for (const checkpoint of control.continues) {
              if (next) merge(next, checkpoint);
              else restore(checkpoint);
              next = snapshot();
            }
            if (!next) break;
            continues = true;
          }
          frame.controls.pop();
          let combined = continues ? snapshot() : undefined;
          for (const checkpoint of control.breaks) {
            if (combined) merge(combined, checkpoint);
            else restore(checkpoint);
            combined = snapshot();
          }
          return Boolean(combined);
        }
      }
      if (
        [
          "ForStatement",
          "ForInStatement",
          "ForOfStatement",
          "WhileStatement",
          "DoWhileStatement",
          "SwitchStatement",
        ].includes(node.type)
      ) {
        const pretest = node.type === "WhileStatement" || node.type === "ForStatement";
        let testResources: AnyNode[] = [];
        let mandatory = node.type === "DoWhileStatement";
        if (pretest) {
          if (!walk(node.init)) return false;
          const resourceStart = state.resources.length;
          if (!walk(node.test)) return false;
          const test = identity(node.test, frame.environment);
          if (test?.type === "Literal" && !test.value) return true;
          mandatory = !node.test || (test?.type === "Literal" && !!test.value);
          testResources = state.resources.slice(resourceStart).map((resource) => resource.value);
        }
        const loop = node.type !== "SwitchStatement";
        const control = { node, loop, continues: [] as Snapshot[] };
        frame.controls.push(control);
        const nontermination = new Set(state.cleaned);
        if (loop) {
          frame.exits.push(nontermination);
          frame.abrupt = true;
        }
        {
          const before = snapshot();
          const resourceStart = state.resources.length;
          const firstExit = frame.exits.length;
          let bodyStopped = false;
          const repeats =
            node.type !== "DoWhileStatement" ||
            node.test?.type !== "Literal" ||
            Boolean(node.test.value);
          if (loop && repeats) state.loopDepth++;
          if (node.type === "ForStatement" || node.type === "DoWhileStatement") {
            const continues = walk(node.body);
            bodyStopped = !continues && !control.continues.length;
            let updateState = continues ? snapshot() : undefined;
            for (const checkpoint of control.continues) {
              if (updateState) merge(updateState, checkpoint);
              else restore(checkpoint);
              updateState = snapshot();
            }
            if (updateState && !walk(node.type === "ForStatement" ? node.update : node.test))
              bodyStopped = true;
          } else if (loop) {
            for (const [key, child] of Object.entries(node)) {
              if (
                key !== "__doctorParent" &&
                !(node.type === "ForOfStatement" && key === "right") &&
                !(pretest && ["init", "test"].includes(key))
              )
                if (!walk(child) && key === "body") bodyStopped = !control.continues.length;
            }
          } else {
            if (!walk(node.discriminant)) {
              frame.controls.pop();
              return false;
            }
            const discriminant = identity(node.discriminant, frame.environment);
            const entries: { index: number; state: Snapshot }[] = [];
            let unmatched = true;
            for (const [index, item] of node.cases.entries()) {
              if (!item.test) continue;
              if (!walk(item.test)) {
                unmatched = false;
                break;
              }
              const test = identity(item.test, frame.environment);
              const known = discriminant?.type === "Literal" && test?.type === "Literal";
              if (!known || discriminant.value === test.value)
                entries.push({ index, state: snapshot() });
              if (known && discriminant.value === test.value) {
                unmatched = false;
                break;
              }
            }
            if (unmatched)
              entries.push({
                index: node.cases.findIndex((item: AnyNode) => !item.test),
                state: snapshot(),
              });
            let combined: Snapshot | undefined;
            for (const { index, state: checkpoint } of entries) {
              restore(checkpoint);
              if (index >= 0)
                walk(node.cases.slice(index).flatMap((item: AnyNode) => item.consequent));
              if (combined) merge(combined, snapshot());
              combined = snapshot();
            }
          }
          if (loop && repeats) state.loopDepth--;
          if (!bodyStopped) {
            for (const value of testResources) state.repeated.add(value);
          }
          frame.controls.pop();
          const iterationCleaned = state.resources
            .slice(resourceStart)
            .filter(
              (resource) =>
                state.cleaned.has(resource.value) &&
                frame.exits.slice(firstExit).every((exit) => exit.has(resource.value)),
            );
          if (bodyStopped) frame.exits.splice(frame.exits.indexOf(nontermination), 1);
          if (loop && !mandatory) merge(before, snapshot());
          if (mandatory && !bodyStopped) {
            nontermination.clear();
            for (const value of state.cleaned) nontermination.add(value);
          }
          if (loop) {
            for (const resource of iterationCleaned) {
              state.repeated.delete(resource.value);
              state.cleaned.add(resource.value);
              for (const exit of frame.exits) exit.add(resource.value);
            }
          }
        }
        return true;
      }
      if (node.type === "BreakStatement" || node.type === "ContinueStatement") {
        const target = node.type === "BreakStatement" && frame.labels.get(node.label?.name);
        if (target) {
          const exit = new Set(state.cleaned);
          frame.exits.push(exit);
          target.push({ exit, state: snapshot() });
          return false;
        }
        if (node.type === "BreakStatement" && !node.label && frame.controls.at(-1)?.breaks) {
          frame.controls.at(-1)!.breaks!.push(snapshot());
          return false;
        }
        if (node.type === "ContinueStatement") {
          const control = frame.controls.findLast(
            (item) =>
              item.loop &&
              (!node.label ||
                (item.node.__doctorParent?.type === "LabeledStatement" &&
                  item.node.__doctorParent.label.name === node.label.name)),
          );
          control?.continues.push(snapshot());
          if (control?.breaks) return false;
        }
        if (frame.controls.at(-1)?.loop || node.type === "ContinueStatement" || node.label)
          frame.exits.push(new Set(state.cleaned));
        return false;
      }
      if (
        node.type === "ChainExpression" ||
        node.type === "CallExpression" ||
        node.type === "MemberExpression"
      ) {
        if (state.optionalSkipped.delete(node)) state.returned.delete(node);
        const base =
          node.type === "ChainExpression"
            ? node.expression
            : node.type === "CallExpression"
              ? node.callee
              : node.object;
        if (!walk(base)) return false;
        const value = identity(base, frame.environment);
        if (
          (node.optional &&
            (value === undefined || (value?.type === "Literal" && value.value == null))) ||
          state.optionalSkipped.has(base)
        ) {
          if (node.type !== "ChainExpression") state.optionalSkipped.add(node);
          state.returned.set(node, { type: "Literal", value: undefined });
          return true;
        }
        if (node.type === "ChainExpression") {
          state.returned.set(node, value);
          return true;
        }
        if (node.type === "MemberExpression") {
          if (node.computed && !walk(node.property)) return false;
          const object = identity(node.object, frame.environment);
          const key = propertyKey(node, frame.environment);
          const classGetter = state.classGetters.get(object)?.get(key!);
          if (classGetter && !state.properties.get(object)?.has(key!)) {
            const completion = inspect(classGetter, [], frame.environment, frame.module, object);
            state.returned.set(node, completion.value);
            if (completion.abrupt) {
              frame.abrupt = true;
              frame.exits.push(new Set(state.cleaned));
              frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
              frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
            }
            return completion.normal;
          }
          if (object?.type === "ObjectExpression" && key !== undefined) {
            const descriptor = effectiveProperties(object, frame.environment).get(key);
            const property = descriptor?.property;
            if (
              descriptor?.accessor &&
              property?.kind === "get" &&
              !state.properties.get(object)?.has(key)
            ) {
              const completion = inspect(
                property.value,
                [],
                frame.environment,
                frame.module,
                descriptor!.receiver,
              );
              state.returned.set(node, completion.value);
              if (completion.abrupt) {
                frame.abrupt = true;
                frame.exits.push(new Set(state.cleaned));
                frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
                frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
              }
              return completion.normal;
            }
          }
          return true;
        }
        if (!walk(node.arguments)) return false;
        return visit(node) !== false;
      }
      if (node.type === "AwaitExpression") {
        if (!walk(node.argument)) return false;
        const awaited = identity(node.argument, frame.environment);
        if (!frame.asyncFunction && state.microtasks.length) drainMicrotasks();
        const completion = state.promiseCompletions.get(awaited);
        if (
          frame.asyncFunction &&
          (state.pendingFetchPromises.has(awaited) ||
            completion?.normal ||
            (state.pendingUserPromises.has(awaited) && !completion?.abrupt) ||
            !completion)
        )
          frame.pendingAwait = awaited;
        if (completion?.abrupt) {
          frame.abrupt = true;
          frame.exits.push(new Set(state.cleaned));
          frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
          frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
        }
        return !frame.pendingAwait && (completion?.normal ?? true);
      }
      if (node.type === "TaggedTemplateExpression") {
        if (!walk(node.tag) || !walk(node.quasi)) return false;
        const completion = inspect(
          node.tag,
          [{ type: "ArrayExpression", elements: [] }, ...node.quasi.expressions],
          frame.environment,
          frame.module,
        );
        if (completion.value) state.returned.set(node, completion.value);
        return completion.normal;
      }
      if (
        node.type === "AssignmentExpression" &&
        node.operator === "=" &&
        node.left.type === "MemberExpression"
      ) {
        if (!walk(node.left.object)) return false;
        if (node.left.computed && !walk(node.left.property)) return false;
        if (!walk(node.right) || visit(node) === false) return false;
        state.returned.set(node, identity(node.right, frame.environment));
        return true;
      }
      const bindsValue =
        node.type === "VariableDeclarator" ||
        node.type === "AssignmentExpression" ||
        node.type === "CallExpression" ||
        node.type === "NewExpression";
      if (!bindsValue && visit(node) === false) return false;
      for (const [key, child] of Object.entries(node)) {
        if (
          key !== "__doctorParent" &&
          !(node.type === "NewExpression" && key === "callee") &&
          !walk(child)
        )
          return false;
      }
      if (bindsValue && visit(node) === false) return false;
      if (node.type === "AssignmentExpression" && node.operator === "=")
        state.returned.set(node, identity(node.right, frame.environment));
      if (node.type === "SequenceExpression")
        state.returned.set(node, identity(node.expressions.at(-1), frame.environment));
      if (node.type === "ReturnStatement" || node.type === "ThrowStatement") {
        if (frame.module) frame.exitedDisposers.push(...state.disposers);
        frame.exits.push(new Set(state.cleaned));
        if (node.type === "ReturnStatement") {
          frame.normal = true;
          frame.returns.push(identity(node.argument, frame.environment));
          frame.returnPaths.push(new Map(state.currentPath));
        } else {
          frame.abrupt = true;
          frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
          frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot());
        }
        return false;
      }
      return true;
    };
    walk = (node) => {
      const continues = walkNode(node);
      if (continues && !frame.pendingAwait && node?.type && node.type !== "BlockStatement")
        frame.completed.add(node);
      return continues;
    };
    if (walk(root)) {
      frame.normal = true;
      frame.returns.push(
        root.type === "BlockStatement" || root.type === "Program"
          ? undefined
          : identity(root, frame.environment),
      );
      frame.returnPaths.push(new Map(state.currentPath));
      frame.exits.push(new Set(state.cleaned));
    }
    for (const value of state.cleaned) {
      if (frame.exits.some((exit) => !exit.has(value))) state.cleaned.delete(value);
    }
    if (frame.module)
      state.disposers = [...new Set([...state.disposers, ...frame.exitedDisposers])];
    let value = frame.returns[0];
    if (!frame.returns.every((item) => item === value)) {
      value = {};
      state.callbackChoices.set(
        value,
        frame.returns.flatMap((item) => state.callbackChoices.get(item) ?? [item]),
      );
      const handles = frame.returns
        .flatMap((item) => state.alternatives.get(item) ?? [item])
        .filter((handle) => state.resources.some((resource) => resource.value === handle));
      if (
        handles.every((handle) =>
          frame.returns.every(
            (item, index) =>
              (state.alternatives.get(item) ?? [item]).includes(handle) ||
              [...(state.resourcePaths.get(handle) ?? [])].some(
                ([condition, side]) =>
                  frame.returnPaths[index].has(condition) &&
                  frame.returnPaths[index].get(condition) !== side,
              ),
          ),
        )
      )
        state.alternatives.set(value, handles);
    }
    return {
      normal: frame.normal,
      abrupt: frame.abrupt,
      value,
      suspended: Boolean(frame.suspendedAwait),
    };
  }
  const drainMicrotasks = () => {
    while (state.microtasks.length) {
      const { callback, args, environment, result, resumeAwait, task } = state.microtasks.shift()!;
      if (task) {
        task();
        continue;
      }
      const completion = adoptPromise(inspect(callback, args ?? [], environment, true));
      if (resumeAwait)
        for (const binding of state.values.keys()) {
          if (environment.has(binding)) state.values.set(binding, environment.get(binding));
        }
      if (result) {
        state.promiseCompletions.set(result, completion);
        if (completion.normal) state.promises.set(result, completion.value);
        enqueueReactions(result, completion);
      }
    }
  };
  evaluate(program, state.values, true);
  drainMicrotasks();
  const captureDisposalState = () => ({
    cleaned: new Set(state.cleaned),
    values: new Map(state.values),
    properties: new Map([...state.properties].map(([key, entries]) => [key, new Map(entries)])),
    resources: [...state.resources],
    resourceCount: state.resources.length,
  });
  const restoreDisposalState = (checkpoint: DisposalState) => {
    state.cleaned.clear();
    for (const value of checkpoint.cleaned) state.cleaned.add(value);
    state.values.clear();
    for (const [key, value] of checkpoint.values) state.values.set(key, value);
    state.properties.clear();
    for (const [key, entries] of checkpoint.properties) state.properties.set(key, new Map(entries));
    state.resources.splice(0, state.resources.length, ...checkpoint.resources);
  };
  state.disposalStates = [captureDisposalState()];
  const beforeListeners = captureDisposalState();
  const fireListener = (listener: Listener) => {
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
      const beforeFiring = captureDisposalState();
      state.timerSimulationDepth = 1;
      if (listener.once) state.cleaned.add(listener.value);
      const descriptor = effectiveProperties(listener.handler, state.values).get("handleEvent");
      const classGetter = state.classGetters.get(listener.handler)?.get("handleEvent");
      const getter =
        !functionListener && !state.properties.get(listener.handler)?.has("handleEvent")
          ? classGetter
            ? inspect(classGetter, [], state.values, false, listener.handler)
            : descriptor?.accessor && descriptor.property.kind === "get"
              ? inspect(descriptor.property.value, [], state.values, false, descriptor.receiver)
              : undefined
          : undefined;
      const handler = getter
        ? getter.value
        : identity(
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
          functionListener ? listener.handler : handler,
          [event],
          state.values,
          false,
          functionListener ? listener.receiver : listener.handler,
        );
      state.timerSimulationDepth = 0;
      drainMicrotasks();
      const afterFiring = captureDisposalState();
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
  };
  const fireOrders = (remaining: Listener[]) => {
    if (state.listenerOrderCount++ >= 2048) {
      state.truncatedListenerOrders = true;
      return;
    }
    if (!remaining.length) {
      state.disposalStates.push(captureDisposalState());
      return;
    }
    const before = captureDisposalState();
    for (const [index, listener] of remaining.entries()) {
      restoreDisposalState(before);
      fireListener(listener);
      fireOrders(remaining.filter((_, position) => position !== index));
    }
    restoreDisposalState(before);
  };
  fireOrders(state.listeners);
  restoreDisposalState(beforeListeners);
  const fireSubscriptions = (checkpoint: DisposalState, depth: number) => {
    if (depth === 2) return;
    for (const { callback, environment } of state.subscriptions) {
      restoreDisposalState(checkpoint);
      state.timerSimulationDepth = 1;
      inspect(callback, [], environment);
      state.timerSimulationDepth = 0;
      drainMicrotasks();
      const emitted = captureDisposalState();
      state.disposalStates.push(emitted);
      fireSubscriptions(emitted, depth + 1);
    }
  };
  fireSubscriptions(beforeListeners, 0);
  const mayCreateResource = (node: AnyNode, seen = new Set<object>()): boolean => {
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
  };
  const hasConditionalCreation = (node: AnyNode, seen = new Set<object>()): boolean => {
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
  };
  let timerOrderCount = 0;
  let truncatedTimerOrders = false;
  for (const listenerState of state.disposalStates.slice()) {
    restoreDisposalState(listenerState);
    const fireTimeouts = (remaining: typeof state.pendingTimeouts) => {
      if (timerOrderCount++ >= 2048) {
        truncatedTimerOrders = true;
        return;
      }
      if (!remaining.length) return;
      const before = captureDisposalState();
      const knownDelays = remaining.every(
        ({ delay }) => delay?.type === "Literal" && Number.isFinite(Number(delay.value)),
      );
      const earliest = knownDelays
        ? Math.min(...remaining.map(({ delay }) => Number(delay.value)))
        : undefined;
      for (const [index, { timeout, callback, args, environment, delay }] of remaining.entries()) {
        if (knownDelays && Number(delay.value) !== earliest) continue;
        restoreDisposalState(before);
        const scheduledBefore = state.pendingTimeouts.length;
        if (
          state.resources.some((resource) => resource.value === timeout) &&
          !state.cleaned.has(timeout)
        ) {
          const listenerCount = state.listeners.length;
          state.timerSimulationDepth = 1;
          inspect(callback, args, environment, false);
          state.timerSimulationDepth = 0;
          drainMicrotasks();
          if (state.resources.find((resource) => resource.value === timeout)?.kind === "timeout")
            state.cleaned.add(timeout);
          state.disposalStates.push(captureDisposalState());
          for (const listener of state.listeners.slice(listenerCount)) fireListener(listener);
          if (state.resources.find((resource) => resource.value === timeout)?.kind === "interval") {
            for (let firing = 1; firing < 8 && !state.cleaned.has(timeout); firing++) {
              const nextListenerCount = state.listeners.length;
              inspect(callback, args, environment, false);
              drainMicrotasks();
              state.disposalStates.push(captureDisposalState());
              for (const listener of state.listeners.slice(nextListenerCount))
                fireListener(listener);
            }
            if (
              !state.cleaned.has(timeout) &&
              hasConditionalCreation(state.callbacks.get(callback) ?? callback)
            )
              truncatedTimerOrders = true;
          }
        }
        fireTimeouts([
          ...remaining.filter((_, position) => position !== index),
          ...state.pendingTimeouts.slice(scheduledBefore),
        ]);
        state.pendingTimeouts.length = scheduledBefore;
      }
      restoreDisposalState(before);
    };
    fireTimeouts(state.pendingTimeouts.slice());
  }
  let disposalLeak: string | undefined;
  for (const checkpoint of state.disposalStates) {
    restoreDisposalState(checkpoint);
    const outcomes = state.disposers.map(({ callback: disposer, path: disposerPath }) => {
      const resourceStart = state.resources.length;
      state.cleaned.clear();
      for (const value of checkpoint.cleaned) state.cleaned.add(value);
      state.values.clear();
      for (const [key, value] of checkpoint.values) state.values.set(key, value);
      state.properties.clear();
      for (const [key, entries] of checkpoint.properties)
        state.properties.set(key, new Map(entries));
      inspect(
        state.callbacks.get(disposer) && !state.lexicalEnvironments.has(disposer)
          ? state.callbacks.get(disposer)
          : disposer,
        [
          identity({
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
        const beforeReactionState = captureDisposalState();
        const beforeReaction = state.resources.length;
        inspect(callback, args, environment);
        disposalLeak ??= state.resources
          .slice(beforeReaction)
          .find(
            (resource) => state.repeated.has(resource.value) || !state.cleaned.has(resource.value),
          )?.kind;
        restoreDisposalState(beforeReactionState);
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
  }
  if (
    !disposalLeak &&
    (state.truncatedListenerOrders || state.truncatedSetIteration || truncatedTimerOrders)
  ) {
    if (mayCreateResource(program)) return "resource";
  }
  return disposalLeak ?? null;
}

function unwrapResourceExpression(node: AnyNode): AnyNode {
  while (
    node &&
    [
      "TSAsExpression",
      "TSTypeAssertion",
      "TSNonNullExpression",
      "TSSatisfiesExpression",
      "ParenthesizedExpression",
    ].includes(node.type)
  )
    node = node.expression ?? node.argument;
  return node;
}

type ResourceScope = {
  parent?: ResourceScope;
  bindings: Map<string, AnyNode>;
  functionScope: boolean;
};

function resourceBindings(program: AnyNode): (node: AnyNode) => AnyNode {
  const scopes = new WeakMap<AnyNode, ResourceScope>();
  function bind(pattern: AnyNode, scope: ResourceScope): void {
    if (!pattern) return;
    if (pattern.type === "Identifier") scope.bindings.set(pattern.name, pattern);
    else if (pattern.type === "RestElement") bind(pattern.argument, scope);
    else if (pattern.type === "AssignmentPattern") bind(pattern.left, scope);
    else if (pattern.type === "ArrayPattern")
      for (const item of pattern.elements) bind(item, scope);
    else if (pattern.type === "ObjectPattern")
      for (const item of pattern.properties)
        bind(item.type === "RestElement" ? item.argument : item.value, scope);
  }
  function index(node: AnyNode, scope: ResourceScope): void {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) index(child, scope);
      return;
    }
    if (typeof node.type !== "string") return;
    if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration")
      bind(node.id, scope);
    const isFunction = [
      "ArrowFunctionExpression",
      "FunctionExpression",
      "FunctionDeclaration",
    ].includes(node.type);
    if (
      isFunction ||
      [
        "BlockStatement",
        "ClassExpression",
        "CatchClause",
        "ForStatement",
        "ForOfStatement",
        "ForInStatement",
        "SwitchStatement",
      ].includes(node.type)
    ) {
      scope = { parent: scope, bindings: new Map(), functionScope: isFunction };
      if (isFunction) {
        if (node.type === "FunctionExpression") bind(node.id, scope);
        for (const param of node.params) bind(param, scope);
      }
      if (node.type === "ClassExpression") bind(node.id, scope);
      if (node.type === "CatchClause") bind(node.param, scope);
    }
    scopes.set(node, scope);
    if (node.type === "VariableDeclaration") {
      let owner = scope;
      if (node.kind === "var") while (!owner.functionScope && owner.parent) owner = owner.parent;
      for (const declaration of node.declarations) bind(declaration.id, owner);
    }
    if (node.type === "ImportDeclaration")
      for (const specifier of node.specifiers) bind(specifier.local, scope);
    for (const [key, child] of Object.entries(node)) {
      if (key !== "__doctorParent") index(child, scope);
    }
  }
  index(program, { bindings: new Map(), functionScope: true });
  return (node) => {
    if (node?.type !== "Identifier") return undefined;
    for (let scope = scopes.get(node); scope; scope = scope.parent) {
      if (scope.bindings.has(node.name)) return scope.bindings.get(node.name);
    }
    return undefined;
  };
}

function walkEvaluation(node: AnyNode, visit: (node: AnyNode) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkEvaluation(child, visit);
    return;
  }
  if (typeof node.type !== "string") return;
  visit(node);
  if (["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node.type))
    return;
  for (const [key, child] of Object.entries(node)) {
    if (key !== "__doctorParent") walkEvaluation(child, visit);
  }
}

type PluginSource = "path" | "import" | "typed";

function pluginSource(path: string, program: AnyNode): PluginSource | null {
  if (isViteConfigFile(path)) return "path";
  if (isFixturePath(path) || /\.d\.[cm]?ts$/.test(path)) return null;
  const importsVite = (program?.body ?? []).some(
    (statement: AnyNode) =>
      statement.type === "ImportDeclaration" && statement.source?.value === "vite",
  );
  return importsVite ? "import" : "typed";
}

// Modules that import Vite also hold plain objects with hook-shaped methods, so an object only
// counts as a plugin there when its hooks are functions and it is named or used as a plugin.
function isPluginObject(node: AnyNode, origin: PluginSource, program: AnyNode): boolean {
  if (node?.type !== "ObjectExpression") return false;
  const properties = node.properties ?? [];
  if (!properties.some(isPluginHookProperty)) return false;
  if (origin === "path") return true;
  // A plugin-typed position is enough evidence even when a hook comes from another module.
  if (isPluginPosition(node, program)) return true;
  return (
    origin === "import" &&
    properties.some(
      (property: AnyNode) => isPluginHookProperty(property) && isHook(property.value, program),
    ) &&
    properties.some((property: AnyNode) => (property.key?.name ?? property.key?.value) === "name")
  );
}

const PLUGIN_HOOKS = new Set([
  "config",
  "resolveId",
  "load",
  "transform",
  "generateBundle",
  "writeBundle",
]);

function isPluginHookProperty(property: AnyNode): boolean {
  return PLUGIN_HOOKS.has(property.key?.name ?? property.key?.value);
}

function isPluginPosition(node: AnyNode, program: AnyNode): boolean {
  const isPluginType = (type: AnyNode) => isVitePluginType(type, program);
  let current = node;
  let parent = node.__doctorParent;
  while (parent) {
    if (["TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion"].includes(parent.type))
      return isPluginType(parent.typeAnnotation);
    if (parent.type === "VariableDeclarator")
      return parent.init === current && isPluginType(parent.id?.typeAnnotation);
    if (parent.type === "ReturnStatement")
      return isPluginType(enclosingFunction(parent)?.returnType);
    if (parent.type === "ArrowFunctionExpression")
      return parent.body === current && isPluginType(parent.returnType);
    if (parent.type === "Property" || parent.type === "ObjectProperty") {
      if (
        current.type !== "ArrayExpression" ||
        parent.value !== current ||
        (parent.key?.name ?? parent.key?.value) !== "plugins"
      )
        return false;
      const configObject = parent.__doctorParent;
      return (
        configObject?.type === "ObjectExpression" && isViteConfigPosition(configObject, program)
      );
    }
    const passesValue =
      ["ArrayExpression", "ParenthesizedExpression", "TSNonNullExpression"].includes(parent.type) ||
      (parent.type === "ConditionalExpression" && parent.test !== current) ||
      parent.type === "LogicalExpression";
    if (!passesValue) return false;
    current = parent;
    parent = parent.__doctorParent;
  }
  return false;
}

function isViteConfigPosition(node: AnyNode, program: AnyNode): boolean {
  let current = node;
  let parent = node.__doctorParent;
  while (parent) {
    if (parent.type === "TSAsExpression" || parent.type === "TSSatisfiesExpression")
      return isViteConfigType(parent.typeAnnotation, program);
    if (parent.type === "TSTypeAssertion") return isViteConfigType(parent.typeAnnotation, program);
    if (parent.type === "VariableDeclarator")
      return parent.init === current && isViteConfigType(parent.id?.typeAnnotation, program);
    if (parent.type === "ReturnStatement")
      return isViteConfigType(enclosingFunction(parent)?.returnType, program);
    if (parent.type === "ArrowFunctionExpression")
      return parent.body === current && isViteConfigType(parent.returnType, program);
    if (parent.type === "CallExpression") {
      const callee = parent.callee;
      if (
        callee?.type === "Identifier" &&
        callee.name === "defineConfig" &&
        isImportedFromVite(callee, "defineConfig", program)
      )
        return true;
      if (
        callee?.type === "MemberExpression" &&
        !callee.computed &&
        callee.property?.name === "defineConfig" &&
        callee.object?.type === "Identifier" &&
        isImportedFromVite(callee.object, "*", program)
      )
        return true;
    }
    const passesValue =
      ["ParenthesizedExpression", "TSNonNullExpression"].includes(parent.type) ||
      (parent.type === "ConditionalExpression" && parent.test !== current) ||
      parent.type === "LogicalExpression";
    if (!passesValue) return false;
    current = parent;
    parent = parent.__doctorParent;
  }
  return false;
}

function isViteConfigType(node: AnyNode, program: AnyNode, seen = new Set<AnyNode>()): boolean {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (node.type === "TSTypeAnnotation") return isViteConfigType(node.typeAnnotation, program, seen);
  if (node.type === "TSImportType")
    return node.source?.value === "vite" && node.qualifier?.name === "UserConfig";
  if (node.type !== "TSTypeReference") return false;
  const reference = node.typeName;
  const qualified = reference?.type === "TSQualifiedName";
  if (qualified) {
    const namespace = typeBindings(program).get(reference.left?.name);
    return (
      namespace?.type === "ImportBinding" &&
      namespace.source === "vite" &&
      namespace.imported === "*" &&
      reference.right?.name === "UserConfig"
    );
  }
  const name = reference?.name;
  const binding = typeBindings(program).get(name);
  if (
    binding?.type === "ImportBinding" &&
    binding.source === "vite" &&
    binding.imported === "UserConfig"
  )
    return true;
  return (
    binding?.type === "TSTypeAliasDeclaration" &&
    isViteConfigType(binding.typeAnnotation, program, seen)
  );
}

function isImportedFromVite(identifier: AnyNode, imported: string, program: AnyNode): boolean {
  if (identifier?.type !== "Identifier") return false;
  const binding = resourceBindings(program)(identifier);
  if (!binding) return false;
  let parent = binding.__doctorParent;
  while (parent && parent.type !== "ImportDeclaration") parent = parent.__doctorParent;
  if (parent?.type !== "ImportDeclaration" || parent.source?.value !== "vite") return false;
  const specifier = binding.__doctorParent;
  const actual =
    specifier?.type === "ImportNamespaceSpecifier"
      ? "*"
      : specifier?.type === "ImportDefaultSpecifier"
        ? "default"
        : (specifier?.imported?.name ?? specifier?.imported?.value);
  return actual === imported;
}

function enclosingFunction(node: AnyNode): AnyNode {
  let current = node.__doctorParent;
  while (current && !FUNCTION_TYPES.has(current.type)) current = current.__doctorParent;
  return current;
}

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const PLUGIN_TYPE_SOURCES = /^(?:vite|rollup|rolldown)$/;
const PLUGIN_TYPE_NAMES = new Set(["Plugin", "PluginOption"]);
const typeBindingCache = new WeakMap<object, Map<string, AnyNode>>();

// Plugin types come from Vite or Rollup, directly, through an alias such as
// `type EnvPlugin = Plugin & { api: Api }`, or through an interface that extends one.
function isVitePluginType(node: AnyNode, program: AnyNode, seen = new Set<AnyNode>()): boolean {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  const recurse = (child: AnyNode) => isVitePluginType(child, program, seen);
  if (node.type === "TSTypeAnnotation") return recurse(node.typeAnnotation);
  if (node.type === "TSArrayType") return recurse(node.elementType);
  if (node.type === "TSUnionType" || node.type === "TSIntersectionType")
    return (node.types ?? []).some(recurse);
  if (node.type === "TSImportType")
    return (
      PLUGIN_TYPE_SOURCES.test(node.source?.value ?? node.argument?.literal?.value ?? "") &&
      PLUGIN_TYPE_NAMES.has(node.qualifier?.name)
    );
  const reference =
    node.type === "TSTypeReference"
      ? node.typeName
      : node.type === "TSInterfaceHeritage"
        ? node.expression
        : undefined;
  if (!reference) return false;
  if (["Promise", "Array", "ReadonlyArray"].includes(reference.name))
    return (node.typeArguments?.params ?? node.typeParameters?.params ?? []).some(recurse);
  const qualified = reference.type === "TSQualifiedName" || reference.type === "MemberExpression";
  const local = qualified ? (reference.left ?? reference.object) : reference;
  const binding = typeBindings(program).get(local?.name);
  if (binding?.type === "ImportBinding")
    return (
      PLUGIN_TYPE_SOURCES.test(binding.source) &&
      PLUGIN_TYPE_NAMES.has(
        qualified && binding.imported === "*"
          ? (reference.right ?? reference.property)?.name
          : binding.imported,
      )
    );
  if (qualified || !binding) return false;
  if (binding.type === "TSTypeAliasDeclaration") return recurse(binding.typeAnnotation);
  return (binding.extends ?? []).some(recurse);
}

function typeBindings(program: AnyNode): Map<string, AnyNode> {
  let bindings = typeBindingCache.get(program);
  if (bindings) return bindings;
  bindings = new Map();
  for (const statement of program?.body ?? []) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers ?? [])
        bindings.set(specifier.local?.name, {
          type: "ImportBinding",
          source: statement.source?.value,
          imported:
            specifier.type === "ImportNamespaceSpecifier"
              ? "*"
              : specifier.type === "ImportDefaultSpecifier"
                ? "default"
                : (specifier.imported?.name ?? specifier.imported?.value),
        });
      continue;
    }
    const declaration = statement.declaration ?? statement;
    if (["TSTypeAliasDeclaration", "TSInterfaceDeclaration"].includes(declaration?.type))
      bindings.set(declaration.id?.name, declaration);
  }
  typeBindingCache.set(program, bindings);
  return bindings;
}

// `{ name, ...(load ? { load() {} } : {}) }` builds one plugin from hook fragments.
function isSpreadFragment(node: AnyNode): boolean {
  let current = node;
  let parent = node.__doctorParent;
  while (
    ["ConditionalExpression", "LogicalExpression", "ParenthesizedExpression"].includes(
      parent?.type,
    ) &&
    parent.test !== current
  ) {
    current = parent;
    parent = parent.__doctorParent;
  }
  return parent?.type === "SpreadElement";
}

function isHook(node: AnyNode, program?: AnyNode): boolean {
  if (hookFunction(node, program)) return true;
  const value = unwrapTypeScript(node);
  return (
    value?.type === "ObjectExpression" &&
    (value.properties ?? []).some(
      (property: AnyNode) =>
        (property.key?.name ?? property.key?.value) === "handler" &&
        isHook(property.value, program),
    )
  );
}

function hookFunction(node: AnyNode, program?: AnyNode): AnyNode {
  const value = unwrapTypeScript(node);
  if (FUNCTION_TYPES.has(value?.type)) return value;
  if (value?.type === "Identifier") return localFunction(value, program);
  return undefined;
}

function unwrapTypeScript(node: AnyNode): AnyNode {
  let current = node;
  while (
    [
      "TSAsExpression",
      "TSSatisfiesExpression",
      "TSNonNullExpression",
      "TSTypeAssertion",
      "ParenthesizedExpression",
    ].includes(current?.type)
  )
    current = current.expression;
  return current;
}

const bindingResolvers = new WeakMap<object, (node: AnyNode) => AnyNode>();

// Shorthand hooks such as `{ name, transform }` count when the binding is a local function.
function localFunction(identifier: AnyNode, program: AnyNode): AnyNode {
  if (!program) return undefined;
  let resolve = bindingResolvers.get(program);
  if (!resolve) bindingResolvers.set(program, (resolve = resourceBindings(program)));
  const binding = resolve(identifier);
  const parent = binding?.__doctorParent;
  if (parent?.type === "FunctionDeclaration" && parent.id === binding) return parent;
  if (
    parent?.type === "VariableDeclarator" &&
    parent.id === binding &&
    parent.__doctorParent?.kind === "const"
  ) {
    const init = unwrapTypeScript(parent.init);
    if (FUNCTION_TYPES.has(init?.type)) return init;
  }
  return undefined;
}

function isTransformProperty(node: AnyNode): boolean {
  return (
    (node?.type === "Property" || node?.type === "ObjectProperty") &&
    (node.key?.name ?? node.key?.value) === "transform"
  );
}

function isServerSidePath(path: string): boolean {
  return /(?:^|\/)(?:src\/node|server|node|packages\/vite\/src\/node)\//.test(path);
}

function isFixturePath(path: string): boolean {
  return /(?:^|\/)(?:playground|fixtures?|test|tests|__tests__)\//.test(path);
}

function stripCommentsAndStrings(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n\r]*/g, "")
    .replace(/(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g, "");
}
