import { createRule, walkScriptLocal } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import {
  isFunctionNode,
  parentOf,
  propertyIdentifier,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { isRecord } from "../../../../core/internal/utils.js";

export const preferComposableRefReturn = createRule({
  meta: {
    id: "vue/reactivity/prefer-composable-ref-return",
    title: "Prefer refs from reusable composables",
    category: "reactivity",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/guide/reusability/composables.html#return-values",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    const { options } = ctx;
    if (isRecord(options) && options.allowReactiveObjectReturn) return;

    return {
      ReturnStatement(node) {
        const fn = nearestFunction(node);
        if (!fn || !isExportedUseComposable(fn)) return;
        const { argument } = node;
        if (argument?.type !== "ObjectExpression") return;

        const reactiveBindings = reactiveStateBindings(fn);
        if (!reactiveBindings.size || !returnsReactiveMember(argument, reactiveBindings)) return;

        ctx.report(
          diagnostics.VUE0008({
            why: "Reusable composables should return refs or computed refs instead of reactive-derived snapshots.",
            fix: "Return individual ref/computed values or toRefs(state) so callers can destructure safely.",
          }),
          {
            ruleId: "vue/reactivity/prefer-composable-ref-return",
            severity: ctx.severity,
            category: "reactivity",
            file: ctx.file.path,
            range: ctx.range(argument),
          },
        );
      },
    };
  },
});

function nearestFunction(node: Node): FunctionNode | undefined {
  for (let current = parentOf(node); current; current = parentOf(current))
    if (isFunctionNode(current)) return current;
  return undefined;
}

function isExportedUseComposable(fn: FunctionNode): boolean {
  const name = functionName(fn);
  if (!name || !/^use[A-Z0-9]/.test(name)) return false;
  let current = parentOf(fn);
  while (current) {
    if (current.type === "ExportNamedDeclaration" || current.type === "ExportDefaultDeclaration")
      return true;
    if (current.type === "Program") return false;
    current = parentOf(current);
  }
  return false;
}

function functionName(fn: FunctionNode): string | undefined {
  if (fn.id) return fn.id.name;
  const parent = parentOf(fn);
  if (parent?.type === "VariableDeclarator" && parent.id.type === "Identifier")
    return parent.id.name;
  return undefined;
}

function reactiveStateBindings(fn: FunctionNode): Set<string> {
  const bindings = new Set<string>();
  if (!fn.body) return bindings;
  walkScriptLocal(fn.body, (node) => {
    if (nearestFunction(node) !== fn) return;
    if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier") return;
    if (node.init?.type === "CallExpression" && calledName(node.init) === "reactive")
      bindings.add(node.id.name);
  });
  return bindings;
}

function returnsReactiveMember(
  object: NodeOf<"ObjectExpression">,
  reactiveBindings: Set<string>,
): boolean {
  return object.properties.some((property) => {
    const value = property.type === "Property" ? property.value : property.argument;
    return (
      value.type === "MemberExpression" &&
      value.object.type === "Identifier" &&
      reactiveBindings.has(value.object.name)
    );
  });
}

/**
 * `f` for `f()`, `b` for `a.b()`, `a[b]()` and `a.#b()`. Kept apart from core `calleeName`, which
 * names `a["b"]()` and not `a[b]()`.
 */
function calledName(call: NodeOf<"CallExpression">): string | undefined {
  const { callee } = call;
  if (callee.type === "Identifier") return callee.name;
  return callee.type === "MemberExpression" ? propertyIdentifier(callee) : undefined;
}
