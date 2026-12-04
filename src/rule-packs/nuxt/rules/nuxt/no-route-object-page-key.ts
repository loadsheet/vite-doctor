import { parseScriptScope, type ScriptScope } from "../../../../core/internal/script-scope.js";
import { findTemplateDirective } from "../../../../core/rule-authoring.js";
import { createRule, report } from "./shared.js";
import {
  acquireScope,
  isFunctionNode,
  isNode,
  scopeNode,
  type FunctionNode,
  type Node,
} from "../../../../core/ast.js";

export const noRouteObjectPageKey = createRule({
  meta: {
    id: "nuxt/routing/no-route-object-page-key",
    title: "Do not use route objects as NuxtPage page keys",
    category: "routing",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    requires: { template: true, nuxt: true },
  },
  create(ctx) {
    return {
      template: {
        element(node) {
          if (node.tag !== "NuxtPage") return;
          const pageKey = findTemplateDirective(node, "bind", "page-key")?.exp?.content.trim();
          if (!pageKey || !usesRouteObject(pageKey)) return;
          report(
            ctx,
            node,
            "nuxt/routing/no-route-object-page-key",
            "warn",
            "routing",
            "Using the route object as a NuxtPage page key can diverge from Nuxt's Suspense-backed page lifecycle.",
            "Use a stable string key derived from route params or explicit page metadata.",
          );
        },
      },
    };
  },
});

function usesRouteObject(source: string): boolean {
  try {
    const { scope, expression: callback } = parseExpressionScope(source);
    if (
      scope.scopeManager.globalScope?.through.some((reference) =>
        ["route", "$route"].includes(reference.identifier.name),
      )
    )
      return true;
    if (callback?.type !== "ArrowFunctionExpression" && callback?.type !== "FunctionExpression")
      return false;
    const references = parameterReferences(scope, callback);
    if (!references) return false;
    const returnsParameter = (node: Node | null | undefined): boolean => {
      if (!node) return false;
      if (node.type === "Identifier") return references.has(node);
      if (node.type === "ConditionalExpression")
        return returnsParameter(node.consequent) || returnsParameter(node.alternate);
      if (node.type === "LogicalExpression")
        return (
          (node.operator !== "&&" && returnsParameter(node.left)) || returnsParameter(node.right)
        );
      if (node.type === "SequenceExpression") return returnsParameter(node.expressions.at(-1));
      if (
        node.type === "TSAsExpression" ||
        node.type === "TSSatisfiesExpression" ||
        node.type === "TSNonNullExpression"
      )
        return returnsParameter(node.expression);
      return false;
    };
    return callback.body?.type === "BlockStatement"
      ? returnedValues(scope, callback.body).some(returnsParameter)
      : returnsParameter(callback.body);
  } catch {
    return false;
  }
}

/** `source` parsed as one expression, with its scopes. Throws on a syntax error. */
export function parseExpressionScope(source: string) {
  const scope = parseScriptScope(`(${source})`, { sourceType: "module" });
  const statement = scope.ast.body.at(0);
  return {
    scope,
    expression: statement?.type === "ExpressionStatement" ? statement.expression : undefined,
  };
}

/** The references to `fn`'s first parameter, or null when it is not a plain identifier. */
export function parameterReferences(scope: ScriptScope, fn: FunctionNode): Set<Node> | null {
  const parameter = fn.params.at(0);
  if (parameter?.type !== "Identifier") return null;
  const variable = acquireScope(scope, fn, true)?.variables.find((entry) =>
    entry.identifiers.some((identifier) => scopeNode(identifier) === parameter),
  );
  return new Set(variable?.references.map((reference) => scopeNode(reference.identifier)));
}

/** The argument of every `return` in `body`, outside nested functions. */
export function returnedValues(scope: ScriptScope, body: Node): (Node | null)[] {
  const values: (Node | null)[] = [];
  const visit = (node: unknown) => {
    if (!isNode(node) || isFunctionNode(node)) return;
    if (node.type === "ReturnStatement") {
      values.push(node.argument);
      return;
    }
    for (const key of scope.visitorKeys[node.type] ?? []) {
      const child: unknown = Reflect.get(node, key);
      if (Array.isArray(child)) for (const item of child) visit(item);
      else visit(child);
    }
  };
  visit(body);
  return values;
}
