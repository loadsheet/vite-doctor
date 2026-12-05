import type { NodeOf } from "../../../core/ast.js";
import { createRule } from "../../../core/index.js";
import { isVuePropTypeAssertion, pastedReasonUses, safetyNoteOf } from "./safety-comment.js";
import { isConstAssertion, isTypeAssertion, report } from "./shared.js";

const ruleId = "typescript/strict/require-safety-comment-for-type-assertion";

export const requireSafetyCommentForTypeAssertion = createRule({
  meta: {
    id: "typescript/strict/require-safety-comment-for-type-assertion",
    title: "Explain necessary type assertions",
    description:
      "Require a nearby SAFETY comment for non-const TypeScript assertions, except Vue's `X as PropType<T>` prop declarations. A reason pasted verbatim into a third assertion of the same file does not count.",
    why: "A necessary assertion depends on an invariant TypeScript cannot express. Recording that invariant lets reviewers verify the claim and detect when later changes invalidate it. A reason pasted under many assertions names no invariant of any of them.",
    recommendedReplacement:
      "Remove the assertion, or add a specific SAFETY comment immediately before the containing statement, or before the line of the ternary, `&&`, `||`, or `else` branch that holds it. Write the reason for this site instead of repeating one from another assertion.",
    examples: [
      {
        title: "State the checked invariant",
        language: "ts",
        invalid: "const userId = value as UserId",
        valid:
          "// SAFETY: parseUserId validated the identifier before branding it.\nconst userId = value as UserId",
      },
    ],
    category: "strict",
    severity: "warn",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://github.com/dmmulroy/anti-slop#require-safety-comment-for-type-assertion",
    requires: { script: true },
    aiGeneratedCodeRisk: "high",
  },
  create(ctx) {
    const visit = (node: NodeOf<"TSAsExpression" | "TSTypeAssertion">) => {
      if (!isTypeAssertion(node) || isConstAssertion(node) || isVuePropTypeAssertion(ctx, node)) {
        return;
      }
      const note = safetyNoteOf(ctx, node);
      if (note && note.earlierUses < pastedReasonUses) return;
      report(
        ctx,
        node,
        ruleId,
        note
          ? `This SAFETY reason already sits under ${note.earlierUses} earlier notes in this file, so it does not state what makes this assertion safe.`
          : "This type assertion does not state the invariant that makes it safe.",
        "Remove the assertion or write a SAFETY comment immediately before the statement that names the check or invariant at this site.",
      );
    };
    return { TSAsExpression: visit, TSTypeAssertion: visit };
  },
});
