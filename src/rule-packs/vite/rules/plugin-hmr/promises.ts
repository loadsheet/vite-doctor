import type { AnyNode } from "../shared.js";
import { merge, restore, snapshot } from "./branches.js";
import { walk } from "./control-flow.js";
import { inspect } from "./evaluate.js";
import {
  type Completion,
  type EvaluationFrame,
  type InterpreterState,
  UNHANDLED,
} from "./state.js";
import { arrayElements, identity } from "./values.js";

function enqueueReactions(state: InterpreterState, promise: AnyNode, completion: Completion) {
  for (const reaction of state.pendingPromiseReactions.get(promise) ?? []) {
    if (reaction.finally) {
      state.microtasks.push({
        environment: reaction.environment,
        task: () => {
          const final = adoptPromise(
            state,
            inspect(state, reaction.finally, [], reaction.environment, true),
          );
          const settled = final.abrupt
            ? { normal: completion.normal && final.normal, abrupt: true, value: final.value }
            : completion;
          state.promiseCompletions.set(reaction.result, settled);
          if (settled.normal) state.promises.set(reaction.result, settled.value);
          enqueueReactions(state, reaction.result, settled);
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
          enqueueReactions(state, reaction.result, completion);
        },
      });
  }
}

export function adoptPromise(state: InterpreterState, completion: Completion): Completion {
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
}

export function drainMicrotasks(state: InterpreterState) {
  while (state.microtasks.length) {
    const { callback, args, environment, result, resumeAwait, task } = state.microtasks.shift()!;
    if (task) {
      task();
      continue;
    }
    const completion = adoptPromise(state, inspect(state, callback, args ?? [], environment, true));
    if (resumeAwait)
      for (const binding of state.values.keys()) {
        if (environment.has(binding)) state.values.set(binding, environment.get(binding));
      }
    if (result) {
      state.promiseCompletions.set(result, completion);
      if (completion.normal) state.promises.set(result, completion.value);
      enqueueReactions(state, result, completion);
    }
  }
}

export function visitPromiseCombinator(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
  method: AnyNode,
): boolean | undefined {
  const promise = {};
  const value = identity(state, node.arguments[0], frame.environment);
  const aggregate = ["all", "allSettled", "race", "any"].includes(method!);
  if (aggregate && value?.type !== "ArrayExpression") return true;
  if (
    aggregate &&
    arrayElements(state, value).some((item: AnyNode) => item?.type === "SpreadElement")
  )
    return true;
  if (aggregate) {
    const items = arrayElements(state, value).map((item: AnyNode) =>
      identity(state, item, frame.environment),
    );
    const updateAggregate = () => {
      const settled = (item: AnyNode) => {
        const completion = state.promiseCompletions.get(item);
        return !completion || completion.normal || completion.abrupt;
      };
      const canFulfill = (item: AnyNode) => state.promiseCompletions.get(item)?.normal !== false;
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
        state.promises.set(promise, winner ? (state.promises.get(winner) ?? winner) : undefined);
      }
      if (method === "any" && !items.length) completion.abrupt = true;
      const previous = state.promiseCompletions.get(promise);
      const next = {
        ...completion,
        value: method === "race" && !completion.normal ? firstCompletion?.value : undefined,
      };
      state.promiseCompletions.set(promise, next);
      if ((next.normal || next.abrupt) && !previous?.normal && !previous?.abrupt)
        enqueueReactions(state, promise, {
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

export function visitPromiseReaction(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
  method: AnyNode,
): boolean | undefined {
  const promise = identity(state, node.callee.object, frame.environment);
  const previous = state.promiseCompletions.get(promise)!;
  const fulfilledHandler = method === "then" ? node.arguments[0] : undefined;
  const rejectedHandler =
    method === "then" ? node.arguments[1] : method === "catch" ? node.arguments[0] : undefined;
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
      const before = mixed ? snapshot(state, frame) : undefined;
      const parentPath = state.currentPath;
      const settlement = {};
      const runFinally = (incoming: Completion | undefined): Completion | undefined => {
        if (!finallyHandler || !incoming) return incoming;
        const final = adoptPromise(
          state,
          inspect(state, finallyHandler, [], frame.environment, frame.module),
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
                state,
                fulfilledHandler,
                [state.promises.get(promise)],
                frame.environment,
                frame.module,
              )
            : { normal: true, abrupt: false, value: state.promises.get(promise) }
          : undefined,
      );
      const afterFulfilled = mixed ? snapshot(state, frame) : undefined;
      if (before) {
        restore(state, frame, before);
        state.currentPath = new Map(parentPath).set(settlement, false);
      }
      const rejected = runFinally(
        previous.abrupt
          ? rejectedHandler
            ? inspect(state, rejectedHandler, [previous.value], frame.environment, frame.module)
            : { normal: false, abrupt: true, value: previous.value }
          : undefined,
      );
      if (afterFulfilled) merge(state, frame, afterFulfilled, snapshot(state, frame));
      state.currentPath = parentPath;
      const completion: Completion = {
        normal: Boolean(fulfilled?.normal || rejected?.normal),
        abrupt: Boolean(fulfilled?.abrupt || rejected?.abrupt),
        value: fulfilled?.value ?? rejected?.value,
      };
      const settled = adoptPromise(state, completion);
      if (state.pendingFetchPromises.has(promise)) state.pendingFetchPromises.add(result);
      if (settled.normal) state.promises.set(result, settled.value);
      state.promiseCompletions.set(result, settled);
      enqueueReactions(state, result, settled);
    },
  });
  return true;
}

export function walkNewPromise(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
): boolean | typeof UNHANDLED {
  if (!walk(state, frame, node.arguments)) return false;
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
    const adopted = adoptPromise(state, { normal: true, abrupt: false, value });
    completion = {
      ...completion,
      normal: completion.normal || adopted.normal,
      abrupt: completion.abrupt || adopted.abrupt,
      value: adopted.value,
    };
    state.promiseCompletions.set(promise, completion);
    if (completion.normal) state.promises.set(promise, completion.value);
    enqueueReactions(state, promise, completion);
  });
  state.promiseSettlers.set(reject, (value) => {
    if (alreadySettled()) return;
    settledPaths.push(new Map(state.currentPath));
    completion = { ...completion, abrupt: true, value };
    state.promiseCompletions.set(promise, completion);
    enqueueReactions(state, promise, completion);
  });
  const executor = inspect(
    state,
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

export function walkAwait(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  if (!walk(state, frame, node.argument)) return false;
  const awaited = identity(state, node.argument, frame.environment);
  if (!frame.asyncFunction && state.microtasks.length) drainMicrotasks(state);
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
    frame.throwStates.set(frame.exits[frame.exits.length - 1], snapshot(state, frame));
  }
  return !frame.pendingAwait && (completion?.normal ?? true);
}
