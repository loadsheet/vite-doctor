import { isNode, isNodeOf, type Node, type NodeOf } from "../../../../core/ast.js";
import { interpretNode } from "./control-flow.js";
import { adoptPromise } from "./promises.js";
import { isFunctionNode, unwrapResourceExpression, walkEvaluation } from "./scope.js";
import type { Completion, Environment, EvaluationFrame, InterpreterState, Value } from "./state.js";
import {
  arrayExpression,
  callExpression,
  computedMember,
  identifier,
  literal,
  objectExpression,
  opaque,
} from "./synthetic.js";
import {
  arrayElements,
  effectiveProperties,
  identity,
  keyValue,
  type LiteralValue,
  memberKeyAt,
} from "./values.js";

/** Thrown inside `bindResource` when evaluating a default value or a getter throws. */
class AbruptBinding extends Error {}

/** The value of a literal node, `undefined` for any other node. */
function literalOfValue(node: Value): LiteralValue {
  return isNodeOf(node, "Literal") ? node.value : undefined;
}

export function bindResource(
  state: InterpreterState,
  pattern: Node | null | undefined,
  argument: Value,
  local: Environment,
  module = false,
): boolean {
  const read = (object: Value, key: string): Value => {
    const descriptor = effectiveProperties(state, object, local).get(key);
    if (
      descriptor?.accessor &&
      descriptor.property.kind === "get" &&
      !state.properties.get(object)?.has(key)
    ) {
      const completion = inspect(
        state,
        descriptor.property.value,
        [],
        local,
        module,
        descriptor.receiver,
      );
      if (!completion.normal) throw new AbruptBinding();
      return completion.value;
    }
    return identity(state, computedMember(object, literal(key)), local);
  };
  const bind = (pattern: Node | null | undefined, argument: Value): void => {
    if (!pattern) return;
    if (pattern.type === "Identifier") local.set(pattern, argument);
    else if (pattern.type === "AssignmentPattern") {
      const useDefault =
        argument === undefined ||
        argument === "undefined" ||
        (isNodeOf(argument, "UnaryExpression") && argument.operator === "void");
      if (useDefault && !evaluate(state, pattern.right, local, module).normal)
        throw new AbruptBinding();
      bind(pattern.left, useDefault ? identity(state, pattern.right, local) : argument);
    } else if (pattern.type === "ArrayPattern" && isNodeOf(argument, "ArrayExpression")) {
      const array = argument;
      for (const [index, element] of pattern.elements.entries()) {
        if (element?.type === "RestElement")
          bind(
            element.argument,
            arrayExpression(
              arrayElements(state, array)
                .slice(index)
                .map((_, offset) => read(array, String(index + offset))),
            ),
          );
        else bind(element, read(array, String(index)));
      }
    } else if (pattern.type === "ObjectPattern") {
      const excluded = new Set<string>();
      let unknownExclusion = false;
      for (const property of pattern.properties) {
        if (property.type === "RestElement") {
          if (!isNodeOf(argument, "ObjectExpression") || unknownExclusion) {
            bind(property.argument, opaque());
            continue;
          }
          const rest = objectExpression([]);
          const entries = new Map<string, Value>();
          for (const item of argument.properties) {
            if (item.type === "SpreadElement") continue;
            const key = item.computed ? literalOfValue(item.key) : keyValue(item.key);
            if (key !== undefined && !excluded.has(String(key)))
              entries.set(String(key), read(argument, String(key)));
          }
          for (const key of state.properties.get(argument)?.keys() ?? [])
            if (!excluded.has(key)) entries.set(key, read(argument, key));
          state.properties.set(rest, entries);
          bind(property.argument, rest);
        } else {
          const key = property.computed
            ? literalOfValue(identity(state, property.key, local))
            : keyValue(property.key);
          if (key === undefined) {
            unknownExclusion = true;
            bind(property.value, opaque());
            continue;
          }
          excluded.add(String(key));
          const missing =
            isNodeOf(argument, "ObjectExpression") &&
            !state.properties.get(argument)?.has(String(key)) &&
            !argument.properties.some(
              (item) =>
                item.type === "SpreadElement" ||
                item.computed ||
                String(keyValue(item.key)) === String(key),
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
    if (!(error instanceof AbruptBinding)) throw error;
    return false;
  }
}

export function inspect(
  state: InterpreterState,
  input: Value,
  args: readonly Value[] = [],
  environment: Environment = state.values,
  module = false,
  receiver?: Value,
): Completion {
  let target = unwrapResourceExpression(input);
  if (isNodeOf(target, "MemberExpression")) receiver = identity(state, target.object, environment);
  if (isNodeOf(target, "Identifier") || isNodeOf(target, "MemberExpression")) {
    const value = identity(state, target, environment);
    if (
      state.resources.some(
        (resource) => resource.value === value && resource.kind === "subscription",
      )
    )
      state.cleaned.add(value);
    target = state.lexicalEnvironments.has(value) ? value : (state.callbacks.get(value) ?? value);
  }
  if (isNodeOf(target, "MemberExpression")) {
    const method = memberKeyAt(state, target);
    if (method === "call" || method === "apply") {
      const forwarded = identity(state, args[1], environment);
      if (
        method === "apply" &&
        forwarded !== undefined &&
        !isNodeOf(forwarded, "ArrayExpression") &&
        !(isNodeOf(forwarded, "Literal") && forwarded.value == null)
      )
        return { normal: true, abrupt: false };
      return inspect(
        state,
        target.object,
        method === "call"
          ? args.slice(1)
          : isNodeOf(forwarded, "ArrayExpression")
            ? arrayElements(state, forwarded)
            : [],
        environment,
        module,
        identity(state, args[0], environment),
      );
    }
  }
  if (target === "clearInterval" || target === "clearTimeout") {
    const handle = identity(state, args[0], environment);
    for (const resource of state.resources)
      if (
        ["interval", "timeout"].includes(resource.kind) &&
        (resource.value === handle || state.alternatives.get(handle)?.includes(resource.value))
      )
        state.cleaned.add(resource.value);
    return { normal: true, abrupt: false };
  }
  if (target === "setInterval" || target === "setTimeout") {
    if (state.evaluatingCall) return { normal: true, abrupt: false };
    return evaluate(state, callExpression(identifier(target), args), environment, module);
  }
  const captured = state.lexicalEnvironments.get(target);
  if (captured) {
    if (state.lexicalReceivers.has(target)) receiver = state.lexicalReceivers.get(target);
    target = state.callbacks.get(target) ?? target;
  }
  if (
    isNodeOf(target, "CallExpression") &&
    isNodeOf(target.callee, "MemberExpression") &&
    memberKeyAt(state, target.callee) === "bind" &&
    !state.visited.has(target)
  ) {
    return inspectBoundCall(state, target, target.callee.object, args, environment, module);
  }
  if (state.visited.has(target)) return { normal: false, abrupt: true };
  if (!isFunctionNode(target) || target.generator) return { normal: true, abrupt: false };
  state.visited.add(target);
  const local: Environment = new Map([...environment, ...(captured ?? [])]);
  if (target.type === "FunctionExpression" && target.id) local.set(target.id, target);
  local.set(state.thisBinding, receiver);
  for (const [index, param] of target.params.entries()) {
    const bound =
      param.type === "RestElement"
        ? bindResource(
            state,
            param.argument,
            arrayExpression(args.slice(index).map((arg) => identity(state, arg, environment))),
            local,
          )
        : bindResource(state, param, identity(state, args[index], environment), local, module);
    if (!bound) {
      state.visited.delete(target);
      return { normal: false, abrupt: true };
    }
  }
  const parentPath = state.currentPath;
  const promise = target.async ? opaque() : undefined;
  if (promise) {
    state.pendingUserPromises.add(promise);
    state.promiseCompletions.set(promise, { normal: false, abrupt: false });
  }
  const completion = evaluate(state, target.body, local, module, target.async, promise);
  state.currentPath = parentPath;
  for (const binding of environment.keys()) {
    if (binding !== state.thisBinding && local.has(binding))
      environment.set(binding, local.get(binding));
  }
  state.visited.delete(target);
  if (promise) {
    if (completion.suspended) return { normal: true, abrupt: false, value: promise };
    state.promises.set(promise, completion.value);
    const settled = adoptPromise(state, completion);
    state.promiseCompletions.set(promise, settled);
    return { normal: true, abrupt: false, value: promise };
  }
  return completion;
}

/** `bound.bind(thisArg, ...)` called with `args`: calls `bound` with `thisArg` as the receiver. */
function inspectBoundCall(
  state: InterpreterState,
  target: NodeOf<"CallExpression">,
  bound: NodeOf<"CallExpression">["callee"],
  args: readonly Value[],
  environment: Environment,
  module: boolean,
): Completion {
  state.visited.add(target);
  const boundArgs = [...target.arguments.slice(1), ...args];
  let completion: Completion = { normal: true, abrupt: false };
  if (bound.type === "MemberExpression") {
    if (
      identity(state, bound.object, environment) ===
      identity(state, target.arguments[0], environment)
    )
      completion = evaluate(state, callExpression(bound, boundArgs), environment, module);
  } else {
    const callable = identity(state, bound, environment);
    if (callable === "setInterval" || callable === "setTimeout")
      completion = evaluate(state, callExpression(bound, boundArgs), environment, module);
    else
      completion = inspect(
        state,
        bound,
        boundArgs,
        environment,
        module,
        identity(state, target.arguments[0], environment),
      );
  }
  state.visited.delete(target);
  return completion;
}

export function inspectEvaluatedCall(
  state: InterpreterState,
  target: Value,
  args: readonly Value[],
  environment: Environment,
  module: boolean,
  receiver?: Value,
): Completion {
  state.evaluatingCall++;
  try {
    return inspect(state, target, args, environment, module, receiver);
  } finally {
    state.evaluatingCall--;
  }
}

export function evaluate(
  state: InterpreterState,
  root: Node,
  environment: Environment,
  module: boolean,
  asyncFunction = false,
  resultPromise?: Value,
): Completion {
  const frame: EvaluationFrame = {
    environment,
    module,
    asyncFunction,
    resultPromise,
    exits: [],
    exitedDisposers: [],
    thrownExits: new Set(),
    throwStates: new Map(),
    normal: false,
    abrupt: false,
    returns: [],
    returnPaths: [],
    pendingAwait: undefined,
    suspendedAwait: undefined,
    controls: [],
    labels: new Map(),
    completed: new Set(),
  };
  walkEvaluation(root, (node) => {
    if (node.type === "FunctionDeclaration" && node.id) state.callbacks.set(node.id, node);
  });
  if (interpretNode(state, frame, root)) {
    frame.normal = true;
    frame.returns.push(
      root.type === "BlockStatement" || root.type === "Program"
        ? undefined
        : identity(state, root, frame.environment),
    );
    frame.returnPaths.push(new Map(state.currentPath));
    frame.exits.push(new Set(state.cleaned));
  }
  for (const value of state.cleaned) {
    if (frame.exits.some((exit) => !exit.has(value))) state.cleaned.delete(value);
  }
  if (frame.module) state.disposers = [...new Set([...state.disposers, ...frame.exitedDisposers])];
  let value = frame.returns[0];
  if (!frame.returns.every((item) => item === value)) {
    value = opaque();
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

/**
 * A copy of `node` for the statements that run after an await resumes: every await, and every
 * node that already ran, becomes an identifier that stands for its value.
 */
export function resumeExpression(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: Node,
  captured: Environment,
): Node {
  if (node.type === "AwaitExpression" || frame.completed.has(node)) {
    const saved = identifier("__doctorAwaitValue");
    state.returned.set(
      saved,
      node.type === "AwaitExpression" ? node : identity(state, node, captured),
    );
    return saved;
  }
  const resume = (child: unknown): unknown => {
    if (Array.isArray(child)) return child.map(resume);
    return isNode(child) ? resumeExpression(state, frame, child, captured) : child;
  };
  const copy = { ...node };
  for (const key of Object.keys(node)) {
    if (key !== "__doctorParent") Reflect.set(copy, key, resume(Reflect.get(node, key)));
  }
  return copy;
}
