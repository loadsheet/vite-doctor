import { parseScript } from "../../../../core/internal/script.js";
import {
  createEslintVueRule,
  rangeFromLintMessage,
  type AnyNode,
  type EslintMessage,
} from "./shared.js";

export const noMutatingProps = createEslintVueRule({
  doctorId: "vue/props/no-mutating-props",
  eslintId: "vue/no-mutating-props",
  messageOverrides(message, ctx) {
    if (!writesThroughRefValue(ctx.file.text, message)) return;
    return {
      severity: "warn",
      confidence: "heuristic-medium",
      why: "This prop write goes through `.value`. The parent may have shared a writable ref for the child to update. The same syntax can also write to an ordinary object property.",
      fix: "Check that the parent shares a writable ref for this update. For an ordinary prop object, emit the change or edit a local clone, including any nested values you change.",
    };
  },
  meta: {
    id: "vue/props/no-mutating-props",
    title: "Do not mutate props",
    category: "props",
    severity: "error",
    confidence: "proven",
    docsUrl: "https://vuejs.org/guide/components/props.html#one-way-data-flow",
    requires: { script: true, vue: true },
  },
});

function writesThroughRefValue(source: string, message: EslintMessage): boolean {
  if (message.message === 'Unexpected mutation of "value" prop.') return false;
  const { start, end } = rangeFromLintMessage(source, message);
  const text = source.slice(start, end);
  if (!text.includes("value")) return false;
  const program: AnyNode = parseScript("prop-write.ts", `(${text})`);
  const expression = unwrapExpression(program?.body[0]?.expression);
  let target = expression;
  if (expression?.type === "AssignmentExpression") target = expression.left;
  else if (expression?.type === "UpdateExpression" || expression?.type === "UnaryExpression")
    target = expression.argument;
  else if (expression?.type === "CallExpression")
    target =
      expression.callee?.object?.name === "Object" && expression.callee.property?.name === "assign"
        ? expression.arguments[0]
        : expression.callee?.object;
  for (
    let node = unwrapExpression(target);
    node?.type === "MemberExpression";
    node = unwrapExpression(node.object)
  ) {
    const name = node.computed ? node.property.value : node.property.name;
    if (name === "value") return true;
  }
  return false;
}

function unwrapExpression(node: AnyNode): AnyNode {
  while (
    [
      "ParenthesizedExpression",
      "ChainExpression",
      "TSAsExpression",
      "TSNonNullExpression",
    ].includes(node?.type)
  )
    node = node.expression;
  return node;
}
