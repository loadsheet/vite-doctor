import type { AnyNode } from "../../../../core/rule-authoring.js";
import { templateExpressionReferences } from "../../../../core/rule-authoring.js";
import type { RuleContext } from "../../../../core/index.js";
import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import { visitTemplateExpressions } from "./template-reads.js";
import { parentOf } from "../../../../core/ast.js";

interface Options {
  allowWithDefaults?: boolean;
}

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
    const options = (ctx.options ?? {}) as Options;
    if (options.allowWithDefaults || !(ctx.file.sfc?.descriptor as AnyNode)?.scriptSetup) return;

    return {
      CallExpression(node: AnyNode) {
        if (!ctx.helpers.isCall(node, "withDefaults")) return;
        if (!ctx.helpers.isCall(node.arguments?.[0], "defineProps")) return;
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

function forwardsPropsObject(ctx: RuleContext, call: AnyNode): boolean {
  const declarator = parentOf(call);
  const binding =
    declarator?.type === "VariableDeclarator" && declarator.id?.type === "Identifier"
      ? (declarator.id.name as string)
      : undefined;
  if (binding && usesWhole(ctx.file.scriptAst, new Set([binding]), declarator.id)) return true;

  const templateNames = new Set(binding ? [binding, "$props"] : ["$props"]);
  let forwarded = false;
  visitTemplateExpressions(ctx, (expression, locals) => {
    if (forwarded) return;
    forwarded = templateExpressionReferences(expression).some(({ id }) => {
      if (!templateNames.has(id.name) || locals.has(id.name)) return false;
      return !isPartialUse(id, parentOf(id as AnyNode));
    });
  });
  return forwarded;
}

function usesWhole(root: unknown, names: Set<string>, declaration?: AnyNode): boolean {
  let found = false;
  const visit = (node: AnyNode, parent: AnyNode) => {
    if (found || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parent);
      return;
    }
    if (node.type === "Identifier" && names.has(node.name) && node !== declaration) {
      if (!isPartialUse(node, parent)) found = true;
      return;
    }
    for (const [childKey, child] of Object.entries(node)) {
      if (childKey === "__doctorParent" || !child || typeof child !== "object") continue;
      visit(child, node);
    }
  };
  visit(root, undefined);
  return found;
}

function isPartialUse(node: AnyNode, parent: AnyNode): boolean {
  if (!parent) return false;
  if (parent.type === "MemberExpression") return parent.object === node || !parent.computed;
  if (parent.type === "Property")
    return parent.key === node && !parent.shorthand && !parent.computed;
  if (parent.type === "CallExpression")
    return (
      parent.callee?.type === "Identifier" &&
      parent.callee.name === "toRef" &&
      parent.arguments.length >= 2 &&
      parent.arguments[0] === node
    );
  return parent.type === "TSTypeQuery" || parent.type === "TSQualifiedName";
}
