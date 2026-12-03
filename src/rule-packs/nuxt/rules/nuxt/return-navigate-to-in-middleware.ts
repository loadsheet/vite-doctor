import { AnyNode, createRule, nearestFunctionOrProgram, walkScriptLocal } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import { unwrapExpression } from "../../../../core/internal/request-values.js";
import { isFunctionNode } from "./async-data.js";
import { routingCalleeName, routingReferences } from "./routing-bindings.js";
import { fileScriptScope } from "../../../../core/internal/script-scope.js";
import { parentOf } from "../../../../core/ast.js";
import type { RuleContext } from "../../../../core/index.js";

const NUXT_IMPORT_SOURCES =
  /^(?:#app|nuxt\/app|(?:.*\/)?nuxt\/dist\/app)(?:\/(?:composables\/router|index)(?:\.[cm]?[jt]s)?)?$/;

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
    let handlers: Set<number> | undefined;
    return {
      CallExpression(node: AnyNode) {
        if (!ctx.helpers.isCall(node, "navigateTo")) return;
        const expression = navigationExpression(node);
        if (isReturned(expression)) return;
        const statement = parentOf(expression);
        const owner = nearestFunctionOrProgram(expression);
        handlers ??= middlewareHandlers(ctx);
        const inHandler = isFunctionNode(owner) && handlers.has(owner.start);
        let inCallback = false;
        for (
          let ancestor = parentOf(owner);
          !inHandler && ancestor;
          ancestor = parentOf(ancestor)
        ) {
          if (isFunctionNode(ancestor) && handlers.has(ancestor.start)) {
            inCallback = true;
            break;
          }
        }
        const fixStart = statement?.start;
        ctx.report(
          diagnostics.NUXT0052({
            why: inCallback
              ? "This navigateTo() runs inside a nested function, so its result never reaches the route middleware and Nuxt cannot stop or redirect the navigation."
              : inHandler
                ? "Route middleware must return navigateTo() so Nuxt can stop or redirect the navigation."
                : "This navigateTo() result is discarded, and Doctor cannot verify the enclosing code is a route middleware handler.",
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
              statement?.type === "ExpressionStatement" && inHandler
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

function middlewareHandlers(ctx: RuleContext): Set<number> {
  const handlers = new Set<number>();
  const program = fileScriptScope(ctx)?.ast;
  if (!program) return handlers;
  const references = routingReferences(ctx);
  const calleeName = (node: AnyNode) => routingCalleeName(ctx, node.callee, NUXT_IMPORT_SOURCES);

  function resolve(input: AnyNode, seen = new Set<AnyNode>()): AnyNode {
    const node = unwrapExpression(input);
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (node.type === "Identifier") {
      const binding = references.get(node.start)?.resolved;
      if (
        binding?.defs.length !== 1 ||
        binding.references.some((ref) => ref.isWrite() && !ref.init)
      )
        return;
      const definition = binding.defs[0];
      if (definition?.type === "FunctionName" && definition.node.type === "FunctionDeclaration")
        return definition.node;
      if (
        definition?.type === "Variable" &&
        definition.parent.kind === "const" &&
        definition.node.id.type === "Identifier"
      )
        return resolve(definition.node.init, seen);
      return;
    }
    if (node.type === "CallExpression" && calleeName(node) === "defineNuxtRouteMiddleware")
      return resolve(node.arguments[0], seen);
    return node;
  }

  function add(handler: AnyNode) {
    if (isFunctionNode(handler) && !handler.generator) handlers.add(handler.start);
  }

  for (const statement of program.body) {
    if (statement.type === "ExportDefaultDeclaration") add(resolve(statement.declaration));
  }
  walkScriptLocal(program, (node) => {
    if (node.type !== "CallExpression" || calleeName(node) !== "addRouteMiddleware") return;
    const [firstArgument, secondArgument] = node.arguments;
    if (firstArgument?.type === "SpreadElement") return;
    const first = resolve(firstArgument);
    if (isFunctionNode(first)) {
      add(first);
    } else if (
      secondArgument &&
      secondArgument.type !== "SpreadElement" &&
      (first?.type !== "Literal" || typeof first.value === "string")
    ) {
      add(resolve(secondArgument));
    }
  });
  return handlers;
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
    ].includes(parentOf(current)?.type)
  )
    current = parentOf(current);
  return current;
}

function isReturned(node: AnyNode): boolean {
  const parent = parentOf(node);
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
