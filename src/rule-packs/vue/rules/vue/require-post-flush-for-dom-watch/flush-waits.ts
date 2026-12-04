import type { AnyNode } from "../../../../../core/rule-authoring.js";
import type { ScopeVariable } from "../../../../../core/internal/script-scope.js";
import { type Analysis, vueFunction } from "./analysis.js";
import { staticProperty } from "./paths.js";

export const FUNCTION_TYPES = [
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
];

const TIMERS = ["setTimeout", "requestAnimationFrame"];

export type BindingOf = (identifier: AnyNode) => ScopeVariable | null | undefined;

function soleExpression(fn: AnyNode): AnyNode {
  if (!FUNCTION_TYPES.includes(fn?.type) || fn.async || fn.generator) return undefined;
  const body = fn.body;
  if (body.type !== "BlockStatement") return body;
  if (body.body.length !== 1) return undefined;
  const [statement] = body.body;
  if (statement.type === "ExpressionStatement") return statement.expression;
  if (statement.type === "ReturnStatement") return statement.argument;
}

function isTimerPromise(node: AnyNode, bindingOf: BindingOf): boolean {
  if (node?.type !== "NewExpression" || node.callee?.name !== "Promise" || bindingOf(node.callee))
    return false;
  const executor = node.arguments[0];
  const resolve = executor?.params?.[0];
  if (
    resolve?.type !== "Identifier" ||
    !executor.params.every((param: AnyNode) => param.type === "Identifier")
  )
    return false;
  const timer = soleExpression(executor);
  if (timer?.type !== "CallExpression" || timer.optional) return false;
  const { callee } = timer;
  const name =
    callee.type === "Identifier" && !bindingOf(callee)
      ? callee.name
      : callee.type === "MemberExpression" &&
          !callee.optional &&
          callee.object.name === "window" &&
          !bindingOf(callee.object)
        ? staticProperty(callee)
        : undefined;
  if (!name || !TIMERS.includes(name)) return false;
  const callback = timer.arguments[0];
  const forwarded = soleExpression(callback);
  const resolver =
    callback?.type === "Identifier"
      ? callback
      : forwarded?.type === "CallExpression" && !forwarded.optional
        ? forwarded.callee
        : undefined;
  const binding = bindingOf(resolver);
  return (
    !!binding && binding.defs.some((def) => def.name === resolve) && binding.references.length === 1
  );
}

export function waitsForFlush(analysis: Analysis, node: AnyNode): boolean {
  return (
    (node?.type === "CallExpression" && vueFunction(analysis, node.callee, ["nextTick"])) ||
    isTimerPromise(node, (identifier) => analysis.references.get(identifier)?.resolved)
  );
}
