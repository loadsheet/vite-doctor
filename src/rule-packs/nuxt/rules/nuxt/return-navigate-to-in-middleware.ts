import { AnyNode, createRule, nearestFunctionOrProgram } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import type { RuleContext } from "../../../../core/index.js";

export const returnNavigateToInMiddleware = createRule({
  meta: {
    id: "nuxt/routing/return-navigateto-in-middleware",
    title: "Return navigateTo in route middleware",
    category: "routing",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "safe",
    docsUrl: "https://nuxt.com/docs/4.x/api/utils/navigate-to#within-route-middleware",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["navigateTo"] },
  },
  create(ctx) {
    if (
      !ctx.file.relativePath.includes("/middleware/") &&
      !ctx.file.relativePath.startsWith("middleware/") &&
      !ctx.file.relativePath.startsWith("app/middleware/")
    )
      return;
    return {
      CallExpression(node: AnyNode) {
        if (!ctx.helpers.isCall(node, "navigateTo")) return;
        const expression = navigationExpression(node);
        if (isReturned(expression)) return;
        const statement = expression.__doctorParent;
        const scope = nearestFunctionOrProgram(expression);
        const inCallback = scope?.type !== "Program" && !isMiddlewareFunction(ctx, scope);
        const fixStart = expression.start;
        ctx.report(
          diagnostics.NUXT0052({
            why: inCallback
              ? "This navigateTo() runs inside a nested function, so its result never reaches the route middleware and Nuxt cannot stop or redirect the navigation."
              : "Route middleware must return navigateTo() so Nuxt can stop or redirect the navigation.",
            fix: inCallback
              ? "Move the check out of the nested function and return navigateTo() from the route middleware itself."
              : "Return the navigateTo() result from the route middleware.",
          }),
          {
            ruleId: "nuxt/routing/return-navigateto-in-middleware",
            severity: "error",
            category: "routing",
            file: ctx.file.path,
            range: ctx.range(node),
            fix:
              statement?.type === "ExpressionStatement" &&
              scope &&
              scope.type !== "Program" &&
              !inCallback
                ? {
                    kind: "safe",
                    edits: [{ range: { start: fixStart, end: fixStart }, text: "return " }],
                  }
                : null,
          },
        );
      },
    };
  },
});

// A `return` added inside a watcher or other callback returns from that callback, not from the
// middleware, so only the middleware function itself gets the safe fix.
function isMiddlewareFunction(ctx: RuleContext, fn: AnyNode): boolean {
  const parent = fn?.__doctorParent;
  if (parent?.type === "ExportDefaultDeclaration") return true;
  if (parent?.type !== "CallExpression" || !parent.arguments?.includes(fn)) return false;
  const callee = ctx.helpers.getCalleeName(parent);
  return callee === "defineNuxtRouteMiddleware" || callee === "addRouteMiddleware";
}

function navigationExpression(node: AnyNode): AnyNode {
  let current = node;
  while (
    [
      "AwaitExpression",
      "ParenthesizedExpression",
      "TSAsExpression",
      "TSSatisfiesExpression",
      "TSNonNullExpression",
      "TSTypeAssertion",
    ].includes(current.__doctorParent?.type)
  )
    current = current.__doctorParent;
  return current;
}

function isReturned(node: AnyNode): boolean {
  const parent = node.__doctorParent;
  if (!parent) return false;
  if (parent.type === "ReturnStatement" && parent.argument === node) return true;
  if (parent.type === "ArrowFunctionExpression" && parent.body === node) return true;
  if (
    parent.type === "ConditionalExpression" &&
    (parent.consequent === node || parent.alternate === node)
  )
    return isReturned(navigationExpression(parent));
  if (parent.type === "LogicalExpression" && parent.right === node)
    return isReturned(navigationExpression(parent));
  return false;
}
