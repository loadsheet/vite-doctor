import type { SFCDescriptor } from "@vue/compiler-sfc";
import { templateExpressionReferences } from "../../../../core/rule-authoring.js";
import type { RuleContext } from "../../../../core/index.js";
import { isRecord } from "../../../../core/internal/utils.js";
import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import { visitTemplateExpressions } from "./template-reads.js";
import { isNode, isNodeOf, parentOf, type Node, type NodeOf } from "../../../../core/ast.js";

export const preferPropsDestructureDefaults = createRule({
  meta: {
    id: "vue/style/prefer-props-destructure-defaults",
    title: "Prefer props destructure defaults",
    category: "style",
    severity: "info",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/api/sfc-script-setup.html#reactive-props-destructure",
    requires: { sfc: true, script: true, vue: true },
    prefilter: { calls: ["withDefaults"] },
    frameworkVersions: { vue: ">=3.5" },
  },
  create(ctx) {
    const { options } = ctx;
    // Boundary: SfcHandle types the compiler-sfc descriptor as unknown.
    const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
    if ((isRecord(options) && options.allowWithDefaults) || !descriptor?.scriptSetup) return;

    return {
      CallExpression(node) {
        if (!ctx.helpers.isCall(node, "withDefaults")) return;
        if (!ctx.helpers.isCall(node.arguments.at(0), "defineProps")) return;
        if (forwardsPropsObject(ctx, node)) return;
        ctx.report(
          diagnostics.VUE0015({
            why: "Vue 3.5 supports reactive props destructure with native default values.",
            fix: "Use const { prop = defaultValue } = defineProps<Props>().",
          }),
          {
            ruleId: "vue/style/prefer-props-destructure-defaults",
            severity: ctx.severity,
            category: "style",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

function forwardsPropsObject(ctx: RuleContext, call: NodeOf<"CallExpression">): boolean {
  const declarator = parentOf(call);
  const id =
    declarator?.type === "VariableDeclarator" && declarator.id.type === "Identifier"
      ? declarator.id
      : undefined;
  const binding = id?.name;
  if (id && usesWhole(ctx.file.scriptAst, new Set([id.name]), id)) return true;

  const templateNames = new Set(binding ? [binding, "$props"] : ["$props"]);
  let forwarded = false;
  visitTemplateExpressions(ctx, (expression, locals) => {
    if (forwarded) return;
    forwarded = templateExpressionReferences(expression).some(({ id }) => {
      if (!templateNames.has(id.name) || locals.has(id.name)) return false;
      return !isPartialUse(id, parentOf(id));
    });
  });
  return forwarded;
}

/**
 * Walks every own property, not visitor keys, so it reaches nodes the visitor keys skip. A
 * non-node holder object counts as no parent.
 */
function usesWhole(root: unknown, names: Set<string>, declaration?: Node): boolean {
  let found = false;
  const visit = (value: unknown, parent: Node | undefined) => {
    if (found || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const child of value) visit(child, parent);
      return;
    }
    if (isNodeOf(value, "Identifier") && names.has(value.name) && value !== declaration) {
      if (!isPartialUse(value, parent)) found = true;
      return;
    }
    const node = isNode(value) ? value : undefined;
    for (const [childKey, child] of Object.entries(value)) {
      if (childKey === "__doctorParent" || !child || typeof child !== "object") continue;
      visit(child, node);
    }
  };
  visit(root, undefined);
  return found;
}

function isPartialUse(node: Node, parent: Node | undefined): boolean {
  if (!parent) return false;
  if (parent.type === "MemberExpression") return parent.object === node || !parent.computed;
  if (parent.type === "Property")
    return parent.key === node && !parent.shorthand && !parent.computed;
  if (parent.type === "CallExpression")
    return (
      parent.callee.type === "Identifier" &&
      parent.callee.name === "toRef" &&
      parent.arguments.length >= 2 &&
      parent.arguments[0] === node
    );
  return parent.type === "TSTypeQuery" || parent.type === "TSQualifiedName";
}
