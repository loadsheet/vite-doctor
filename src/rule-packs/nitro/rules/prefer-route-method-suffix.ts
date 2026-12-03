import type { CallExpression, IfStatement, Statement, VariableDeclarator } from "oxc-parser";
import type { RuleContext } from "../../../core/index.js";
import {
  methodChecks,
  singleMethodCheck,
  type MethodCheck,
} from "../../h3/rules/request-helpers.js";
import { isHandlerFunction } from "../../h3/rules/shared.js";
import { formatList } from "./format-list.js";
import { isFunction } from "./nitro-handlers.js";
import {
  createRule,
  isNitroRouteFile,
  nearestFunctionOrProgram,
  report,
  walkScriptLocal,
} from "./shared.js";
import {
  isInIfStatementTest,
  routeMethodSuffix,
  routePathWithMethodSuffix,
} from "./request-helpers.js";
import {
  parentOf,
  patternNames,
  TYPE_AND_PARENS,
  TYPE_PARENS_CHAIN_AWAIT,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";

const RULE_ID = "nitro/request/prefer-route-method-suffix";
// Wrappers a method condition and a returned value pass through unchanged.
const CONDITION_WRAPPERS: ReadonlySet<string> = TYPE_AND_PARENS;
const RETURN_WRAPPERS: ReadonlySet<string> = TYPE_PARENS_CHAIN_AWAIT;

export const preferRouteMethodSuffix = createRule({
  meta: {
    id: "nitro/request/prefer-route-method-suffix",
    title: "Use Nitro route method suffixes",
    description:
      "File-routed Nitro handlers should use HTTP method filename suffixes instead of manual request method gates.",
    why: "Nitro's file router can bind handlers to HTTP methods before user code runs, which keeps unsupported methods out of the handler and makes the route contract visible in the filesystem.",
    recommendedReplacement:
      "Use method-suffixed route files. Preserve other method branches and fallback responses when splitting a handler.",
    examples: [
      {
        title: "Move method gates into the route filename",
        language: "ts",
        invalid:
          "export default defineEventHandler((event) => {\n  if (getMethod(event) !== 'POST') throw createError({ statusCode: 405 })\n  return createUser(event)\n})",
        valid:
          "// server/api/user.post.ts\nexport default defineEventHandler((event) => {\n  return createUser(event)\n})",
      },
    ],
    category: "request",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nitro.build/docs/routing#specific-request-method",
    requires: { script: true, nitro: true },
  },
  create(ctx) {
    if (!isNitroRouteFile(ctx)) return;

    return {
      IfStatement(node) {
        if (!branchExits(node.consequent) && !branchExits(node.alternate)) return;
        const checks = methodChecks(node.test, ctx.file.text, node);
        if (!checks.length) return;
        reportMethodCheck(node.test, checks, wholeHandlerAllowed(ctx, node, checks));
      },
      BinaryExpression(node) {
        if (isInIfStatementTest(node) || !selectsResponse(node)) return;
        const check = singleMethodCheck(node, ctx.file.text, node);
        if (!check) return;
        reportMethodCheck(node, [check], false);
      },
    };

    function reportMethodCheck(node: Node, checks: MethodCheck[], wholeHandler: boolean) {
      const methods = methodsFromChecks(checks);
      const suffix = routeMethodSuffix(ctx.file.relativePath);
      const suggestion =
        suffix && isRedundantSuffix(suffix, methods)
          ? `Remove the manual method guard; .${suffix.toLowerCase()}.ts already constrains this route.`
          : methodSuffixSuggestion(ctx.file.relativePath, methods, wholeHandler);
      report(
        ctx,
        node,
        RULE_ID,
        "warn",
        "request",
        `This file-routed Nitro handler checks ${formatMethods(methods)} manually.`,
        suggestion,
      );
    }
  },
});

function formatMethods(methods: string[]) {
  return methods.length === 1 ? methods[0] : methods.join("/");
}

function isRedundantSuffix(suffix: string | null, methods: string[]) {
  return methods.length === 1 && methods[0] === suffix;
}

function methodSuffixSuggestion(relativePath: string, methods: string[], wholeHandler: boolean) {
  const paths = methods.map((method) =>
    routePathWithMethodSuffix(relativePath, method.toLowerCase()),
  );
  if (wholeHandler && paths.length === 1)
    return `Move this handler to ${paths[0]} and remove the manual method guard.`;
  if (wholeHandler)
    return `Split this handler into ${formatList(paths)} and remove the manual method guard.`;
  if (paths.length === 1)
    return `Move the ${methods[0]}-specific branch to ${paths[0]} and keep the remaining method behavior in this handler.`;
  return `Move the method-specific branches to ${formatList(paths)} and keep the remaining method behavior in this handler.`;
}

function methodsFromChecks(checks: MethodCheck[]) {
  return [...new Set(checks.map((check) => check.method))];
}

function wholeHandlerAllowed(ctx: RuleContext, node: IfStatement, checks: MethodCheck[]) {
  if (!checks.every((check) => check.isNegative) || !branchExits(node.consequent)) return false;
  const handler: Node | null = nearestFunctionOrProgram(node);
  const block = parentOf(node);
  if (
    block?.type !== "BlockStatement" ||
    !isFunction(handler) ||
    handler.body !== block ||
    !isHandlerFunction(ctx, handler)
  )
    return false;
  const event = handler.params.at(0);
  for (const statement of block.body) {
    if (statement === node) return true;
    if (!isSafeGuardPrefix(statement, event)) return false;
  }
  return false;
}

function isSafeGuardPrefix(statement: Statement, event: Node | undefined) {
  if (statement.type === "EmptyStatement" || statement.type === "FunctionDeclaration") return true;
  if (statement.type !== "VariableDeclaration" || statement.kind !== "const") return false;
  return statement.declarations.every((declaration) => {
    const init = declaration.init;
    return (
      declaration.id.type === "Identifier" &&
      event?.type === "Identifier" &&
      init?.type === "MemberExpression" &&
      !init.computed &&
      init.object.type === "Identifier" &&
      init.object.name === event.name &&
      init.property.name === "method"
    );
  });
}

function selectsResponse(node: Node, seen = new Set<Node>()): boolean {
  let condition = node;
  let parent = parentOf(condition);
  while (parent && isConditionWrapper(parent)) {
    condition = parent;
    parent = parentOf(condition);
  }
  if (parent?.type === "ConditionalExpression" && parent.test === condition)
    return isReturnedValue(parent, seen);
  if (parent?.type === "IfStatement" && parent.test === condition)
    return branchExits(parent.consequent) || branchExits(parent.alternate);
  if (parent?.type === "VariableDeclarator" && parent.init === condition)
    return someReference(parent, seen, (reference) => selectsResponse(reference, seen));
  return false;
}

function isConditionWrapper(node: Node) {
  return (
    node.type === "LogicalExpression" ||
    (node.type === "UnaryExpression" && node.operator === "!") ||
    CONDITION_WRAPPERS.has(node.type)
  );
}

function isReturnedValue(node: Node, seen: Set<Node>): boolean {
  const parent = parentOf(node);
  if (!parent) return false;
  if (RETURN_WRAPPERS.has(parent.type)) return isReturnedValue(parent, seen);
  if (parent.type === "ConditionalExpression" && parent.test !== node)
    return isReturnedValue(parent, seen);
  if (parent.type === "CallExpression" && parent.callee === node)
    return isReturnedValue(parent, seen);
  const call = invokingCall(parent, node);
  if (call) return isReturnedValue(call, seen);
  if (parent.type === "ReturnStatement") return true;
  if (parent.type === "VariableDeclarator" && parent.init === node)
    return someReference(parent, seen, (reference) => isReturnedValue(reference, seen));
  return parent.type === "ArrowFunctionExpression" && parent.body === node;
}

/** The call of `object.member(...)` when `member` is that member of `object`. */
function invokingCall(member: Node, object: Node): CallExpression | undefined {
  if (member.type !== "MemberExpression" || member.object !== object) return undefined;
  const call = parentOf(member);
  return call?.type === "CallExpression" && call.callee === member ? call : undefined;
}

function someReference(
  declarator: VariableDeclarator,
  seen: Set<Node>,
  predicate: (reference: Node) => boolean,
): boolean {
  const declaration = parentOf(declarator);
  if (
    declarator.id.type !== "Identifier" ||
    declaration?.type !== "VariableDeclaration" ||
    declaration.kind !== "const"
  )
    return false;
  if (seen.has(declarator)) return false;
  seen.add(declarator);
  const name = declarator.id.name;
  const scope: Node | null = nearestFunctionOrProgram(declarator);
  let found = false;
  walkScriptLocal(scope, (node: Node) => {
    if (
      !found &&
      node.type === "Identifier" &&
      node.name === name &&
      (node.start < declarator.start || node.start >= declarator.end) &&
      isValueReference(node) &&
      nearestFunctionOrProgram(node) === scope &&
      resolvesTo(node, declaration) &&
      predicate(node)
    )
      found = true;
  });
  return found;
}

// Unlike no-module-scope-response-cache's copy, every non-shorthand key, computed or not, is no
// reference.
function isValueReference(node: Node) {
  const parent = parentOf(node);
  if (parent?.type === "MemberExpression" && parent.property === node && !parent.computed)
    return false;
  return !(parent?.type === "Property" && parent.key === node && !parent.shorthand);
}

function resolvesTo(reference: NodeOf<"Identifier">, declaration: Node) {
  const home = parentOf(declaration);
  for (let scope = parentOf(reference); scope; scope = parentOf(scope)) {
    if (scope === home) return true;
    if (scopeDeclares(scope, reference.name)) return false;
  }
  return false;
}

function scopeDeclares(scope: Node, name: string): boolean {
  switch (scope.type) {
    case "BlockStatement":
    case "StaticBlock":
      return scope.body.some((statement) => statementDeclares(statement, name));
    case "SwitchStatement":
      return scope.cases.some((item) =>
        item.consequent.some((statement) => statementDeclares(statement, name)),
      );
    case "ForStatement":
      return statementDeclares(scope.init, name);
    case "ForInStatement":
    case "ForOfStatement":
      return statementDeclares(scope.left, name);
    case "CatchClause":
      return patternNames(scope.param).includes(name);
    default:
      return false;
  }
}

function statementDeclares(statement: Node | null, name: string): boolean {
  if (statement?.type === "VariableDeclaration")
    return statement.declarations.some((item) => patternNames(item.id).includes(name));
  return (
    (statement?.type === "FunctionDeclaration" || statement?.type === "ClassDeclaration") &&
    statement.id?.name === name
  );
}

function branchExits(node: Node | null | undefined): boolean {
  if (!node) return false;
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "IfStatement")
    return branchExits(node.consequent) && branchExits(node.alternate);
  if (node.type === "TryStatement") {
    if (node.finalizer && branchExits(node.finalizer)) return true;
    return branchExits(node.block) && (!node.handler || branchExits(node.handler.body));
  }
  if (node.type !== "BlockStatement") return false;
  return branchExits(node.body.at(-1));
}
