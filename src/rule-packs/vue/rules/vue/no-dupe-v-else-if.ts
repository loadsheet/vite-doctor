import type {
  RuleContext,
  TemplateDirectiveNode,
  TemplateElementNode,
  TemplateExpressionNode,
} from "../../../../core/index.js";
import { findTemplateDirective, TemplateNodeType } from "../../../../core/rule-authoring.js";
import { templateExpressionText } from "../../../../core/internal/template.js";
import type { Node } from "../../../../core/ast.js";
import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import {
  HEURISTIC,
  isEqual,
  isLogical,
  listNames,
  moreStable,
  readNames,
  split,
  stableTest,
} from "./no-dupe-v-else-if/conditions.js";
import { setupReads, type Reads } from "./no-dupe-v-else-if/setup-reads.js";

const RULE_ID = "vue/template/no-dupe-v-else-if";

interface Branch {
  directive: TemplateDirectiveNode;
  expression: TemplateExpressionNode;
  test: Node;
}

interface OrOperand {
  andOperands: Node[];
}

interface Condition {
  node: Node;
  remaining: OrOperand[];
  coveredBy: Set<Branch>;
}

export const noDupeVElseIf = createRule({
  meta: {
    id: RULE_ID,
    title: "Do not repeat a condition in a v-if / v-else-if chain",
    description:
      "Reports a v-else-if branch whose condition repeats, or is fully covered by, earlier conditions in the same v-if / v-else-if chain. Conditions over primitive literals and primitive-literal script setup constants are reported as proven. Conditions that also read script setup refs and shallowRefs initialized with a literal, getter-only computed values, models without get or set options, or props are reported as heuristic-high.",
    why: "Vue renders the first branch of a chain whose condition is truthy. A later branch whose condition can only be truthy when an earlier one already is never renders, which usually hides a copy-paste mistake in the condition.",
    recommendedReplacement:
      "Change the later condition to the one the branch was meant to test, or remove the branch.",
    examples: [
      {
        title: "Test a different value in each branch",
        language: "vue",
        invalid:
          "<script setup>\nimport { ref } from 'vue'\n\nconst status = ref('idle')\n</script>\n\n<template>\n  <p v-if=\"status === 'loading'\">Loading…</p>\n  <p v-else-if=\"status === 'loading'\">Failed</p>\n</template>",
        valid:
          "<script setup>\nimport { ref } from 'vue'\n\nconst status = ref('idle')\n</script>\n\n<template>\n  <p v-if=\"status === 'loading'\">Loading…</p>\n  <p v-else-if=\"status === 'error'\">Failed</p>\n</template>",
      },
    ],
    category: "template",
    severity: "warn",
    confidence: "proven",
    fixable: false,
    docsUrl: "https://vuejs.org/guide/essentials/conditional.html#v-else-if",
    requires: { template: true, vue: true },
  },
  create(ctx) {
    const scoped = new WeakSet<TemplateElementNode>();
    let reads: Reads | undefined;
    return {
      template: {
        element(node, parent) {
          if (
            hasTemplateScope(node) ||
            (parent.type === TemplateNodeType.ELEMENT && scoped.has(parent))
          ) {
            scoped.add(node);
            return;
          }
          const elseIf = findTemplateDirective(node, "else-if");
          if (!elseIf) return;
          reads ??= setupReads(ctx);
          const tested = stableTest(ctx, elseIf, reads);
          if (!tested) return;
          const test = tested.node;
          let stability = tested.stability;
          const walked = [test];

          const conditions: Condition[] = (
            isLogical(test, "&&") ? [...split(test, "&&"), test] : [test]
          ).map((condition) => ({
            node: condition,
            remaining: split(condition, "||").map((operand) => ({
              andOperands: split(operand, "&&"),
            })),
            coveredBy: new Set(),
          }));

          const siblings = parent.children;
          for (let index = siblings.indexOf(node) - 1; index >= 0; index--) {
            const sibling = siblings.at(index);
            if (!sibling || sibling.type === TemplateNodeType.COMMENT) continue;
            if (sibling.type === TemplateNodeType.TEXT && !sibling.content.trim()) continue;
            if (sibling.type !== TemplateNodeType.ELEMENT || hasTemplateScope(sibling)) return;
            const vIf = findTemplateDirective(sibling, "if");
            const directive = vIf ?? findTemplateDirective(sibling, "else-if");
            if (!directive) return;

            const earlierTest = stableTest(ctx, directive, reads);
            if (!earlierTest) return;
            const earlier = earlierTest.node;
            stability = moreStable(stability, earlierTest.stability);
            walked.push(earlier);
            const branch: Branch = {
              directive,
              expression: earlierTest.expression,
              test: earlier,
            };
            const earlierOperands = split(earlier, "||").map((operand) => split(operand, "&&"));
            for (const condition of conditions) {
              condition.remaining = condition.remaining.filter((operand) => {
                const covered = earlierOperands.some((earlierAnd) =>
                  earlierAnd.every((part) =>
                    operand.andOperands.some((candidate) => isEqual(part, candidate, true)),
                  ),
                );
                if (covered) condition.coveredBy.add(branch);
                return !covered;
              });
              if (condition.remaining.length === 0) {
                report(
                  ctx,
                  node,
                  tested,
                  condition,
                  stability === HEURISTIC ? { reads, tests: walked } : null,
                );
                return;
              }
            }
            if (vIf) return;
          }
        },
      },
    };
  },
});

function report(
  ctx: RuleContext,
  element: TemplateElementNode,
  elseIf: { node: Node; expression: TemplateExpressionNode },
  condition: Condition,
  heuristicReads: { reads: Reads; tests: Node[] } | null,
) {
  const { node: test, expression } = elseIf;
  const source = expression.content.trim();
  const branches = [...condition.coveredBy].sort(
    (a, b) => a.directive.loc.start.offset - b.directive.loc.start.offset,
  );
  const described = branches.map(describeBranch);
  const earlier =
    described.length === 1
      ? `the earlier ${described[0]}`
      : `one of the earlier ${described.slice(0, -1).join(", ")} or ${described.at(-1)}`;
  const only = branches.at(0);
  const repeats = branches.length === 1 && only !== undefined && isEqual(only.test, test, true);
  const operand = templateExpressionText(expression, condition.node.start, condition.node.end);
  const reason = repeats
    ? `It repeats the condition of the earlier ${described[0]} in the same chain, so Vue only reaches this branch after that condition was falsy.`
    : condition.node === test
      ? `Whenever it is truthy, ${earlier} in the same chain is truthy too, so Vue renders that branch instead.`
      : `It requires "${operand}", which is only truthy when ${earlier} in the same chain is truthy too, so Vue renders that branch instead.`;
  const names = heuristicReads ? readNames(heuristicReads.tests, heuristicReads.reads) : [];
  const neverRenders = heuristicReads
    ? `never renders as long as ${listNames(names)} ${names.length === 1 ? "returns" : "return"} the same value each time one render reads ${names.length === 1 ? "it" : "them"}, which holds for plain refs, computed values and props.`
    : "never renders.";

  ctx.report(
    diagnostics.VUE0043({
      why: `<${element.tag} v-else-if="${source}"> ${neverRenders} ${reason}`,
      fix: `Change v-else-if="${source}" to the condition this <${element.tag}> was meant to test, or remove the branch if it is no longer needed.`,
    }),
    {
      ruleId: RULE_ID,
      severity: "warn",
      category: "template",
      file: ctx.file.path,
      range: ctx.range(expression.loc.start.offset, expression.loc.end.offset),
      ...(heuristicReads ? { confidence: "heuristic-high" as const } : {}),
    },
  );
}

function describeBranch(branch: Branch): string {
  const name = branch.directive.name === "if" ? "v-if" : "v-else-if";
  return `${name}="${branch.expression.content.trim()}" on line ${branch.directive.loc.start.line}`;
}

function hasTemplateScope(node: TemplateElementNode): boolean {
  return Boolean(findTemplateDirective(node, "for") || findTemplateDirective(node, "slot"));
}
