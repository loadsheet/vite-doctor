import type { Node } from "../../../../core/ast.js";

/**
 * What the interpreter knows an expression holds: a node of the module or one it built (a
 * `Literal` length, an `ArrayExpression` result), the member path of a global it cannot resolve
 * (`"window"`, `"import.meta.hot"`), or nothing.
 */
export type Value = Node | Opaque | string | null | undefined;

/**
 * A value that has no source node and only its identity: the closure of a function, or what two
 * unlike branch values merge into. It is an empty object, so `value.type` reads `undefined`.
 */
export type Opaque = { readonly type?: undefined };

/** The bindings in scope: each binding identifier, or `state.thisBinding`, and its current value. */
export type Environment = Map<object, Value>;

/** The branch conditions taken to reach some code, by condition key, and which side of each. */
export type Path = Map<object, boolean>;

/** Returned by a handler that did not handle the node, so the caller keeps going. */
export const UNHANDLED = Symbol("unhandled");

type Resource = { value: Value; kind: string; cleanup: string; method: boolean };

/** What a listener registered for: the value of a literal event name, else the value the interpreter held. */
export type EventKey = Value | number | bigint | boolean | RegExp;

export type Listener = {
  receiver: Value;
  event: EventKey;
  handler: Value;
  capture: boolean | Value;
  controller: Value;
  value: Value;
  once: boolean;
  path: Path;
};

export type Completion = { normal: boolean; abrupt: boolean; value?: Value; suspended?: boolean };

type Disposer = { callback: Value; path: Path };

/** The parts of an evaluation's state that branches and loops save and restore. */
export interface Snapshot {
  path: Path;
  disposers: Disposer[];
  cleaned: Set<Value>;
  values: Environment;
  properties: Map<Value, Map<string, Value>>;
}

/** The module state saved before listeners, subscriptions and timers fire, restored between orders. */
export interface DisposalState {
  cleaned: Set<Value>;
  values: Environment;
  properties: Map<Value, Map<string, Value>>;
  resources: Resource[];
  resourceCount: number;
}

/** Module-wide facts the HMR interpreter learns while it evaluates one module. */
export interface InterpreterState {
  /** Resolves an identifier to the declaration it binds in this module. */
  resolve: (node: Value) => Node | undefined;
  /** Resources the module created, in creation order. */
  resources: Resource[];
  /** Resources created inside a loop, so one cleanup cannot cover every copy. */
  repeated: Set<Value>;
  /** How many loops enclose the code being evaluated. */
  loopDepth: number;
  /** Event listeners the module registered. */
  listeners: Listener[];
  /** AbortControllers aborted, with the branch paths on which they were aborted. */
  abortedControllers: Map<Value, Path[]>;
  /** Key under which an environment stores the current `this` value. */
  thisBinding: object;
  /** The `this` an arrow function captured where it was created. */
  lexicalReceivers: Map<Value, Value>;
  /** The environment a closure captured where it was created. */
  lexicalEnvironments: Map<Value, Environment>;
  /** How many function calls are being evaluated right now. */
  evaluatingCall: number;
  /** The fulfilled value of each settled promise. */
  promises: Map<Value, Value>;
  /** How each settled promise completed. */
  promiseCompletions: Map<Value, Completion>;
  /** Promises returned by `fetch` that never settle during evaluation. */
  pendingFetchPromises: Set<Value>;
  /** Promises created with `new Promise` that have not settled yet. */
  pendingUserPromises: Set<Value>;
  /** Reactions to a fetch that is still pending, run after the module finished. */
  lateReactions: {
    callback: Value;
    args: Value[];
    environment: Environment;
  }[];
  /** The microtask queue: callbacks, promise reactions and resumed awaits waiting to run. */
  microtasks: {
    callback?: Value;
    args?: Value[];
    environment: Environment;
    result?: Value;
    resumeAwait?: boolean;
    task?: () => void;
  }[];
  /** Callbacks passed to `.subscribe()`, fired after the module finished. */
  subscriptions: { callback: Value; environment: Environment }[];
  /** The resolve and reject functions handed to a `new Promise` executor. */
  promiseSettlers: Map<Value, (value: Value) => void>;
  /** Reactions waiting on a promise that has not settled yet. */
  pendingPromiseReactions: Map<
    Value,
    {
      fulfilled?: Value;
      rejected?: Value;
      finally?: Value;
      environment: Environment;
      result: Value;
      resumeAwait?: boolean;
      settled?: () => void;
    }[]
  >;
  /** Timeouts scheduled but not fired, run after the module finished. */
  pendingTimeouts: {
    timeout: Value;
    callback: Value;
    args: Value[];
    environment: Environment;
    delay: Value;
  }[];
  /** 1 while a timer callback runs after the module finished, 0 otherwise. */
  timerSimulationDepth: number;
  /** Values known to be `Set` instances. */
  setCollections: Set<Value>;
  /** Values known to be `Map` instances. */
  mapCollections: Set<Value>;
  /** Open `for...of` iterations over a set, which see values added while they run. */
  setIterations: Map<Value, Value[][]>;
  /** Whether a set iteration hit its limit, so the result is partial. */
  truncatedSetIteration: boolean;
  /** Array elements that exist only on some branch paths. */
  arrayChoices: Map<Value, { array: Value; path: Path }[]>;
  /** A value that is one of several resources, depending on the branch taken. */
  alternatives: Map<Value, Value[]>;
  /** A value that is one of several callbacks, depending on the branch taken. */
  callbackChoices: Map<Value, Value[]>;
  /** How to run the base class constructor for an instance under construction. */
  superConstructors: Map<Value, (args: Value[]) => Completion>;
  /** The module's top-level environment: each binding and its current value. */
  values: Environment;
  /** The value each call or expression node evaluated to. */
  returned: Map<Value, Value>;
  /** Optional chains whose base was nullish, so the rest of the chain was skipped. */
  optionalSkipped: Set<Value>;
  /** Function declarations by their identifier. */
  callbacks: Map<Value, Value>;
  /** The properties of each object value, by key. */
  properties: Map<Value, Map<string, Value>>;
  /** The getters of each class or instance, by key. */
  classGetters: Map<Value, Map<string, Value>>;
  /** The setters of each class or instance, by key. */
  classSetters: Map<Value, Map<string, Value>>;
  /** One member node per object and key, so reading the same member twice gives the same value. */
  members: Map<Value, Map<string, Value>>;
  /** Resources cleaned up on the current path. */
  cleaned: Set<Value>;
  /** Functions already being evaluated, to stop recursion. */
  visited: Set<Value>;
  /** The branch conditions taken to reach the code being evaluated, and which side of each. */
  currentPath: Path;
  /** A unique key for each branch condition value. */
  conditions: Map<Value, object>;
  /** The branch path on which each resource was created. */
  resourcePaths: Map<Value, Path>;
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
  environment: Environment;
  /** Whether this evaluation is the module body rather than a function body. */
  module: boolean;
  /** Whether the evaluated function is async. */
  asyncFunction: boolean;
  /** The promise an async function returns, settled when the body completes. */
  resultPromise: Value;
  /** The resources cleaned on each path that left the body. */
  exits: Set<Value>[];
  /** Disposers registered on paths that left the body early. */
  exitedDisposers: Disposer[];
  /** The exits that ended in a throw. */
  thrownExits: Set<Set<Value>>;
  /** The state at each throw, restored by the enclosing catch. */
  throwStates: Map<Set<Value>, Snapshot>;
  /** Whether the body can complete normally. */
  normal: boolean;
  /** Whether the body can throw. */
  abrupt: boolean;
  /** The value of each return. */
  returns: Value[];
  /** The branch path of each return. */
  returnPaths: Path[];
  /** The await the body is suspended on, if any. */
  pendingAwait: unknown;
  /** The await expression the body last suspended on, resumed as a microtask. */
  suspendedAwait: Value;
  /** Enclosing loops and switches, with the states that reach their continue and break. */
  controls: {
    node: Node;
    loop: boolean;
    continues: Snapshot[];
    breaks?: Snapshot[];
  }[];
  /** For each label, the states that break out of it. */
  labels: Map<string, { exit: Set<Value>; state: Snapshot }[]>;
  /** Nodes already evaluated before an await suspended, so resuming skips them. */
  completed: Set<Value>;
}
