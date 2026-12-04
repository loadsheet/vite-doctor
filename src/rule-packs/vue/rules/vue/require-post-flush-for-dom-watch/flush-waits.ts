import { isFunctionNode, scopeNode, type Node } from "../../../../../core/ast.js";
import { type Analysis, bindingOf, vueFunction } from "./analysis.js";
import { staticProperty } from "./paths.js";

const TIMERS = ["setTimeout", "requestAnimationFrame"];

/** The one expression a plain function evaluates: its expression body or its only statement. */
function soleExpression(fn: Node | null | undefined) {
  if (!isFunctionNode(fn) || fn.async || fn.generator) return undefined;
  const { body } = fn;
  if (!body) return undefined;
  if (body.type !== "BlockStatement") return body;
  if (body.body.length !== 1) return undefined;
  const [statement] = body.body;
  if (statement.type === "ExpressionStatement") return statement.expression;
  if (statement.type === "ReturnStatement") return statement.argument;
  return undefined;
}

/** `new Promise((resolve) => setTimeout(resolve))`, or the same with `requestAnimationFrame`. */
function isTimerPromise(analysis: Analysis, node: Node | null | undefined): boolean {
  if (
    node?.type !== "NewExpression" ||
    node.callee.type !== "Identifier" ||
    node.callee.name !== "Promise" ||
    bindingOf(analysis, node.callee)
  )
    return false;
  const executor = node.arguments.at(0);
  if (!isFunctionNode(executor)) return false;
  const resolve = executor.params.at(0);
  if (
    resolve?.type !== "Identifier" ||
    !executor.params.every((param) => param.type === "Identifier")
  )
    return false;
  const timer = soleExpression(executor);
  if (timer?.type !== "CallExpression" || timer.optional) return false;
  const { callee } = timer;
  const name =
    callee.type === "Identifier" && !bindingOf(analysis, callee)
      ? callee.name
      : callee.type === "MemberExpression" &&
          !callee.optional &&
          callee.object.type === "Identifier" &&
          callee.object.name === "window" &&
          !bindingOf(analysis, callee.object)
        ? staticProperty(callee)
        : undefined;
  if (!name || !TIMERS.includes(name)) return false;
  const callback = timer.arguments.at(0);
  const forwarded = soleExpression(callback);
  const resolver =
    callback?.type === "Identifier"
      ? callback
      : forwarded?.type === "CallExpression" && !forwarded.optional
        ? forwarded.callee
        : undefined;
  const binding = bindingOf(analysis, resolver);
  return (
    !!binding &&
    binding.defs.some((def) => scopeNode(def.name) === resolve) &&
    binding.references.length === 1
  );
}

export function waitsForFlush(analysis: Analysis, node: Node | null | undefined): boolean {
  return (
    (node?.type === "CallExpression" && vueFunction(analysis, node.callee, ["nextTick"])) ||
    isTimerPromise(analysis, node)
  );
}
