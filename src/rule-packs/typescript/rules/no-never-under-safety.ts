import { isFunctionNode, isNodeOf, parentOf } from "../../../core/ast.js";
import type { Node, NodeOf } from "../../../core/ast.js";
import { createRule } from "../../../core/index.js";
import { createLocalEvidence, expression, type LocalEvidence } from "./local-evidence.js";
import { hasSafetyComment } from "./safety-comment.js";
import { parameterType, report } from "./shared.js";

const ruleId = "typescript/evidence/no-never-under-safety";

const evidenceByProgram = new WeakMap<object, LocalEvidence>();

function claimedType(node: NodeOf<"TSAsExpression" | "TSTypeAssertion">): "never" | "any" | null {
  const { type } = node.typeAnnotation;
  if (type === "TSNeverKeyword") return "never";
  return type === "TSAnyKeyword" ? "any" : null;
}

function parameterTypedNever(
  evidence: LocalEvidence,
  node: NodeOf<"TSAsExpression" | "TSTypeAssertion">,
): boolean {
  let argument: Node = node;
  let call = parentOf(argument);
  while (call?.type === "ParenthesizedExpression") {
    argument = call;
    call = parentOf(call);
  }
  if (call?.type !== "CallExpression" && call?.type !== "NewExpression") return false;
  const index = call.arguments.findIndex((candidate) => candidate === argument);
  if (index < 0 || call.arguments.slice(0, index).some((arg) => arg.type === "SpreadElement"))
    return false;
  const binding = evidence.binding(call.callee);
  if (!binding || binding.written) return false;
  const declaration =
    binding.kind === "other" ? evidence.parent(binding.node) : expression(binding.init);
  if (!declaration || !(isNodeOf(declaration, "TSDeclareFunction") || isFunctionNode(declaration)))
    return false;
  const first = declaration.params.at(0);
  const position = first?.type === "Identifier" && first.name === "this" ? index + 1 : index;
  return (
    !declaration.params.slice(0, position + 1).some((param) => param.type === "RestElement") &&
    parameterType(declaration.params[position])?.type === "TSNeverKeyword"
  );
}

export const noNeverUnderSafety = createRule({
  meta: {
    id: ruleId,
    title: "Do not justify `as never` or `as any` with a SAFETY note",
    description:
      "Report `as never` and `as any` directly under a SAFETY note. Allow `as never` when the argument maps to a known parameter explicitly typed `never`.",
    why: "`never` is assignable to every type and `any` to almost every type, so these assertions satisfy the type checker whatever the value is. No invariant about the value can justify them, and the note gives a reviewer the impression that one was checked.",
    recommendedReplacement:
      "Assert to the type the value has, or fix the declared type so no assertion is needed. To check exhaustiveness, pass the narrowed value to a function accepting `never` without a cast.",
    examples: [
      {
        title: "Assert the real type",
        language: "ts",
        invalid:
          "// SAFETY: normalization establishes the event contract.\nconst result = create(eventBase as never)",
        valid:
          "// SAFETY: normalization establishes the event contract.\nconst result = create(eventBase as AgentFinishEvent)",
      },
    ],
    category: "evidence",
    severity: "warn",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://vite-doctor.onmax.me/typescript#write-a-safety-reason-for-each-assertion",
    requires: { script: true },
    aiGeneratedCodeRisk: "high",
  },
  create(ctx) {
    const visit = (node: NodeOf<"TSAsExpression" | "TSTypeAssertion">) => {
      const claimed = claimedType(node);
      if (!claimed || !hasSafetyComment(ctx, node)) return;
      const program = ctx.file.scriptAst;
      if (!program) return;
      if (claimed === "never") {
        let evidence = evidenceByProgram.get(program);
        if (!evidence) {
          evidence = createLocalEvidence(program, { includeFunctionSignatures: true });
          evidenceByProgram.set(program, evidence);
        }
        if (parameterTypedNever(evidence, node)) return;
      }
      report(
        ctx,
        node,
        ruleId,
        `\`as ${claimed}\` fits every type, so the SAFETY note above it cannot say what makes this value safe.`,
        "Assert to the type the value has, or change the declared type so the assertion is not needed.",
      );
    };
    return { TSAsExpression: visit, TSTypeAssertion: visit };
  },
});
