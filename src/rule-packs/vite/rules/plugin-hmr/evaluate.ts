import type { AnyNode } from "../shared.js";
import { walk } from "./control-flow.js";
import { adoptPromise } from "./promises.js";
import { unwrapResourceExpression, walkEvaluation } from "./scope.js";
import type { Completion, EvaluationFrame, InterpreterState, Snapshot } from "./state.js";
import { arrayElements, effectiveProperties, identity, propertyKey } from "./values.js";

export function bindResource(
  state: InterpreterState,
  pattern: AnyNode,
  argument: AnyNode,
  local: Map<AnyNode, AnyNode>,
  module = false,
): boolean {
  const abruptBinding = {};
  const read = (object: AnyNode, key: string): AnyNode => {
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
      if (!completion.normal) throw abruptBinding;
      return completion.value;
    }
    const member = {
      type: "MemberExpression",
      object,
      property: { type: "Literal", value: key },
      computed: true,
    };
    return identity(state, member, local);
  };
  const bind = (pattern: AnyNode, argument: AnyNode): void => {
    if (!pattern) return;
    if (pattern.type === "Identifier") local.set(pattern, argument);
    else if (pattern.type === "AssignmentPattern") {
      const useDefault =
        argument === undefined ||
        argument === "undefined" ||
        (argument?.type === "UnaryExpression" && argument.operator === "void");
      if (useDefault && !evaluate(state, pattern.right, local, module).normal) throw abruptBinding;
      bind(pattern.left, useDefault ? identity(state, pattern.right, local) : argument);
    } else if (pattern.type === "ArrayPattern" && argument?.type === "ArrayExpression") {
      for (const [index, element] of pattern.elements.entries()) {
        if (element?.type === "RestElement")
          bind(element.argument, {
            type: "ArrayExpression",
            elements: arrayElements(state, argument)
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
            ? identity(state, property.key, local)?.value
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

export function inspect(
  state: InterpreterState,
  target: AnyNode,
  args: AnyNode[] = [],
  environment = state.values,
  module = false,
  receiver?: AnyNode,
): Completion {
  target = unwrapResourceExpression(target);
  if (target?.type === "MemberExpression") receiver = identity(state, target.object, environment);
  if (target?.type === "Identifier" || target?.type === "MemberExpression") {
    const value = identity(state, target, environment);
    if (
      state.resources.some(
        (resource) => resource.value === value && resource.kind === "subscription",
      )
    )
      state.cleaned.add(value);
    target = state.lexicalEnvironments.has(value) ? value : (state.callbacks.get(value) ?? value);
  }
  if (
    target?.type === "MemberExpression" &&
    ["call", "apply"].includes(propertyKey(state, target)!)
  ) {
    const forwarded = identity(state, args[1], environment);
    if (
      propertyKey(state, target) === "apply" &&
      forwarded !== undefined &&
      forwarded?.type !== "ArrayExpression" &&
      !(forwarded?.type === "Literal" && forwarded.value == null)
    )
      return { normal: true, abrupt: false };
    return inspect(
      state,
      target.object,
      propertyKey(state, target) === "call"
        ? args.slice(1)
        : forwarded?.type === "ArrayExpression"
          ? arrayElements(state, forwarded)
          : [],
      environment,
      module,
      identity(state, args[0], environment),
    );
  }
  if (["clearInterval", "clearTimeout"].includes(target)) {
    const handle = identity(state, args[0], environment);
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
    return evaluate(
      state,
      { type: "CallExpression", callee, arguments: args },
      environment,
      module,
    );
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
    propertyKey(state, target.callee) === "bind" &&
    !state.visited.has(target)
  ) {
    return inspectBoundCall(state, target, args, environment, module);
  }
  if (state.visited.has(target)) return { normal: false, abrupt: true };
  if (
    !target ||
    target.generator ||
    !["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(target.type)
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
            state,
            param.argument,
            {
              type: "ArrayExpression",
              elements: args.slice(index).map((arg) => identity(state, arg, environment)),
            },
            local,
          )
        : bindResource(state, param, identity(state, args[index], environment), local, module);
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
  const completion = evaluate(state, target.body, local, module, Boolean(target.async), promise);
  state.currentPath = parentPath;
  for (const binding of environment.keys()) {
    if (binding !== state.thisBinding && local.has(binding))
      environment.set(binding, local.get(binding));
  }
  state.visited.delete(target);
  if (target.async) {
    if (completion.suspended) return { normal: true, abrupt: false, value: promise };
    state.promises.set(promise, completion.value);
    const settled = adoptPromise(state, completion);
    state.promiseCompletions.set(promise, settled);
    return { normal: true, abrupt: false, value: promise };
  }
  return completion;
}

function inspectBoundCall(
  state: InterpreterState,
  target: AnyNode,
  args: AnyNode[],
  environment: Map<any, any>,
  module: boolean,
): Completion {
  state.visited.add(target);
  const bound = target.callee.object;
  const boundArgs = [...target.arguments.slice(1), ...args];
  let completion: Completion = { normal: true, abrupt: false };
  if (bound.type === "MemberExpression") {
    if (
      identity(state, bound.object, environment) ===
      identity(state, target.arguments[0], environment)
    )
      completion = evaluate(
        state,
        { type: "CallExpression", callee: bound, arguments: boundArgs },
        environment,
        module,
      );
  } else {
    const callable = identity(state, bound, environment);
    if (callable === "setInterval" || callable === "setTimeout")
      completion = evaluate(
        state,
        { type: "CallExpression", callee: bound, arguments: boundArgs },
        environment,
        module,
      );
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
  target: AnyNode,
  args: AnyNode[],
  environment: Map<AnyNode, AnyNode>,
  module: boolean,
  receiver?: AnyNode,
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
  if (walk(state, frame, root)) {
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

export function resumeExpression(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
  captured: Map<AnyNode, AnyNode>,
): AnyNode {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node))
    return node.map((child) => resumeExpression(state, frame, child, captured));
  if (node.type === "AwaitExpression" || frame.completed.has(node)) {
    const saved = { type: "Identifier", name: "__doctorAwaitValue" };
    state.returned.set(
      saved,
      node.type === "AwaitExpression" ? node : identity(state, node, captured),
    );
    return saved;
  }
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => key !== "__doctorParent")
      .map(([key, child]) => [key, resumeExpression(state, frame, child, captured)]),
  );
}
