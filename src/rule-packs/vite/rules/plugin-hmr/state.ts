import type { AnyNode } from "../shared.js";

/** Returned by a handler that did not handle the node, so the caller keeps going. */
export const UNHANDLED = Symbol("unhandled");

type Resource = { value: AnyNode; kind: string; cleanup: string; method: boolean };

export type Listener = {
  receiver: AnyNode;
  event: unknown;
  handler: AnyNode;
  capture: unknown;
  controller: AnyNode;
  value: AnyNode;
  once: boolean;
  path: Map<object, boolean>;
};

export type Completion = { normal: boolean; abrupt: boolean; value?: AnyNode; suspended?: boolean };

type Disposer = { callback: AnyNode; path: Map<object, boolean> };

/** The parts of an evaluation's state that branches and loops save and restore. */
export interface Snapshot {
  path: Map<object, boolean>;
  disposers: Disposer[];
  cleaned: Set<AnyNode>;
  values: Map<AnyNode, AnyNode>;
  properties: Map<AnyNode, Map<string, AnyNode>>;
}

/** The module state saved before listeners, subscriptions and timers fire, restored between orders. */
export interface DisposalState {
  cleaned: Set<AnyNode>;
  values: Map<AnyNode, AnyNode>;
  properties: Map<AnyNode, Map<string, AnyNode>>;
  resources: Resource[];
  resourceCount: number;
}

/** Module-wide facts the HMR interpreter learns while it evaluates one module. */
export interface InterpreterState {
  /** Resolves an identifier to the declaration it binds in this module. */
  resolve: (node: AnyNode) => AnyNode;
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
  /** How many timer firing orders were tried. */
  timerOrderCount: number;
  /** Whether timer firing orders hit their limit, so the result is partial. */
  truncatedTimerOrders: boolean;
}

/** One call of `evaluate`: its inputs and how its body completed so far. */
export interface EvaluationFrame {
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
