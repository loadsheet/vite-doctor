import type { RuleContext } from "../../../core/index.js";
import { fileTextScope, type ScriptScope } from "../../../core/internal/script-scope.js";
import type { ArrowFunctionExpression, Function as FunctionNode } from "oxc-parser";
import { isFunction, walkOwnBody } from "./nitro-handlers.js";
import { createRule, report } from "./shared.js";
import { hasCustomScanIgnore, nitroScannedFile } from "./server-layout.js";
import {
  defaultExportOf,
  propertyName,
  scopeProgram,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";

const RULE_ID = "nitro/middleware/no-implicit-response";
const MIDDLEWARE_DIRS = new Set(["middleware"]);
const HANDLER_FACTORIES = new Set([
  "defineEventHandler",
  "eventHandler",
  "defineHandler",
  "defineMiddleware",
]);
const HANDLER_SOURCES = new Set(["h3", "nitro", "nitro/h3", "#imports"]);
export const noImplicitMiddlewareResponse = createRule({
  meta: {
    id: RULE_ID,
    title: "Don't return an assigned value from server middleware",
    category: "correctness",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nitro.build/docs/routing#middleware",
    requires: { script: true, nitro: true },
  },
  create(ctx) {
    if (!nitroScannedFile(ctx, ctx.file.path, MIDDLEWARE_DIRS) || hasCustomScanIgnore(ctx)) return;
    return {
      Program() {
        const scope = fileTextScope(ctx);
        if (!scope) return;
        const handler = middlewareHandler(scope);
        if (!handler) return;
        for (const node of implicitResponses(scope, handler)) reportImplicitResponse(ctx, node);
      },
    };
  },
});

function reportImplicitResponse(ctx: RuleContext, node: Node) {
  report(
    ctx,
    node,
    RULE_ID,
    "error",
    "correctness",
    "This middleware returns the result of an assignment. Nitro treats any value a middleware returns, other than undefined, as the response: it sends that value and skips the route handler, so every request this middleware sees ends here whenever the assigned value is defined.",
    node.type === "ReturnStatement"
      ? "Evaluate the returned expression, then use a bare `return` on the same branch, for example `if (!user) { event.context.locale = 'en'; return }`. This preserves the early exit without sending a response."
      : "Wrap the body in braces so the middleware returns nothing, for example `(event) => { event.context.user = user }`. Return a value from middleware only to end the request on purpose.",
  );
}

/** The function the middleware file's default export registers. */
function middlewareHandler(scope: ScriptScope): FunctionNode | ArrowFunctionExpression | undefined {
  const call = unwrapExpression(defaultExportOf(scopeProgram(scope)), TYPE_AND_PARENS);
  if (isFunction(call)) return call;
  if (call?.type !== "CallExpression" || call.callee.type !== "Identifier") return undefined;
  if (!HANDLER_FACTORIES.has(call.callee.name) || !isHandlerFactory(scope, call.callee))
    return undefined;
  const input = unwrapExpression(call.arguments.at(0), TYPE_AND_PARENS);
  if (isFunction(input)) return input;
  if (input?.type !== "ObjectExpression") return undefined;
  for (const property of [...input.properties].reverse()) {
    if (property.type !== "Property" || property.computed) return undefined;
    if (propertyName(property) !== "handler") continue;
    const handler = unwrapExpression(property.value, TYPE_AND_PARENS);
    return property.kind === "init" && isFunction(handler) ? handler : undefined;
  }
  return undefined;
}

function isHandlerFactory(scope: ScriptScope, callee: NodeOf<"Identifier">) {
  const variable = scope.references.get(callee)?.resolved;
  if (!variable) return true;
  const def = variable.defs.length === 1 ? variable.defs.at(0) : undefined;
  if (
    def?.type !== "ImportBinding" ||
    def.parent.type !== "ImportDeclaration" ||
    def.node.type !== "ImportSpecifier"
  )
    return false;
  const imported = def.node.imported;
  const name = imported.type === "Identifier" ? imported.name : imported.value;
  return name === callee.name && HANDLER_SOURCES.has(String(def.parent.source.value));
}

function implicitResponses(
  scope: ScriptScope,
  handler: FunctionNode | ArrowFunctionExpression,
): Node[] {
  const body = handler.body;
  if (handler.generator || !body) return [];
  if (body.type !== "BlockStatement") return returnsAssignedValue(scope, body) ? [body] : [];
  const found: Node[] = [];
  // A return inside a nested function or class does not end the middleware.
  walkOwnBody(scope, handler, (node) => {
    if (node.type === "ReturnStatement" && returnsAssignedValue(scope, node.argument))
      found.push(node);
  });
  return found;
}

function returnsAssignedValue(scope: ScriptScope, node: Node | null | undefined): boolean {
  node = unwrapExpression(node, TYPE_AND_PARENS);
  if (node?.type === "SequenceExpression")
    return returnsAssignedValue(scope, node.expressions.at(-1));
  if (node?.type === "AssignmentExpression")
    return node.operator !== "=" || !isUndefined(scope, node.right);
  return isObjectAssign(scope, node);
}

// Takes the call and resolves `Object` through scope analysis; no-request-data-in-module-state's
// copy takes the callee and resolves lexically.
function isObjectAssign(scope: ScriptScope, node: Node | null | undefined) {
  if (node?.type !== "CallExpression") return false;
  const callee = node.callee;
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Object" &&
    isGlobal(scope, callee.object) &&
    callee.property.name === "assign"
  );
}

function isUndefined(scope: ScriptScope, expression: Node) {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (node.type === "UnaryExpression" && node.operator === "void") return true;
  return node.type === "Identifier" && node.name === "undefined" && isGlobal(scope, node);
}

/**
 * Unbound, or bound only to a TypeScript lib global such as `Object` or `undefined`. Unlike
 * no-runtime-config-in-response's copy, a lib-global binding still counts.
 */
function isGlobal(scope: ScriptScope, identifier: Node) {
  return !scope.references.get(identifier)?.resolved?.defs.length;
}
