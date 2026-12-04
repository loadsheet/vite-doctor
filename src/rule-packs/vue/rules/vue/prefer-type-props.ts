import type { Node } from "../../../../core/ast.js";
import { isRecord } from "../../../../core/internal/utils.js";
import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import { propertyKey } from "./macro-types.js";

export const preferTypeProps = createRule({
  meta: {
    id: "vue/style/prefer-type-props",
    title: "Prefer TypeScript props declarations",
    description: "Use type-only defineProps declarations in TypeScript <script setup> components.",
    why: "Runtime prop declarations duplicate information TypeScript can already express, and they make prop contracts harder to reuse across components, composables, and tests.",
    recommendedReplacement:
      "Use defineProps<Props>() or defineProps<{ foo: string }>() instead of runtime props objects when the component already uses TypeScript. Keep runtime defaults with withDefaults().",
    examples: [
      {
        title: "Declare props with TypeScript",
        language: "vue",
        invalid: `<script setup lang="ts">
const props = defineProps({
  title: String,
  count: Number,
})
</script>`,
        valid: `<script setup lang="ts">
interface Props {
  title: string
  count?: number
}

const props = defineProps<Props>()
</script>`,
      },
    ],
    category: "style",
    severity: "warn",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/api/sfc-script-setup.html#type-only-props-emit-declarations",
    requires: { sfc: true, script: true, vue: true },
    prefilter: { calls: ["defineProps"] },
  },
  create(ctx) {
    const { options } = ctx;
    if (
      (isRecord(options) && options.allowRuntimeValidators) ||
      !isTypeScriptScriptSetup(ctx.file.text)
    )
      return;

    return {
      CallExpression(node) {
        if (!ctx.helpers.isCall(node, "defineProps")) return;
        const declaration = node.arguments.at(0);
        if (!declaration || node.typeArguments) return;
        ctx.report(
          diagnostics.VUE0016({
            why: "TypeScript <script setup> components should declare props with a type argument.",
            fix: typePropsFix(declaration),
          }),
          {
            ruleId: "vue/style/prefer-type-props",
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

function isTypeScriptScriptSetup(source: string): boolean {
  return /<script\b(?=[^>]*\bsetup\b)(?=[^>]*\blang=["']ts["'])/i.test(source);
}

function typePropsFix(declaration: Node): string {
  const defaulted =
    declaration.type === "ObjectExpression"
      ? declaration.properties.flatMap((property) => {
          const name = propertyKey(property);
          if (!name || property.type !== "Property") return [];
          const options = property.value;
          return options.type === "ObjectExpression" &&
            options.properties.some((option) => propertyKey(option) === "default")
            ? [name]
            : [];
        })
      : [];
  if (defaulted.length === 0)
    return "Use defineProps<Props>() instead of a runtime props declaration.";
  const names =
    defaulted.length === 1
      ? defaulted[0]
      : `${defaulted.slice(0, -1).join(", ")} and ${defaulted.at(-1)}`;
  return `Use defineProps<Props>() and keep the defaults for ${names} with withDefaults().`;
}
