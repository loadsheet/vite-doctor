import type { AnyNode } from "../../../../core/rule-authoring.js";
import {
  createEslintVueRule,
  rangeFromLintMessage,
  type EslintMessage,
  type EslintSource,
} from "./shared.js";

export const noMutatingProps = createEslintVueRule({
  doctorId: "vue/props/no-mutating-props",
  eslintId: "vue/no-mutating-props",
  messageOverrides(message, source) {
    if (!writesThroughRefValue(message, source)) return;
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

function writesThroughRefValue(message: EslintMessage, source: EslintSource): boolean {
  const { code, templateKeys } = source;
  const { start, end } = rangeFromLintMessage(code.text, message);
  const template = (code.ast as AnyNode).templateBody;
  const inTemplate = !!template && template.range[0] <= start && end <= template.range[1];
  const expression = findMutation(inTemplate ? template : code.ast);
  let target = unwrapExpression(expression);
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
    if (staticMemberName(node) !== "value") continue;
    const object = unwrapExpression(node.object);
    if (
      object?.type === "MemberExpression" ||
      message.message !== 'Unexpected mutation of "value" prop.' ||
      isPropValueBinding(object)
    )
      return true;
  }
  return false;

  function findMutation(node: AnyNode): AnyNode {
    if (!node?.range || node.range[0] > start || node.range[1] < end) return;
    if (node.range[0] === start && node.range[1] === end) {
      if (
        ["AssignmentExpression", "UpdateExpression", "UnaryExpression", "CallExpression"].includes(
          node.type,
        ) ||
        (node.parent?.type === "VExpressionContainer" &&
          unwrapExpression(node)?.type === "MemberExpression")
      )
        return node;
    }
    for (const key of code.visitorKeys[node.type] ?? templateKeys[node.type] ?? []) {
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) {
        const found = findMutation(child);
        if (found) return found;
      }
    }
  }

  function isPropValueBinding(object: AnyNode): boolean {
    if (object?.type !== "Identifier") return false;
    let scope = inTemplate
      ? code.scopeManager?.scopes.find((scope) => scope.type === "module")
      : code.getScope(object);
    while (scope) {
      const variable = scope.set.get(object.name);
      if (variable) {
        let parent = (variable.defs[0]?.name as AnyNode)?.parent;
        if (parent?.type === "AssignmentPattern") parent = parent.parent;
        return ["Property", "ArrayPattern"].includes(parent?.type);
      }
      scope = scope.upper ?? undefined;
    }
    return inTemplate && object.name === "value";
  }
}

function staticMemberName(node: AnyNode): string | undefined {
  const key = node.property;
  if (!node.computed) return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  if (key.type === "TemplateLiteral" && key.expressions.length === 0)
    return key.quasis[0].value.cooked;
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
