import { createRule } from "../../../core/index.js";
import { report } from "./shared.js";
import { createTypeAliasResolver } from "./type-aliases.js";

const ruleId = "typescript/evidence/no-any-type-aliases";

export const noAnyTypeAliases = createRule({
  meta: {
    id: ruleId,
    title: "Do not give any a domain name",
    description:
      "Report a type alias that resolves to `any`, once at its definition and never at its uses.",
    why: "Naming `any` makes it look like a domain type. Every use of the alias turns off type checking for that value, and a reader cannot tell from the use site that nothing is checked, nor search for `any` to find it.",
    recommendedReplacement:
      "Give the alias its real type, or write `unknown` at the boundary and parse the value into one.",
    examples: [
      {
        title: "Name the real shape",
        language: "ts",
        invalid: "export type Payload = any",
        valid: "export type Payload = { id: string; items: Item[] }",
      },
    ],
    category: "evidence",
    severity: "warn",
    confidence: "proven",
    fixable: "structural-review",
    docsUrl: "https://vite-doctor.onmax.me/typescript#any-aliases",
    requires: { script: true },
    aiGeneratedCodeRisk: "high",
  },
  create(ctx) {
    return {
      Program(node) {
        const resolver = createTypeAliasResolver(node);
        for (const declaration of resolver.aliases) {
          if (!resolver.resolvesToKeyword(declaration.typeAnnotation, "TSAnyKeyword")) continue;
          report(
            ctx,
            declaration.id,
            ruleId,
            `Type alias "${declaration.id.name}" is \`any\` under another name, so every value typed with it goes unchecked.`,
            "Give the alias its real type, or use `unknown` at the boundary and parse the value into one.",
          );
        }
      },
    };
  },
});
