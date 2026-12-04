import type { RuleContext } from "../../../../core/index.js";
import type { Node, NodeOf } from "../../../../core/ast.js";
import { scriptMayName } from "../../../../core/internal/script-scope.js";
import { createRule, namePattern, report } from "./shared.js";
import {
  type IndexedScript,
  indexedScript,
  scopeAstNode,
  unwrapTs,
  valueParent,
  vueApiCall,
} from "./vue-api.js";

const RULE_ID = "vue/reactivity/no-constant-computed";
const COMPUTED = new Set(["computed"]);
const INJECT = new Set(["inject"]);

type Getter = NodeOf<"ArrowFunctionExpression" | "FunctionExpression">;

/** `computed(() => "Events")` never recomputes: it is a constant with extra steps. */
export const noConstantComputed = createRule({
  meta: {
    id: RULE_ID,
    title: "Review computed() getters with no reactive dependencies",
    category: "reactivity",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/guide/essentials/computed.html",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    if (!scriptMayName(ctx, namePattern([...COMPUTED]))) return;
    let constants: Map<number, string> | undefined;
    return {
      CallExpression(node) {
        const value = (constants ??= constantComputeds(ctx)).get(node.range?.[0] ?? node.start);
        if (value === undefined) return;
        report(
          ctx,
          node,
          RULE_ID,
          "warn",
          "reactivity",
          `This computed() always returns ${value}. It reads no reactive source, so it never recomputes.`,
          "Keep computed() when consumers require a readonly ComputedRef or .value access. Use a plain const only when no ref contract is required.",
        );
      },
    };
  },
});

function constantComputeds(ctx: RuleContext): Map<number, string> {
  const result = new Map<number, string>();
  const script = indexedScript(ctx);
  if (!script) return result;
  for (const call of script.nodes("CallExpression")) {
    if (!vueApiCall(script, call.callee, COMPUTED)) continue;
    const [parent, expression] = valueParent(script, call);
    if (
      (parent?.type === "AssignmentPattern" && parent.right === expression) ||
      (parent?.type === "ConditionalExpression" && parent.test !== expression) ||
      (parent?.type === "LogicalExpression" &&
        (parent.operator !== "&&" || parent.right === expression)) ||
      (parent?.type === "CallExpression" &&
        parent.arguments[1] === expression &&
        vueApiCall(script, parent.callee, INJECT)) ||
      isInjectFactoryResult(script, call, parent)
    )
      continue;
    const getter = unwrapTs(call.arguments.at(0));
    if (!isGetter(getter) || getter.params.length || getter.generator || getter.async) continue;
    const value = returned(getter);
    if (value && isConstant(value)) {
      const { range } = scopeAstNode(value);
      result.set(call.range[0], ctx.file.text.slice(range[0], range[1]));
    }
  }
  return result;
}

function isGetter(node: Node | null | undefined): node is Getter {
  return node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";
}

function isInjectFactoryResult(
  script: IndexedScript,
  call: Node,
  parent: Node | undefined,
): boolean {
  const factory =
    parent?.type === "ReturnStatement" ? script.parent(script.parent(parent)) : parent;
  if (!isGetter(factory) || factory.async || factory.generator || returned(factory) !== call)
    return false;
  const [inject, expression] = valueParent(script, factory);
  if (inject?.type !== "CallExpression" || inject.arguments[1] !== expression) return false;
  const asFactory = unwrapTs(inject.arguments.at(2));
  return (
    asFactory?.type === "Literal" &&
    asFactory.value === true &&
    vueApiCall(script, inject.callee, INJECT) !== undefined
  );
}

/** The one expression a getter returns: an arrow's body, or a body with a single return. */
function returned(getter: Getter): Node | null | undefined {
  if (getter.body?.type !== "BlockStatement") return unwrapTs(getter.body);
  const { body } = getter.body;
  const only = body.at(0);
  return body.length === 1 && only?.type === "ReturnStatement"
    ? unwrapTs(only.argument)
    : undefined;
}

function isConstant(node: Node): boolean {
  if (node.type === "Literal") return true;
  if (node.type === "TemplateLiteral") return node.expressions.length === 0;
  if (node.type === "UnaryExpression")
    return node.operator === "-" && node.argument.type === "Literal";
  return false;
}
