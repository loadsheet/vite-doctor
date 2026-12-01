import type { ScriptAstNode } from "../../../../core/index.js";
import { startTagEnd, TemplateNodeType } from "../../../../core/rule-authoring.js";
import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";

const RULE_ID = "vue/template/html-button-has-type";

function mayBindType(expression: ScriptAstNode | null): boolean {
  if (expression?.type !== "ObjectExpression") return true;
  return expression.properties.some((property) => {
    if (property.type === "SpreadElement") return true;
    const { key } = property;
    let name: string | undefined;
    if (!property.computed && key.type === "Identifier") name = key.name;
    else if (key.type === "Literal") name = String(key.value);
    else if (key.type === "TemplateLiteral" && key.expressions.length === 0)
      name = key.quasis[0]?.value.cooked ?? undefined;

    return (
      name === undefined ||
      name === ".type" ||
      /^\^?type$/i.test(name) ||
      (name === "__proto__" &&
        !property.computed &&
        !property.shorthand &&
        !property.method &&
        property.kind === "init")
    );
  });
}

export const htmlButtonHasType = createRule({
  meta: {
    id: RULE_ID,
    title: "Require explicit button type",
    description: "Require native buttons to declare type so form behavior is explicit.",
    why: "A native button defaults to submit inside forms, which can trigger accidental form submissions.",
    recommendedReplacement: 'Add type="button", type="submit", or type="reset" to native buttons.',
    examples: [
      {
        title: "Use explicit button type",
        language: "vue",
        invalid: '<template>\n  <button @click="save">Save</button>\n</template>',
        valid: '<template>\n  <button type="button" @click="save">Save</button>\n</template>',
      },
    ],
    category: "template",
    severity: "warn",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/button#type",
    requires: { template: true, vue: true },
  },
  create(ctx) {
    return {
      template: {
        element(node) {
          if (node.tag !== "button") return;
          if (
            ctx.helpers.hasVueAttribute(node, "type") ||
            ctx.helpers.hasVueDirective(node, "bind", "type") ||
            node.props.some(
              (prop) =>
                prop.type === TemplateNodeType.DIRECTIVE &&
                prop.name === "bind" &&
                !prop.arg &&
                mayBindType(prop.exp ? ctx.helpers.parseTemplateExpression(prop.exp) : null),
            )
          )
            return;

          const start = node.loc.start.offset;
          const insertAt = start + "<button".length;
          ctx.report(
            diagnostics.VUE0022({
              why: 'Native buttons should declare type="button", type="submit", or type="reset".',
              fix: 'Add type="button" unless this button intentionally submits a form.',
            }),
            {
              ruleId: RULE_ID,
              severity: "warn",
              category: "template",
              file: ctx.file.path,
              range: ctx.range(start, startTagEnd(node, ctx.file.text)),
              fix: {
                kind: "suggestion",
                edits: [{ range: { start: insertAt, end: insertAt }, text: ' type="button"' }],
              },
            },
          );
        },
      },
    };
  },
});
