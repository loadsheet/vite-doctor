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

// A `default:` clause is where code proves a union exhausted by asserting what is left to `never`.
function inSwitchDefault(node: Node): boolean {
  for (let current = parentOf(node); current; current = parentOf(current)) {
    if (isFunctionNode(current)) return false;
    if (current.type === "SwitchCase") return current.test === null;
  }
  return false;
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
  if (index < 0) return false;
  const binding = evidence.binding(call.callee);
  if (!binding) return false;
  const declaration =
    binding.kind === "other" ? evidence.parent(binding.node) : expression(binding.init);
  if (
    !declaration ||
    !(isNodeOf(declaration, "FunctionDeclaration") || isFunctionNode(declaration)) ||
    declaration.params.slice(0, index).some((parameter) => parameter.type === "RestElement")
  )
    return false;
  return parameterType(declaration.params[index])?.type === "TSNeverKeyword";
}

export const noNeverUnderSafety = createRule({
  meta: {
    id: ruleId,
    title: "Do not justify `as never` or `as any` with a SAFETY note",
    description:
      "Report `as never` and `as any` directly under a SAFETY note, except in a `switch` default and as an argument whose parameter is typed `never`.",
    why: "`never` is assignable to every type and `any` to almost every type, so these assertions satisfy the type checker whatever the value is. No invariant about the value can justify them, and the note gives a reviewer the impression that one was checked.",
    recommendedReplacement:
      "Assert to the type the value has, or fix the declared type so no assertion is needed. Keep `as never` for exhaustiveness in a `switch` default.",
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
      if (!claimed || !hasSafetyComment(ctx, node) || inSwitchDefault(node)) return;
      const program = ctx.file.scriptAst;
      if (!program) return;
      let evidence = evidenceByProgram.get(program);
      if (!evidence) {
        evidence = createLocalEvidence(program);
        evidenceByProgram.set(program, evidence);
      }
      if (parameterTypedNever(evidence, node)) return;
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
