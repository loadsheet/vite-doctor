import { type AnyNode, memberPath } from "../shared.js";
import { branch, merge, restore, snapshot } from "./branches.js";
import { visit } from "./calls.js";
import { walkClass, walkNew, walkObject } from "./classes.js";
import { bindResource, inspect, resumeExpression } from "./evaluate.js";
import { walkAwait } from "./promises.js";
import { type EvaluationFrame, type InterpreterState, type Snapshot, UNHANDLED } from "./state.js";
import {
  arrayElements,
  effectiveProperties,
  identity,
  knownTruthyResource,
  propertyKey,
} from "./values.js";

export function walk(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  const continues = walkNode(state, frame, node);
  if (continues && !frame.pendingAwait && node?.type && node.type !== "BlockStatement")
    frame.completed.add(node);
  return continues;
}

type WalkHandler = (
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
) => boolean | typeof UNHANDLED;

function walkNode(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  if (!node || typeof node !== "object") return true;
  if (Array.isArray(node)) return node.every((child: AnyNode) => walk(state, frame, child));
  if (typeof node.type !== "string") return true;
  const handler = WALK_HANDLERS.get(node.type);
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
    if (
      key !== "__doctorParent" &&
      !(node.type === "NewExpression" && key === "callee") &&
      !walk(state, frame, child)
    )
      return false;
  }
  if (bindsValue && visit(state, frame, node) === false) return false;
  if (node.type === "AssignmentExpression" && node.operator === "=")
    state.returned.set(node, identity(state, node.right, frame.environment));
  if (node.type === "SequenceExpression")
    state.returned.set(node, identity(state, node.expressions.at(-1), frame.environment));
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") {
    if (frame.module) frame.exitedDisposers.push(...state.disposers);
    frame.exits.push(new Set(state.cleaned));
    if (node.type === "ReturnStatement") {
      frame.normal = true;
      frame.returns.push(identity(state, node.argument, frame.environment));
      frame.returnPaths.push(new Map(state.currentPath));
    } else {
      frame.abrupt = true;
      frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
      frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
    }
    return false;
  }
  return true;
}

function walkFunction(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  if (node.type !== "FunctionDeclaration" || frame.environment !== state.values) {
    const closure = {};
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
  node: AnyNode,
): boolean | typeof UNHANDLED {
  if (node.static) return UNHANDLED;
  return !node.computed || walk(state, frame, node.key);
}

function walkLabeled(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  const breaks: { exit: Set<AnyNode>; state: Snapshot }[] = [];
  frame.labels.set(node.label.name, breaks);
  const continues = walk(state, frame, node.body);
  frame.labels.delete(node.label.name);
  if (!continues && breaks.length) restore(state, frame, breaks[0].state);
  for (const item of breaks) {
    merge(state, frame, snapshot(state, frame), item.state);
    frame.exits.splice(frame.exits.indexOf(item.exit), 1);
  }
  return continues || breaks.length > 0;
}

function walkAssignment(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
): boolean | typeof UNHANDLED {
  if (["||=", "&&=", "??="].includes(node.operator)) {
    if (!walk(state, frame, node.left)) return false;
    const left = identity(state, node.left, frame.environment);
    const resource = knownTruthyResource(state, left);
    const known = resource || left?.type === "Literal" || left == null || left === "undefined";
    const assignment = { ...node, operator: "=" };
    if (!known) return branch(state, frame, assignment, null);
    const value = resource ? true : left?.value;
    const useRight =
      node.operator === "&&=" ? Boolean(value) : node.operator === "||=" ? !value : value == null;
    if (useRight && !walk(state, frame, assignment)) return false;
    state.returned.set(node, useRight ? identity(state, node.right, frame.environment) : left);
    return true;
  }
  if (node.operator === "=" && node.left.type === "MemberExpression") {
    if (!walk(state, frame, node.left.object)) return false;
    if (node.left.computed && !walk(state, frame, node.left.property)) return false;
    if (!walk(state, frame, node.right) || visit(state, frame, node) === false) return false;
    state.returned.set(node, identity(state, node.right, frame.environment));
    return true;
  }
  return UNHANDLED;
}

function walkTaggedTemplate(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
): boolean {
  if (!walk(state, frame, node.tag) || !walk(state, frame, node.quasi)) return false;
  const completion = inspect(
    state,
    node.tag,
    [{ type: "ArrayExpression", elements: [] }, ...node.quasi.expressions],
    frame.environment,
    frame.module,
  );
  if (completion.value) state.returned.set(node, completion.value);
  return completion.normal;
}

function walkForOfOrLoop(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  const result = walkForOf(state, frame, node);
  return result !== UNHANDLED ? result : walkLoop(state, frame, node);
}

/** The node types whose evaluation differs from walking their children; a handler may return UNHANDLED to fall back to that. */
const WALK_HANDLERS = new Map<string, WalkHandler>([
  ["Program", walkBlock],
  ["BlockStatement", walkBlock],
  ["ArrowFunctionExpression", walkFunction],
  ["FunctionExpression", walkFunction],
  ["FunctionDeclaration", walkFunction],
  ["ClassDeclaration", walkClass],
  ["ClassExpression", walkClass],
  ["ObjectExpression", walkObject],
  ["NewExpression", walkNew],
  ["PropertyDefinition", walkPropertyDefinition],
  ["IfStatement", walkConditional],
  ["ConditionalExpression", walkConditional],
  ["LabeledStatement", walkLabeled],
  ["AssignmentExpression", walkAssignment],
  ["LogicalExpression", walkLogical],
  ["TryStatement", walkTry],
  ["ForOfStatement", walkForOfOrLoop],
  ["ForStatement", walkLoop],
  ["ForInStatement", walkLoop],
  ["WhileStatement", walkLoop],
  ["DoWhileStatement", walkLoop],
  ["SwitchStatement", walkLoop],
  ["BreakStatement", walkJump],
  ["ContinueStatement", walkJump],
  ["ChainExpression", walkMemberChain],
  ["CallExpression", walkMemberChain],
  ["MemberExpression", walkMemberChain],
  ["AwaitExpression", walkAwait],
  ["TaggedTemplateExpression", walkTaggedTemplate],
]);

function walkBlock(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  for (const [index, statement] of node.body.entries()) {
    const continues = walk(state, frame, statement);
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
              ...(!continues ? [resumeExpression(state, frame, statement, captured)] : []),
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

function walkConditional(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  if (!walk(state, frame, node.test)) return false;
  const test = identity(state, node.test, frame.environment);
  const constant = (expression: AnyNode): unknown => {
    const value = identity(state, expression, frame.environment);
    if (value?.type === "Literal") return value.value;
    if (knownTruthyResource(state, value)) return true;
    if (value?.type === "UnaryExpression" && value.operator === "typeof") {
      const argument = identity(state, value.argument, frame.environment);
      if (argument?.type === "Literal") return typeof argument.value;
      if (knownTruthyResource(state, argument))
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
    const continues = walk(state, frame, selected);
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

function walkLogical(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  if (!walk(state, frame, node.left)) return false;
  if (memberPath(node.left) === "import.meta.hot" && node.operator === "&&")
    return walk(state, frame, node.right);
  const left = identity(state, node.left, frame.environment);
  const known =
    left?.type === "Literal" || left === "undefined" || knownTruthyResource(state, left);
  if (known) {
    const value = knownTruthyResource(state, left)
      ? true
      : left === "undefined"
        ? undefined
        : left.value;
    const useRight =
      node.operator === "&&" ? Boolean(value) : node.operator === "||" ? !value : value == null;
    if (useRight && !walk(state, frame, node.right)) return false;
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

function walkTry(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  const priorAwait = frame.suspendedAwait;
  frame.suspendedAwait = undefined;
  const firstExit = frame.exits.length;
  const continues = branch(
    state,
    frame,
    node.block,
    node.handler?.body ?? { type: "ThrowStatement" },
    undefined,
    true,
    Boolean(node.handler),
  );
  if (frame.suspendedAwait && node.handler && state.pendingUserPromises.has(frame.suspendedAwait)) {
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
  const finallyContinues = walk(state, frame, node.finalizer);
  for (const exit of frame.exits.slice(firstExit, finalizerExit)) {
    for (const value of state.cleaned) if (!beforeFinally.has(value)) exit.add(value);
  }
  return continues && finallyContinues;
}

function walkForOf(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
): boolean | typeof UNHANDLED {
  if (!walk(state, frame, node.right)) return false;
  const iterable = identity(state, node.right, frame.environment);
  if (
    iterable?.type === "ArrayExpression" &&
    !arrayElements(state, iterable).some((item: AnyNode) => item?.type === "SpreadElement")
  ) {
    const control = {
      node,
      loop: true,
      continues: [] as Snapshot[],
      breaks: [] as Snapshot[],
    };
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
      continues = walk(state, frame, node.body);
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
    for (const checkpoint of control.breaks) {
      if (combined) merge(state, frame, combined, checkpoint);
      else restore(state, frame, checkpoint);
      combined = snapshot(state, frame);
    }
    return Boolean(combined);
  }
  return UNHANDLED;
}

function walkLoop(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  const pretest = node.type === "WhileStatement" || node.type === "ForStatement";
  let testResources: AnyNode[] = [];
  let mandatory = node.type === "DoWhileStatement";
  if (pretest) {
    if (!walk(state, frame, node.init)) return false;
    const resourceStart = state.resources.length;
    if (!walk(state, frame, node.test)) return false;
    const test = identity(state, node.test, frame.environment);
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
    const before = snapshot(state, frame);
    const resourceStart = state.resources.length;
    const firstExit = frame.exits.length;
    let bodyStopped = false;
    const repeats =
      node.type !== "DoWhileStatement" || node.test?.type !== "Literal" || Boolean(node.test.value);
    if (loop && repeats) state.loopDepth++;
    if (node.type === "ForStatement" || node.type === "DoWhileStatement") {
      const continues = walk(state, frame, node.body);
      bodyStopped = !continues && !control.continues.length;
      let updateState = continues ? snapshot(state, frame) : undefined;
      for (const checkpoint of control.continues) {
        if (updateState) merge(state, frame, updateState, checkpoint);
        else restore(state, frame, checkpoint);
        updateState = snapshot(state, frame);
      }
      if (
        updateState &&
        !walk(state, frame, node.type === "ForStatement" ? node.update : node.test)
      )
        bodyStopped = true;
    } else if (loop) {
      for (const [key, child] of Object.entries(node)) {
        if (
          key !== "__doctorParent" &&
          !(node.type === "ForOfStatement" && key === "right") &&
          !(pretest && ["init", "test"].includes(key))
        )
          if (!walk(state, frame, child) && key === "body") bodyStopped = !control.continues.length;
      }
    } else {
      if (!walk(state, frame, node.discriminant)) {
        frame.controls.pop();
        return false;
      }
      const discriminant = identity(state, node.discriminant, frame.environment);
      const entries: { index: number; state: Snapshot }[] = [];
      let unmatched = true;
      for (const [index, item] of node.cases.entries()) {
        if (!item.test) continue;
        if (!walk(state, frame, item.test)) {
          unmatched = false;
          break;
        }
        const test = identity(state, item.test, frame.environment);
        const known = discriminant?.type === "Literal" && test?.type === "Literal";
        if (!known || discriminant.value === test.value)
          entries.push({ index, state: snapshot(state, frame) });
        if (known && discriminant.value === test.value) {
          unmatched = false;
          break;
        }
      }
      if (unmatched)
        entries.push({
          index: node.cases.findIndex((item: AnyNode) => !item.test),
          state: snapshot(state, frame),
        });
      let combined: Snapshot | undefined;
      for (const { index, state: checkpoint } of entries) {
        restore(state, frame, checkpoint);
        if (index >= 0)
          walk(
            state,
            frame,
            node.cases.slice(index).flatMap((item: AnyNode) => item.consequent),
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
  }
  return true;
}

function walkJump(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  const target = node.type === "BreakStatement" && frame.labels.get(node.label?.name);
  if (target) {
    const exit = new Set(state.cleaned);
    frame.exits.push(exit);
    target.push({ exit, state: snapshot(state, frame) });
    return false;
  }
  if (node.type === "BreakStatement" && !node.label && frame.controls.at(-1)?.breaks) {
    frame.controls.at(-1)!.breaks!.push(snapshot(state, frame));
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
    control?.continues.push(snapshot(state, frame));
    if (control?.breaks) return false;
  }
  if (frame.controls.at(-1)?.loop || node.type === "ContinueStatement" || node.label)
    frame.exits.push(new Set(state.cleaned));
  return false;
}

function walkMemberChain(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  if (state.optionalSkipped.delete(node)) state.returned.delete(node);
  const base =
    node.type === "ChainExpression"
      ? node.expression
      : node.type === "CallExpression"
        ? node.callee
        : node.object;
  if (!walk(state, frame, base)) return false;
  const value = identity(state, base, frame.environment);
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
    if (node.computed && !walk(state, frame, node.property)) return false;
    const object = identity(state, node.object, frame.environment);
    const key = propertyKey(state, node, frame.environment);
    const classGetter = state.classGetters.get(object)?.get(key!);
    if (classGetter && !state.properties.get(object)?.has(key!)) {
      const completion = inspect(state, classGetter, [], frame.environment, frame.module, object);
      state.returned.set(node, completion.value);
      if (completion.abrupt) {
        frame.abrupt = true;
        frame.exits.push(new Set(state.cleaned));
        frame.thrownExits.add(frame.exits[frame.exits.length - 1]);
        frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
      }
      return completion.normal;
    }
    if (object?.type === "ObjectExpression" && key !== undefined) {
      const descriptor = effectiveProperties(state, object, frame.environment).get(key);
      const property = descriptor?.property;
      if (
        descriptor?.accessor &&
        property?.kind === "get" &&
        !state.properties.get(object)?.has(key)
      ) {
        const completion = inspect(
          state,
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
          frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
        }
        return completion.normal;
      }
    }
    return true;
  }
  if (!walk(state, frame, node.arguments)) return false;
  return visit(state, frame, node) !== false;
}
