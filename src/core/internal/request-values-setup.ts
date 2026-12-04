import {
  isFunctionNode,
  parentOf,
  TYPE_AND_PARENS,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../ast.js";
import {
  constIdentifierBinding,
  enclosingExpression,
  memoEntry,
  localFunction,
  PROMISE_METHODS,
  staticValue,
  UNKNOWN_VALUE,
  writeScope,
  type FlowSources,
} from "./request-values-bindings.js";
import { logicalRightIsSkipped, staticMemberName } from "./request-values.js";
import { scriptNodesOfType } from "./script-index.js";

// Which writes can change one member of a local object literal between its creation and a read.
// The projection in request-values-flow.ts asks for them and then follows what they assign.

/** An operation that may write a member of an object, or run code that does. */
export type WriteOperation = NodeOf<
  | "AssignmentExpression"
  | "UpdateExpression"
  | "UnaryExpression"
  | "ForInStatement"
  | "ForOfStatement"
  | "CallExpression"
  | "NewExpression"
>;
type CallOperation = NodeOf<"CallExpression" | "NewExpression">;

export interface MemberWrites {
  /** The value a top-level `object.name = value` statement last assigned. */
  value: Node | null;
  possibleWrites: Set<WriteOperation>;
  /** Expressions that decide whether a possible write runs, or which member it writes. */
  controls: Set<Node>;
}

/** What `value` the write gives the member, if the operation names one. */
export function memberWriteValue(write: WriteOperation): Node | undefined {
  switch (write.type) {
    case "CallExpression":
    case "NewExpression":
      return write;
    case "AssignmentExpression":
    case "ForInStatement":
    case "ForOfStatement":
      return write.right;
    default:
      return undefined;
  }
}

function writeTarget(operation: WriteOperation): Node | undefined {
  switch (operation.type) {
    case "AssignmentExpression":
    case "ForInStatement":
    case "ForOfStatement":
      return operation.left;
    case "UpdateExpression":
    case "UnaryExpression":
      return operation.argument;
    default:
      return undefined;
  }
}

function isCall(node: Node): node is CallOperation {
  return node.type === "CallExpression" || node.type === "NewExpression";
}

interface Setup {
  object: Node;
  name: string;
  sources: FlowSources;
  program: Node;
  possibleWrites: Set<WriteOperation>;
  controls: Set<Node>;
  /** Operations at program scope after the object and before the read. */
  setupOperations: WriteOperation[];
  functionOperations: Map<FunctionNode, WriteOperation[]>;
  /** The operand of the first top-level `await` of each async function. */
  firstSuspension: Map<FunctionNode, Node>;
  /** The end of the last program-scope `await` before the read. */
  lastSetupSuspension: number;
}

/** The writes that can change `object.name` before `reference`, a read of that member. */
export function setupMemberWrites(
  reference: Node,
  object: Node,
  name: string,
  sources: FlowSources,
): MemberWrites {
  const program = topLevelRoot(reference);
  if (!program) return { value: null, possibleWrites: new Set(), controls: new Set() };
  const setup = collectOperations(program, reference, object, name, sources);
  const { possibleWrites, controls } = setup;

  let value: Node | null = null;
  let lastDefiniteWrite = object.end;
  for (const operation of setup.setupOperations.sort(
    (a, b) => a.end - b.end || b.start - a.start,
  )) {
    if (!mayWrite(setup, operation)) {
      if (isCall(operation)) collectCallWrites(setup, operation, false);
      continue;
    }
    const assignment = definiteWrite(setup, operation);
    if (assignment) {
      value = assignment.right;
      lastDefiniteWrite = assignment.end;
      possibleWrites.clear();
      controls.clear();
    } else {
      recordWrite(setup, operation);
      if (isCall(operation)) collectCallWrites(setup, operation, false);
    }
  }
  if (setup.lastSetupSuspension >= lastDefiniteWrite)
    for (const operation of setup.setupOperations)
      if (isCall(operation) && operation.end <= setup.lastSetupSuspension)
        collectCallWrites(setup, operation, true);
  return { value, possibleWrites, controls };
}

/** The root of `reference`, unless a function lies between them. */
function topLevelRoot(reference: Node): Node | undefined {
  let current = reference;
  for (let parent = parentOf(current); parent; parent = parentOf(current)) {
    if (isFunctionNode(current)) return undefined;
    current = parent;
  }
  return current;
}

function collectOperations(
  program: Node,
  reference: Node,
  object: Node,
  name: string,
  sources: FlowSources,
): Setup {
  const setup: Setup = {
    object,
    name,
    sources,
    program,
    possibleWrites: new Set(),
    controls: new Set(),
    setupOperations: [],
    functionOperations: new Map(),
    firstSuspension: new Map(),
    lastSetupSuspension: -Infinity,
  };
  for (const operation of scriptNodesOfType(
    program,
    "AssignmentExpression",
    "UpdateExpression",
    "UnaryExpression",
    "ForInStatement",
    "ForOfStatement",
    "CallExpression",
    "NewExpression",
    "AwaitExpression",
  )) {
    sources.spendProjectionWork?.();
    const scope = writeScope(operation);
    if (sources.isSkippedOperation?.(operation) || skipsStaticBranch(operation, scope, sources))
      continue;
    const operand = suspensionOperand(operation);
    if (operand) {
      if (scope === program && operand.end <= reference.start)
        setup.lastSetupSuspension = Math.max(setup.lastSetupSuspension, operand.end);
      else if (
        isFunctionNode(scope) &&
        scope.async &&
        operand.end < (setup.firstSuspension.get(scope)?.end ?? Infinity) &&
        straightLineAwait(operation, scope)
      )
        setup.firstSuspension.set(scope, operand);
    }
    if (operation.type === "AwaitExpression") continue;
    if (scope === program) {
      if (operation.end <= reference.start && operation.end > object.end)
        setup.setupOperations.push(operation);
    } else if (isFunctionNode(scope)) {
      memoEntry(setup.functionOperations, scope, () => []).push(operation);
    }
  }
  return setup;
}

/** What `await x` and `for await (... of x)` wait for. */
function suspensionOperand(operation: Node): Node | null {
  if (operation.type === "AwaitExpression") return operation.argument;
  return operation.type === "ForOfStatement" && operation.await ? operation.right : null;
}

/** Whether `expression` is `setup.object`, directly or through `const` aliases. */
function aliasesObject(setup: Setup, expression: Node | null | undefined): boolean {
  let base: Node | null | undefined = unwrapExpression(expression, TYPE_AND_PARENS);
  const seen = new Set<Node>();
  while (base?.type === "Identifier") {
    setup.sources.spendProjectionWork?.();
    const binding = constIdentifierBinding(base, setup.sources.programBinding);
    if (!binding || seen.has(binding)) return false;
    seen.add(binding);
    base = unwrapExpression(binding.init, TYPE_AND_PARENS);
  }
  return base === setup.object;
}

/** Whether assigning to `input` may change the member `setup.name` of the object. */
function affectsMember(setup: Setup, input: Node | null | undefined): boolean {
  const target = unwrapExpression(input, TYPE_AND_PARENS);
  switch (target?.type) {
    case "MemberExpression": {
      if (!aliasesObject(setup, target.object)) return affectsMember(setup, target.object);
      const key = staticMemberName(target);
      return key === undefined || key === setup.name || key === "__proto__";
    }
    case "ArrayPattern":
      return target.elements.some((element) => affectsMember(setup, element));
    case "ObjectPattern":
      return target.properties.some((property) =>
        affectsMember(setup, property.type === "RestElement" ? property.argument : property.value),
      );
    case "AssignmentPattern":
      return affectsMember(setup, target.left);
    case "RestElement":
      return affectsMember(setup, target.argument);
    default:
      return false;
  }
}

function mayWrite(setup: Setup, operation: WriteOperation): boolean {
  if (isCall(operation)) {
    const callee = unwrapExpression(operation.callee, TYPE_AND_PARENS);
    return (
      operation.arguments.some((argument) => aliasesObject(setup, argument)) ||
      (callee.type === "MemberExpression" && aliasesObject(setup, callee.object))
    );
  }
  if (operation.type === "UnaryExpression" && operation.operator !== "delete") return false;
  return affectsMember(setup, writeTarget(operation));
}

function recordWrite(setup: Setup, operation: WriteOperation) {
  setup.possibleWrites.add(operation);
  addWriteGuards(operation, setup.controls);
  if (!isCall(operation)) addComputedKeys(writeTarget(operation), setup.controls);
}

/** The top-level `object.name = value` statement `operation` is, which replaces earlier writes. */
function definiteWrite(
  setup: Setup,
  operation: WriteOperation,
): NodeOf<"AssignmentExpression"> | undefined {
  if (operation.type !== "AssignmentExpression" || operation.operator !== "=") return undefined;
  const statement = parentOf(enclosingExpression(operation));
  const target = unwrapExpression(operation.left, TYPE_AND_PARENS);
  return statement?.type === "ExpressionStatement" &&
    parentOf(statement) === setup.program &&
    target.type === "MemberExpression" &&
    staticMemberName(target) === setup.name &&
    aliasesObject(setup, target.object)
    ? operation
    : undefined;
}

interface PendingCall {
  invocation: CallOperation;
  resolvedFunction?: FunctionNode;
}

/** The writes the functions `call` reaches make, followed through calls and forwarded callbacks. */
function collectCallWrites(setup: Setup, call: CallOperation, afterYield: boolean) {
  const { sources, functionOperations, firstSuspension } = setup;
  const pending: PendingCall[] = [{ invocation: call }];
  const visited = new Set<FunctionNode>();
  const forwardedCalls = new Map<CallOperation, Set<FunctionNode>>();
  const callSites = new Map<FunctionNode, Set<CallOperation>>();
  const writingFunctions = new Set<FunctionNode>();
  for (let next = pending.pop(); next; next = pending.pop()) {
    sources.spendProjectionWork?.();
    const { invocation, resolvedFunction } = next;
    const callee = unwrapExpression(invocation.callee, TYPE_AND_PARENS);
    if (afterYield && !resolvedFunction && PROMISE_METHODS.has(staticMemberName(callee) ?? "")) {
      for (const argument of invocation.arguments) {
        const callback = localFunction(argument, sources.programBinding);
        if (callback) pending.push({ invocation, resolvedFunction: callback });
      }
    }
    const fn = resolvedFunction ?? localFunction(invocation.callee, sources.programBinding);
    if (!fn || fn.generator) continue;
    memoEntry(callSites, fn, () => new Set()).add(invocation);
    const forwarded = directParameterCall(fn);
    if (forwarded && !invocation.arguments.some((argument) => argument.type === "SpreadElement")) {
      const callback = localFunction(
        invocation.arguments.at(forwarded.index),
        sources.programBinding,
      );
      if (callback && functionOperations.get(fn)?.includes(forwarded.call)) {
        const callbacks = memoEntry(forwardedCalls, forwarded.call, () => new Set());
        if (!callbacks.has(callback)) {
          callbacks.add(callback);
          pending.push({ invocation: forwarded.call, resolvedFunction: callback });
        }
      }
    }
    if (visited.has(fn)) continue;
    visited.add(fn);
    const boundary = afterYield ? undefined : firstSuspension.get(fn);
    for (const operation of functionOperations.get(fn) ?? []) {
      sources.spendProjectionWork?.();
      if (
        boundary &&
        (operation.end > boundary.end ||
          (operation.end === boundary.end && operation.start < boundary.start))
      )
        continue;
      if (mayWrite(setup, operation)) {
        recordWrite(setup, operation);
        writingFunctions.add(fn);
      }
      if (isCall(operation)) pending.push({ invocation: operation });
    }
  }
  // A call to a function that writes also decides whether the write runs, as do its own callers.
  for (const fn of writingFunctions) {
    for (const invocation of callSites.get(fn) ?? []) {
      sources.spendProjectionWork?.();
      addWriteGuards(invocation, setup.controls);
      const caller = writeScope(invocation);
      if (isFunctionNode(caller)) writingFunctions.add(caller);
    }
  }
}

/** The expression that decides whether `child` runs, for each enclosing statement or operator. */
function writeGuard(child: Node, parent: Node): Node | null {
  switch (parent.type) {
    case "IfStatement":
    case "ConditionalExpression":
      return child === parent.test ? null : parent.test;
    case "WhileStatement":
    case "DoWhileStatement":
    case "ForStatement":
      return child === parent.body ? parent.test : null;
    case "LogicalExpression":
      return child === parent.right ? parent.left : null;
    case "SwitchStatement":
      return child === parent.discriminant ? null : parent.discriminant;
    case "SwitchCase":
      return child === parent.test ? null : parent.test;
    default:
      return null;
  }
}

function addWriteGuards(operation: Node, controls: Set<Node>) {
  let child = operation;
  for (let parent = parentOf(child); parent && !isFunctionNode(parent); parent = parentOf(child)) {
    const guard = writeGuard(child, parent);
    if (guard) controls.add(guard);
    child = parent;
  }
}

/** Adds the key of each computed member of `input` that the flow cannot read statically. */
function addComputedKeys(input: Node | undefined, controls: Set<Node>) {
  let member: Node | null | undefined = unwrapExpression(input, TYPE_AND_PARENS);
  while (member?.type === "MemberExpression") {
    if (member.computed && staticMemberName(member) === undefined) controls.add(member.property);
    member = unwrapExpression(member.object, TYPE_AND_PARENS);
  }
}

/** Whether `operation`, an `await`, is the whole of an expression statement in the body of `fn`. */
function straightLineAwait(operation: Node, fn: FunctionNode): boolean {
  if (operation.type !== "AwaitExpression") return false;
  let expression = enclosingExpression(operation);
  const parent = parentOf(expression);
  if (
    parent?.type === "AssignmentExpression" &&
    parent.operator === "=" &&
    parent.right === expression
  )
    expression = enclosingExpression(parent);
  const statement = parentOf(expression);
  return statement?.type === "ExpressionStatement" && parentOf(statement) === fn.body;
}

/** Whether a static `if`, conditional or logical operator keeps `node` from ever running. */
function skipsStaticBranch(
  node: Node,
  scope: FunctionNode | NodeOf<"Program"> | null,
  sources: FlowSources,
): boolean {
  let child = node;
  for (let parent = parentOf(child); parent && parent !== scope; parent = parentOf(child)) {
    if (parent.type === "ConditionalExpression" || parent.type === "IfStatement") {
      const condition = staticValue(parent.test, sources.programBinding, 0);
      if (
        condition !== UNKNOWN_VALUE &&
        child === (condition ? parent.alternate : parent.consequent)
      )
        return true;
    }
    if (
      parent.type === "LogicalExpression" &&
      child === parent.right &&
      logicalRightIsSkipped(parent, sources.programBinding)
    )
      return true;
    child = parent;
  }
  return false;
}

/** `fn` when it only calls one of its own parameters, with where that parameter is. */
function directParameterCall(
  fn: FunctionNode,
): { call: NodeOf<"CallExpression">; index: number } | undefined {
  let body: Node | null = fn.body;
  if (body?.type === "BlockStatement") {
    const statement = body.body.length === 1 ? body.body.at(0) : undefined;
    if (statement?.type === "ExpressionStatement") body = statement.expression;
    else if (statement?.type === "ReturnStatement") body = statement.argument;
    else return undefined;
  }
  let call = unwrapExpression(body, TYPE_AND_PARENS);
  if (call?.type === "AwaitExpression") call = unwrapExpression(call.argument, TYPE_AND_PARENS);
  if (call?.type !== "CallExpression") return undefined;
  const callee = unwrapExpression(call.callee, TYPE_AND_PARENS);
  if (callee.type !== "Identifier") return undefined;
  const index = fn.params.findIndex(
    (parameter) => parameter.type === "Identifier" && parameter.name === callee.name,
  );
  return index >= 0 ? { call, index } : undefined;
}
