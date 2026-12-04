import type { Argument } from "oxc-parser";
import type { RuleContext } from "../../../../core/index.js";
import { fileTextScope } from "../../../../core/internal/script-scope.js";
import { createRule, isInsideExportedFunction, report } from "./shared.js";
import {
  isNode,
  scopeNode,
  unwrapExpression,
  TYPE_WRAPPERS,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

export const preferExplicitUseStateKeyInExportedComposables = createRule({
  meta: {
    id: "nuxt/state/prefer-explicit-usestate-key-in-exported-composables",
    title: "Use explicit useState keys in exported composables",
    category: "hydration",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-state#usage",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["useState"] },
  },
  create(ctx) {
    if (!/(^|\/)(composables|utils|shared)\//.test(ctx.file.relativePath)) return;
    let constantKeys: Set<number> | undefined;
    return {
      CallExpression(node) {
        if (!ctx.helpers.isCall(node, "useState")) return;
        const first = node.arguments.at(0);
        if (first && hasExplicitKey(first, node.arguments.at(1))) return;
        const keys = (constantKeys ??= stringKeys(ctx));
        if (first && keys.has(first.start)) return;
        if (!isInsideExportedFunction(ctx.file.text, node.start)) return;
        report(
          ctx,
          node,
          "nuxt/state/prefer-explicit-usestate-key-in-exported-composables",
          "warn",
          "hydration",
          "Exported composables should not rely on generated useState keys because callsite location can change.",
          "Pass an explicit stable key as the first useState() argument.",
        );
      },
    };
  },
});

// Nuxt's useState() takes a string first argument as its key, so a key followed by an
// initializer is explicit even when its value is only known at runtime.
function hasExplicitKey(first: Argument, second: Argument | undefined): boolean {
  if (first.type === "SpreadElement") return false;
  const value = unwrapExpression(first, TYPE_WRAPPERS);
  if (value.type === "ArrowFunctionExpression" || value.type === "FunctionExpression") return false;
  if (value.type === "TemplateLiteral") return true;
  if (value.type === "Literal") return typeof value.value === "string";
  return second !== undefined && second.type !== "SpreadElement";
}

/** Start offsets of call arguments that are proven strings: constants or template strings. */
function stringKeys(ctx: RuleContext): Set<number> {
  const result = new Set<number>();
  const scope = fileTextScope(ctx);
  if (!scope) return result;
  try {
    const { ast, references, visitorKeys } = scope;
    const resolve = (
      node: Node | null | undefined,
      seen = new Set<unknown>(),
    ): string | undefined => {
      if (!node) return;
      if (node.type === "Literal" && typeof node.value === "string") return node.value;
      if (node.type === "TemplateLiteral" && node.expressions.length === 0)
        return node.quasis.at(0)?.value.cooked ?? undefined;
      const expression = unwrapExpression(node, TYPE_WRAPPERS);
      if (expression !== node) return resolve(expression, seen);
      if (node.type === "BinaryExpression" && node.operator === "+") {
        const left = resolve(node.left, seen);
        const right = resolve(node.right, seen);
        if (left !== undefined && right !== undefined) return left + right;
      }
      if (node.type !== "Identifier") return;
      const variable = references.get(node)?.resolved;
      if (!variable || seen.has(variable)) return;
      for (const definition of variable.defs) {
        if (definition.type !== "Variable" || definition.parent.kind !== "const") continue;
        return resolveBinding(
          scopeNode(definition.node.id),
          scopeNode(definition.node.init),
          node.name,
          new Set([...seen, variable]),
        );
      }
    };
    const resolveBinding = (
      pattern: Node | null | undefined,
      initializer: Node | null | undefined,
      name: string,
      seen: Set<unknown>,
    ): string | undefined => {
      if (!pattern || !initializer) return;
      if (pattern.type === "Identifier")
        return pattern.name === name ? resolve(initializer, seen) : undefined;
      const value = unwrapExpression(initializer, TYPE_WRAPPERS);
      if (pattern.type === "ArrayPattern" && value.type === "ArrayExpression") {
        if (value.elements.some((element) => element?.type === "SpreadElement")) return;
        for (const [index, element] of pattern.elements.entries()) {
          const key = resolveBinding(element, value.elements.at(index), name, seen);
          if (key !== undefined) return key;
        }
      }
      if (pattern.type === "ObjectPattern" && value.type === "ObjectExpression") {
        const properties = new Map<string, Node>();
        for (const property of value.properties) {
          if (property.type !== "Property") return;
          const key = propertyName(property, resolve);
          if (
            key === undefined ||
            (key === "__proto__" && !property.computed && !property.shorthand) ||
            properties.has(key)
          )
            return;
          properties.set(key, property.value);
        }
        for (const property of pattern.properties) {
          if (property.type !== "Property") continue;
          const key = propertyName(property, resolve);
          if (key === undefined) continue;
          const result = resolveBinding(property.value, properties.get(key), name, seen);
          if (result !== undefined) return result;
        }
      }
    };
    const isString = (node: Node | null | undefined, seen = new Set<unknown>()): boolean => {
      if (!node) return false;
      const expression = unwrapExpression(node, TYPE_WRAPPERS);
      if (expression.type === "TemplateLiteral") return true;
      if (resolve(expression) !== undefined) return true;
      if (expression.type !== "Identifier") return false;
      const variable = references.get(expression)?.resolved;
      if (!variable || seen.has(variable)) return false;
      const definition = variable.defs[0];
      return (
        variable.defs.length === 1 &&
        definition.type === "Variable" &&
        definition.parent.kind === "const" &&
        definition.node.id.type === "Identifier" &&
        isString(scopeNode(definition.node.init), new Set([...seen, variable]))
      );
    };
    const visit = (node: Node) => {
      const argument = node.type === "CallExpression" ? node.arguments.at(0) : undefined;
      if (argument && isString(argument)) result.add(argument.start);
      for (const key of visitorKeys[node.type] ?? []) {
        const value: unknown = Reflect.get(node, key);
        if (Array.isArray(value)) {
          for (const child of value) if (isNode(child)) visit(child);
        } else if (isNode(value)) visit(value);
      }
    };
    visit(ast);
  } catch {
    return result;
  }
  return result;
}

function propertyName(
  node: NodeOf<"Property">,
  resolve: (node: Node) => string | undefined,
): string | undefined {
  if (node.kind !== "init" || node.method) return;
  if (node.computed) return resolve(node.key);
  if (node.key.type === "Identifier") return node.key.name;
  if (node.key.type === "Literal") return String(node.key.value);
}
