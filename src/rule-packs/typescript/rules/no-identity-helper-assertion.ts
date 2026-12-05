import { relative } from "pathe";
import { createRule } from "../../../core/index.js";
import { moduleExportName, type NodeOf } from "../../../core/ast.js";
import { resolveImportedFunction, widenedTo, type ResolvedFunction } from "./identity-helpers.js";
import { createLocalEvidence, expression, type LocalEvidence } from "./local-evidence.js";
import { isConstAssertion, isFunctionNode, isTypeScriptSource, report } from "./shared.js";

const ruleId = "typescript/evidence/no-identity-helper-assertion";

export const noIdentityHelperAssertion = createRule({
  meta: {
    id: ruleId,
    title: "Do not launder an assertion through an identity helper",
    description:
      "Report a type assertion on the result of a call to a function that Doctor resolves and proves returns its argument unchanged as `unknown` or `any`.",
    why: "A helper that returns its argument as `unknown` erases the argument's type, so any `as` on the result compiles. The call looks like a boundary check, but it validates nothing: the assertion is as unsupported as `value as unknown as T`, written so that no reviewer or rule sees the double cast.",
    recommendedReplacement:
      "Parse or narrow the value with a guard or schema, or give the value its real type so no assertion is needed.",
    examples: [
      {
        title: "Validate instead of widening",
        language: "ts",
        invalid:
          "const boundary = (value: unknown): unknown => value\nconst user = boundary(input) as User",
        valid: "const user = UserSchema.parse(input)",
      },
    ],
    category: "evidence",
    severity: "warn",
    confidence: "proven",
    fixable: "structural-review",
    docsUrl: "https://vite-doctor.onmax.me/typescript#assertions-through-identity-helpers",
    requires: { script: true },
    aiGeneratedCodeRisk: "high",
  },
  create(ctx) {
    if (!isTypeScriptSource(ctx)) return;
    let evidence: LocalEvidence;

    function helperBehindCall(callee: NodeOf<"Identifier">): ResolvedFunction | undefined {
      const binding = evidence.binding(callee);
      if (!binding || binding.written) return undefined;
      const declaration =
        binding.kind === "other" ? evidence.parent(binding.node) : expression(binding.init);
      if (isFunctionNode(declaration)) return { file: ctx.file.path, node: declaration };
      if (declaration?.type !== "ImportSpecifier" && declaration?.type !== "ImportDefaultSpecifier")
        return undefined;
      const statement = evidence.parent(declaration);
      if (statement?.type !== "ImportDeclaration" || statement.importKind === "type") {
        return undefined;
      }
      if (declaration.type === "ImportSpecifier" && declaration.importKind === "type") {
        return undefined;
      }
      const imported =
        declaration.type === "ImportDefaultSpecifier"
          ? "default"
          : moduleExportName(declaration.imported);
      return resolveImportedFunction(ctx, ctx.file.path, statement.source.value, imported);
    }

    const visitAssertion = (node: NodeOf<"TSAsExpression" | "TSTypeAssertion">) => {
      if (isConstAssertion(node) || evidence.broadType(node.typeAnnotation)) return;
      const call = expression(node.expression);
      if (
        call.type !== "CallExpression" ||
        call.optional ||
        call.callee.type !== "Identifier" ||
        call.arguments.length !== 1 ||
        call.arguments[0].type === "SpreadElement"
      )
        return;
      const helper = helperBehindCall(call.callee);
      const widened = helper && widenedTo(helper.node);
      if (!helper || !widened) return;
      const name = call.callee.name;
      const where =
        helper.file === ctx.file.path
          ? "in this file"
          : `in ${relative(ctx.project.root, helper.file)}`;
      report(
        ctx,
        node,
        ruleId,
        `\`${name}\` (declared ${where}) returns its argument unchanged as \`${widened}\`, so this assertion is not backed by any check.`,
        "Parse or narrow the value before asserting, or give it its real type. Do not widen it through a helper first.",
      );
    };

    return {
      Program(node) {
        evidence = createLocalEvidence(node);
      },
      TSAsExpression: visitAssertion,
      TSTypeAssertion: visitAssertion,
    };
  },
});
