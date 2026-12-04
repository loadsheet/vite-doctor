import type { Statement } from "oxc-parser";
import {
  isNode,
  isNodeOf,
  type Node,
  type NodeOf,
  type NodeType,
  parentOf,
} from "../../../../core/ast.js";
import { memberPath } from "../shared.js";
import { branch, merge, restore, snapshot } from "./branches.js";
import { visit } from "./calls.js";
import { walkClass, walkNew, walkObject } from "./classes.js";
import { bindResource, inspect, resumeExpression } from "./evaluate.js";
import { walkAwait } from "./promises.js";
import {
  type EvaluationFrame,
  type InterpreterState,
  type Snapshot,
  UNHANDLED,
  type Value,
} from "./state.js";
import {
  arrayExpression,
  arrowFunction,
  blockStatement,
  opaque,
  throwValue,
  undefinedLiteral,
} from "./synthetic.js";
import {
  arrayElements,
  effectiveProperties,
  identity,
  knownTruthyResource,
  memberKeyAt,
} from "./values.js";

/**
 * What `interpretNode` takes: a node, the list of nodes some nodes hold (`arguments`, `consequent`), or a
 * `Value` that is not a node. The nodes the interpreter builds hold Values in their child slots,
 * so a walk can reach a member path string or an opaque value, and those have nothing to walk.
 */
type Walkable = Value | readonly (Node | null)[];

export function interpretNode(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Walkable,
): boolean {
  const continues = walkNode(state, frame, node);
  if (continues && !frame.pendingAwait && isNode(node) && node.type !== "BlockStatement")
    frame.completed.add(node);
  return continues;
}

type WalkHandler<T extends NodeType> = (
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<T>,
) => boolean | typeof UNHANDLED;

function walkNode(state: InterpreterState, frame: EvaluationFrame, node: Walkable): boolean {
  if (!node) return true;
  if (!isNode(node))
    return !Array.isArray(node) || node.every((child) => interpretNode(state, frame, child));
  const handler: WalkHandler<NodeType> | undefined = WALK_HANDLERS[node.type];
  if (handler) {
    const result = handler(state, frame, node);
    if (result !== UNHANDLED) return result;
  }
  const bindsValue =
    node.type === "VariableDeclarator" ||
    node.type === "AssignmentExpression" ||
    node.type === "CallExpression" ||
    node.type === "NewExpression";
  if (!bindsValue && visit(state, frame, node) === false) return false;
  for (const [key, child] of Object.entries(node)) {
    if (!(node.type === "NewExpression" && key === "callee") && !walkChildSlot(state, frame, child))
      return false;
  }
  if (bindsValue && visit(state, frame, node) === false) return false;
  if (node.type === "AssignmentExpression" && node.operator === "=")
    state.returned.set(node, identity(state, node.right, frame.environment));
  if (node.type === "SequenceExpression")
    state.returned.set(node, identity(state, node.expressions.at(-1), frame.environment));
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") {
    if (frame.module) frame.exitedDisposers.push(...state.disposers);
    if (node.type === "ReturnStatement") {
      frame.exits.push(new Set(state.cleaned));
      frame.normal = true;
      frame.returns.push(identity(state, node.argument, frame.environment));
      frame.returnPaths.push(new Map(state.currentPath));
    } else throwOut(state, frame);
    return false;
  }
  return true;
}

/** A child slot of a node: a node, a list of them, or data that holds none (`raw`, `regex`). */
function walkChildSlot(state: InterpreterState, frame: EvaluationFrame, child: unknown): boolean {
  if (isNode(child)) return interpretNode(state, frame, child);
  if (Array.isArray(child))
    return child.every((item: unknown) => walkChildSlot(state, frame, item));
  return true;
}

/** Leaves the body on a throw: records the exit, and the state the enclosing `catch` restores. */
function throwOut(state: InterpreterState, frame: EvaluationFrame) {
  const exit = new Set(state.cleaned);
  frame.abrupt = true;
  frame.exits.push(exit);
  frame.thrownExits.add(exit);
  frame.throwStates.set(exit, snapshot(state, frame));
}

/**
 * The value a logical operator or logical assignment reads from its left side, when the
 * interpreter knows it: a literal, `undefined`, or a resource that is truthy. Nullish values
 * count only for assignments, which read an unset binding.
 */
function knownLeft(
  state: InterpreterState,
  left: Value,
  nullish: boolean,
): { value: unknown } | undefined {
  if (knownTruthyResource(state, left)) return { value: true };
  if (isNodeOf(left, "Literal")) return { value: left.value };
  if (left === "undefined" || (nullish && left == null)) return { value: undefined };
  return undefined;
}

/** Whether `a ?? b`, `a || b`, `a && b` and their assignments evaluate the right side, given the left value. */
function evaluatesRight(
  operator: NodeOf<"LogicalExpression" | "AssignmentExpression">["operator"],
  left: unknown,
): boolean {
  switch (operator) {
    case "&&":
    case "&&=":
      return Boolean(left);
    case "||":
    case "||=":
      return !left;
    default:
      return left == null;
  }
}

function walkFunction(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"ArrowFunctionExpression" | "FunctionExpression" | "FunctionDeclaration">,
): boolean {
  if (node.type !== "FunctionDeclaration" || frame.environment !== state.values) {
    const closure = opaque();
    state.lexicalEnvironments.set(closure, frame.environment);
    if (node.type === "ArrowFunctionExpression")
      state.lexicalReceivers.set(closure, frame.environment.get(state.thisBinding));
    state.callbacks.set(closure, node);
    if (node.type === "FunctionDeclaration") state.callbacks.set(node.id, closure);
    else state.returned.set(node, closure);
  }
  visit(state, frame, node);
  return true;
}

function walkPropertyDefinition(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"PropertyDefinition">,
): boolean | typeof UNHANDLED {
  if (node.static) return UNHANDLED;
  return !node.computed || interpretNode(state, frame, node.key);
}

function walkLabeled(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"LabeledStatement">,
): boolean {
  const breaks: { exit: Set<Value>; state: Snapshot }[] = [];
  frame.labels.set(node.label.name, breaks);
  const continues = interpretNode(state, frame, node.body);
  frame.labels.delete(node.label.name);
  const first = breaks.at(0);
  if (!continues && first) restore(state, frame, first.state);
  for (const item of breaks) {
    merge(state, frame, snapshot(state, frame), item.state);
    frame.exits.splice(frame.exits.indexOf(item.exit), 1);
  }
  return continues || breaks.length > 0;
}

function walkAssignment(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"AssignmentExpression">,
): boolean | typeof UNHANDLED {
  if (node.operator === "||=" || node.operator === "&&=" || node.operator === "??=") {
    if (!interpretNode(state, frame, node.left)) return false;
    const left = identity(state, node.left, frame.environment);
    const known = knownLeft(state, left, true);
    const assignment: NodeOf<"AssignmentExpression"> = { ...node, operator: "=" };
    if (!known) return branch(state, frame, assignment, null);
    const useRight = evaluatesRight(node.operator, known.value);
    if (useRight && !interpretNode(state, frame, assignment)) return false;
    state.returned.set(node, useRight ? identity(state, node.right, frame.environment) : left);
    return true;
  }
  if (node.operator === "=" && node.left.type === "MemberExpression") {
    if (!interpretNode(state, frame, node.left.object)) return false;
    if (node.left.computed && !interpretNode(state, frame, node.left.property)) return false;
    if (!interpretNode(state, frame, node.right) || visit(state, frame, node) === false)
      return false;
    state.returned.set(node, identity(state, node.right, frame.environment));
    return true;
  }
  return UNHANDLED;
}

function walkTaggedTemplate(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"TaggedTemplateExpression">,
): boolean {
  if (!interpretNode(state, frame, node.tag) || !interpretNode(state, frame, node.quasi))
    return false;
  const completion = inspect(
    state,
    node.tag,
    [arrayExpression([]), ...node.quasi.expressions],
    frame.environment,
    frame.module,
  );
  if (completion.value) state.returned.set(node, completion.value);
  return completion.normal;
}

function walkForOfOrLoop(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"ForOfStatement">,
): boolean {
  const result = walkForOf(state, frame, node);
  return result !== UNHANDLED ? result : walkLoop(state, frame, node);
}

/**
 * The node types whose evaluation differs from walking their children; a handler may return
 * UNHANDLED to fall back to that. Each handler takes the node type its key names.
 */
const WALK_HANDLERS: { [T in NodeType]?: WalkHandler<T> } = {
  Program: walkBlock,
  BlockStatement: walkBlock,
  ArrowFunctionExpression: walkFunction,
  FunctionExpression: walkFunction,
  FunctionDeclaration: walkFunction,
  ClassDeclaration: walkClass,
  ClassExpression: walkClass,
  ObjectExpression: walkObject,
  NewExpression: walkNew,
  PropertyDefinition: walkPropertyDefinition,
  IfStatement: walkConditional,
  ConditionalExpression: walkConditional,
  LabeledStatement: walkLabeled,
  AssignmentExpression: walkAssignment,
  LogicalExpression: walkLogical,
  TryStatement: walkTry,
  ForOfStatement: walkForOfOrLoop,
  ForStatement: walkLoop,
  ForInStatement: walkLoop,
  WhileStatement: walkLoop,
  DoWhileStatement: walkLoop,
  SwitchStatement: walkLoop,
  BreakStatement: walkJump,
  ContinueStatement: walkJump,
  ChainExpression: walkMemberChain,
  CallExpression: walkMemberChain,
  MemberExpression: walkMemberChain,
  AwaitExpression: walkAwait,
  TaggedTemplateExpression: walkTaggedTemplate,
};

function walkBlock(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"Program" | "BlockStatement">,
): boolean {
  for (const [index, statement] of node.body.entries()) {
    const continues = interpretNode(state, frame, statement);
    if (frame.pendingAwait) {
      const awaited = frame.pendingAwait;
      frame.pendingAwait = undefined;
      frame.suspendedAwait = awaited;
      if (!continues || index + 1 < node.body.length || frame.resultPromise) {
        const captured = new Map(frame.environment);
        const callback = arrowFunction(
          blockStatement([
            // A copy of a statement is a statement: resuming replaces only awaits and finished
            // expressions inside it, and the statement that suspended is neither.
            ...(!continues
              ? [resumeExpression(state, frame, statement, captured) as Statement]
              : []),
            ...node.body.slice(index + 1),
          ]),
        );
        if (state.pendingUserPromises.has(awaited)) {
          const reactions = state.pendingPromiseReactions.get(awaited) ?? [];
          reactions.push({
            fulfilled: callback,
            environment: captured,
            result: frame.resultPromise ?? opaque(),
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

function walkConditional(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"IfStatement" | "ConditionalExpression">,
): boolean {
  if (!interpretNode(state, frame, node.test)) return false;
  const test = identity(state, node.test, frame.environment);
  const constant = (expression: Value): unknown => {
    const value = identity(state, expression, frame.environment);
    if (isNodeOf(value, "Literal")) return value.value;
    if (knownTruthyResource(state, value)) return true;
    if (isNodeOf(value, "UnaryExpression") && value.operator === "typeof") {
      const argument = identity(state, value.argument, frame.environment);
      if (isNodeOf(argument, "Literal")) return typeof argument.value;
      if (knownTruthyResource(state, argument))
        return state.resources.some(
          (resource) =>
            resource.value === argument && ["interval", "timeout"].includes(resource.kind),
        )
          ? "number"
          : "object";
    }
    if (isNodeOf(value, "UnaryExpression") && value.operator === "!") {
      const argument = constant(value.argument);
      if (argument !== undefined) return !argument;
    }
    if (isNodeOf(value, "BinaryExpression")) {
      const left = constant(value.left);
      const right = constant(value.right);
      if (left === undefined || right === undefined) {
        if (
          ["===", "!==", "==", "!="].includes(value.operator) &&
          ((knownTruthyResource(state, identity(state, value.left, frame.environment)) &&
            right === null) ||
            (knownTruthyResource(state, identity(state, value.right, frame.environment)) &&
              left === null))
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
    knownTruthyResource(state, test)
  ) {
    const selected = known !== undefined && !known ? node.alternate : node.consequent;
    const continues = interpretNode(state, frame, selected);
    if (node.type === "ConditionalExpression")
      state.returned.set(node, identity(state, selected, frame.environment));
    return continues;
  }
  return branch(
    state,
    frame,
    node.consequent,
    node.alternate,
    node.type === "ConditionalExpression" ? node : undefined,
    false,
    false,
    node.test,
  );
}

function walkLogical(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"LogicalExpression">,
): boolean {
  if (!interpretNode(state, frame, node.left)) return false;
  if (memberPath(node.left) === "import.meta.hot" && node.operator === "&&")
    return interpretNode(state, frame, node.right);
  const left = identity(state, node.left, frame.environment);
  const known = knownLeft(state, left, false);
  if (known) {
    const useRight = evaluatesRight(node.operator, known.value);
    if (useRight && !interpretNode(state, frame, node.right)) return false;
    state.returned.set(node, useRight ? identity(state, node.right, frame.environment) : left);
    return true;
  }
  return branch(
    state,
    frame,
    node.operator === "||" ? null : node.right,
    node.operator === "||" ? node.right : null,
    node,
    false,
    false,
    node.operator === "??" ? undefined : node.left,
  );
}

function walkTry(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"TryStatement">,
): boolean {
  const priorAwait = frame.suspendedAwait;
  frame.suspendedAwait = undefined;
  const firstExit = frame.exits.length;
  const continues = branch(
    state,
    frame,
    node.block,
    node.handler?.body ?? throwValue(undefined),
    undefined,
    true,
    Boolean(node.handler),
  );
  const suspended = suspendedAwait(frame);
  if (suspended && node.handler && state.pendingUserPromises.has(suspended)) {
    const reactions = state.pendingPromiseReactions.get(suspended) ?? [];
    reactions.push({
      rejected: arrowFunction(node.handler.body),
      environment: new Map(frame.environment),
      result: opaque(),
      resumeAwait: true,
    });
    state.pendingPromiseReactions.set(suspended, reactions);
  }
  frame.suspendedAwait = priorAwait;
  if (!node.finalizer) return continues;
  const beforeFinally = new Set(state.cleaned);
  const finalizerExit = frame.exits.length;
  const finallyContinues = interpretNode(state, frame, node.finalizer);
  for (const exit of frame.exits.slice(firstExit, finalizerExit)) {
    for (const value of state.cleaned) if (!beforeFinally.has(value)) exit.add(value);
  }
  return continues && finallyContinues;
}

/** `frame.suspendedAwait` after `branch` ran: reading it through a function keeps the reset in `walkTry` from narrowing it to `undefined`. */
function suspendedAwait(frame: EvaluationFrame): Value {
  return frame.suspendedAwait;
}

type Control = EvaluationFrame["controls"][number];

function walkForOf(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"ForOfStatement">,
): boolean | typeof UNHANDLED {
  if (!interpretNode(state, frame, node.right)) return false;
  const iterable = identity(state, node.right, frame.environment);
  if (
    isNodeOf(iterable, "ArrayExpression") &&
    !arrayElements(state, iterable).some((item) => isNodeOf(item, "SpreadElement"))
  ) {
    const breaks: Snapshot[] = [];
    const control: Control = { node, loop: true, continues: [], breaks };
    frame.controls.push(control);
    let continues = true;
    for (const element of arrayElements(state, iterable)) {
      bindResource(
        state,
        node.left.type === "VariableDeclaration" ? node.left.declarations[0].id : node.left,
        identity(state, element, frame.environment),
        frame.environment,
        frame.module,
      );
      control.continues = [];
      continues = interpretNode(state, frame, node.body);
      let next = continues ? snapshot(state, frame) : undefined;
      for (const checkpoint of control.continues) {
        if (next) merge(state, frame, next, checkpoint);
        else restore(state, frame, checkpoint);
        next = snapshot(state, frame);
      }
      if (!next) break;
      continues = true;
    }
    frame.controls.pop();
    let combined = continues ? snapshot(state, frame) : undefined;
    for (const checkpoint of breaks) {
      if (combined) merge(state, frame, combined, checkpoint);
      else restore(state, frame, checkpoint);
      combined = snapshot(state, frame);
    }
    return Boolean(combined);
  }
  return UNHANDLED;
}

type Loop = NodeOf<
  | "ForStatement"
  | "ForInStatement"
  | "ForOfStatement"
  | "WhileStatement"
  | "DoWhileStatement"
  | "SwitchStatement"
>;

function walkLoop(state: InterpreterState, frame: EvaluationFrame, node: Loop): boolean {
  const pretest = node.type === "WhileStatement" || node.type === "ForStatement";
  let testResources: Value[] = [];
  let mandatory = node.type === "DoWhileStatement";
  if (node.type === "WhileStatement" || node.type === "ForStatement") {
    if (!interpretNode(state, frame, node.type === "ForStatement" ? node.init : null)) return false;
    const resourceStart = state.resources.length;
    if (!interpretNode(state, frame, node.test)) return false;
    const test = identity(state, node.test, frame.environment);
    if (isNodeOf(test, "Literal") && !test.value) return true;
    mandatory = !node.test || (isNodeOf(test, "Literal") && !!test.value);
    testResources = state.resources.slice(resourceStart).map((resource) => resource.value);
  }
  const loop = node.type !== "SwitchStatement";
  const control: Control = { node, loop, continues: [] };
  frame.controls.push(control);
  const nontermination = new Set(state.cleaned);
  if (loop) {
    frame.exits.push(nontermination);
    frame.abrupt = true;
  }
  const before = snapshot(state, frame);
  const resourceStart = state.resources.length;
  const firstExit = frame.exits.length;
  let bodyStopped = false;
  const repeats =
    node.type !== "DoWhileStatement" || node.test.type !== "Literal" || Boolean(node.test.value);
  if (loop && repeats) state.loopDepth++;
  if (node.type === "ForStatement" || node.type === "DoWhileStatement") {
    const continues = interpretNode(state, frame, node.body);
    bodyStopped = !continues && !control.continues.length;
    let updateState = continues ? snapshot(state, frame) : undefined;
    for (const checkpoint of control.continues) {
      if (updateState) merge(state, frame, updateState, checkpoint);
      else restore(state, frame, checkpoint);
      updateState = snapshot(state, frame);
    }
    if (
      updateState &&
      !interpretNode(state, frame, node.type === "ForStatement" ? node.update : node.test)
    )
      bodyStopped = true;
  } else if (node.type !== "SwitchStatement") {
    for (const [key, child] of Object.entries(node)) {
      if (
        !(node.type === "ForOfStatement" && key === "right") &&
        !(pretest && ["init", "test"].includes(key))
      )
        if (!walkChildSlot(state, frame, child) && key === "body")
          bodyStopped = !control.continues.length;
    }
  } else {
    if (!interpretNode(state, frame, node.discriminant)) {
      frame.controls.pop();
      return false;
    }
    const discriminant = identity(state, node.discriminant, frame.environment);
    const entries: { index: number; state: Snapshot }[] = [];
    let unmatched = true;
    for (const [index, item] of node.cases.entries()) {
      if (!item.test) continue;
      if (!interpretNode(state, frame, item.test)) {
        unmatched = false;
        break;
      }
      const test = identity(state, item.test, frame.environment);
      const known = isNodeOf(discriminant, "Literal") && isNodeOf(test, "Literal");
      if (!known || discriminant.value === test.value)
        entries.push({ index, state: snapshot(state, frame) });
      if (known && discriminant.value === test.value) {
        unmatched = false;
        break;
      }
    }
    if (unmatched)
      entries.push({
        index: node.cases.findIndex((item) => !item.test),
        state: snapshot(state, frame),
      });
    let combined: Snapshot | undefined;
    for (const { index, state: checkpoint } of entries) {
      restore(state, frame, checkpoint);
      if (index >= 0)
        interpretNode(
          state,
          frame,
          node.cases.slice(index).flatMap((item) => item.consequent),
        );
      if (combined) merge(state, frame, combined, snapshot(state, frame));
      combined = snapshot(state, frame);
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
  if (loop && !mandatory) merge(state, frame, before, snapshot(state, frame));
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
  return true;
}

function walkJump(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"BreakStatement" | "ContinueStatement">,
): boolean {
  const target =
    node.type === "BreakStatement" && node.label ? frame.labels.get(node.label.name) : undefined;
  if (target) {
    const exit = new Set(state.cleaned);
    frame.exits.push(exit);
    target.push({ exit, state: snapshot(state, frame) });
    return false;
  }
  const breaks = frame.controls.at(-1)?.breaks;
  if (node.type === "BreakStatement" && !node.label && breaks) {
    breaks.push(snapshot(state, frame));
    return false;
  }
  if (node.type === "ContinueStatement") {
    const label = node.label?.name;
    const control = frame.controls.findLast((item) => {
      if (!item.loop) return false;
      if (label === undefined) return true;
      const parent = parentOf(item.node);
      return parent?.type === "LabeledStatement" && parent.label.name === label;
    });
    control?.continues.push(snapshot(state, frame));
    if (control?.breaks) return false;
  }
  if (frame.controls.at(-1)?.loop || node.type === "ContinueStatement" || node.label)
    frame.exits.push(new Set(state.cleaned));
  return false;
}

/** The getter a read of `object[key]` runs: a class getter, or an object literal's `get` accessor. */
function memberGetter(
  state: InterpreterState,
  frame: EvaluationFrame,
  object: Value,
  key: string,
): { callee: Value; receiver?: Value } | undefined {
  if (state.properties.get(object)?.has(key)) return undefined;
  const classGetter = state.classGetters.get(object)?.get(key);
  if (classGetter) return { callee: classGetter, receiver: object };
  if (!isNodeOf(object, "ObjectExpression")) return undefined;
  const descriptor = effectiveProperties(state, object, frame.environment).get(key);
  if (!descriptor?.accessor || descriptor.property.kind !== "get") return undefined;
  return { callee: descriptor.property.value, receiver: descriptor.receiver };
}

function walkMemberChain(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"ChainExpression" | "CallExpression" | "MemberExpression">,
): boolean {
  if (state.optionalSkipped.delete(node)) state.returned.delete(node);
  const base =
    node.type === "ChainExpression"
      ? node.expression
      : node.type === "CallExpression"
        ? node.callee
        : node.object;
  if (!interpretNode(state, frame, base)) return false;
  const value = identity(state, base, frame.environment);
  if (
    (node.type !== "ChainExpression" &&
      node.optional &&
      (value === undefined || (isNodeOf(value, "Literal") && value.value == null))) ||
    state.optionalSkipped.has(base)
  ) {
    if (node.type !== "ChainExpression") state.optionalSkipped.add(node);
    state.returned.set(node, undefinedLiteral());
    return true;
  }
  if (node.type === "ChainExpression") {
    state.returned.set(node, value);
    return true;
  }
  if (node.type === "MemberExpression") {
    if (node.computed && !interpretNode(state, frame, node.property)) return false;
    const object = identity(state, node.object, frame.environment);
    const key = memberKeyAt(state, node, frame.environment);
    const getter = key === undefined ? undefined : memberGetter(state, frame, object, key);
    if (!getter) return true;
    const completion = inspect(
      state,
      getter.callee,
      [],
      frame.environment,
      frame.module,
      getter.receiver,
    );
    state.returned.set(node, completion.value);
    if (completion.abrupt) throwOut(state, frame);
    return completion.normal;
  }
  if (!interpretNode(state, frame, node.arguments)) return false;
  return visit(state, frame, node) !== false;
}
