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

// Only shared.ts may name the ESLint stack (tests/core/analyzer-imports.test.ts), so these types
// come from the ESLint types it exports.
/** An ESTree node as ESLint types it; vue-eslint-parser's script nodes have this shape. */
type EstreeNode = Parameters<EslintSource["code"]["getScope"]>[0];
type EslintScope = ReturnType<EslintSource["code"]["getScope"]>;
/** A TypeScript wrapper node: the ESTree node types leave TypeScript syntax out. */
interface TsWrapper {
  type: "TSAsExpression" | "TSNonNullExpression";
  expression: LintNode;
}
/** A vue-eslint-parser template node, such as `VExpressionContainer`. */
interface TemplateNode {
  type: `V${string}`;
}
/** A node of the AST ESLint hands to eslint-plugin-vue: script nodes and template nodes. */
type LintNode = EstreeNode | TsWrapper | TemplateNode;
type RangedNode = LintNode & { range: [number, number] };
type NodeOfType<T extends EstreeNode["type"]> = Extract<EstreeNode, { type: T }>;
type VisitorKeys = Readonly<Record<string, readonly string[] | undefined>>;

function isLintNode(value: unknown): value is RangedNode {
  // The predicate trusts the parsers: every node they produce has a string `type` and a `range`.
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string" &&
    "range" in value &&
    Array.isArray(value.range)
  );
}

function parentNode(node: object): LintNode | undefined {
  const parent: unknown = Reflect.get(node, "parent");
  return isLintNode(parent) ? parent : undefined;
}

function writesThroughRefValue(message: EslintMessage, source: EslintSource): boolean {
  const { code, templateKeys } = source;
  const visitorKeys: VisitorKeys = code.visitorKeys;
  const templateVisitorKeys: VisitorKeys = templateKeys;
  const { start, end } = rangeFromLintMessage(code.text, message);
  const templateBody: unknown = Reflect.get(code.ast, "templateBody");
  const template = isLintNode(templateBody) ? templateBody : undefined;
  const inTemplate = !!template && template.range[0] <= start && end <= template.range[1];
  const target = mutationTarget(findMutation(inTemplate ? template : code.ast));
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

  function findMutation(node: unknown): RangedNode | undefined {
    if (!isLintNode(node) || node.range[0] > start || node.range[1] < end) return;
    if (node.range[0] === start && node.range[1] === end) {
      if (
        node.type === "AssignmentExpression" ||
        node.type === "UpdateExpression" ||
        node.type === "UnaryExpression" ||
        node.type === "CallExpression" ||
        (parentNode(node)?.type === "VExpressionContainer" &&
          unwrapExpression(node)?.type === "MemberExpression")
      )
        return node;
    }
    for (const key of visitorKeys[node.type] ?? templateVisitorKeys[node.type] ?? []) {
      const value: unknown = Reflect.get(node, key);
      for (const child of Array.isArray(value) ? value : [value]) {
        const found = findMutation(child);
        if (found) return found;
      }
    }
  }

  function isPropValueBinding(object: LintNode | null | undefined): boolean {
    if (object?.type !== "Identifier") return false;
    let scope: EslintScope | null | undefined = inTemplate
      ? code.scopeManager.scopes.find((scope) => scope.type === "module")
      : code.getScope(object);
    while (scope) {
      const variable = scope.set.get(object.name);
      if (variable) {
        const name = variable.defs.at(0)?.name;
        let parent = name && parentNode(name);
        if (parent?.type === "AssignmentPattern") parent = parentNode(parent);
        return parent?.type === "Property" || parent?.type === "ArrayPattern";
      }
      scope = scope.upper;
    }
    return inTemplate && object.name === "value";
  }
}

/** The expression a mutation writes through: an assignment's left side, a call's receiver. */
function mutationTarget(expression: LintNode | undefined): LintNode | null | undefined {
  switch (expression?.type) {
    case "AssignmentExpression":
      return expression.left;
    case "UpdateExpression":
    case "UnaryExpression":
      return expression.argument;
    case "CallExpression": {
      const { callee } = expression;
      if (callee.type !== "MemberExpression") return undefined;
      const { object, property } = callee;
      const isObjectAssign =
        object.type === "Identifier" &&
        object.name === "Object" &&
        (property.type === "Identifier" || property.type === "PrivateIdentifier") &&
        property.name === "assign";
      return isObjectAssign ? expression.arguments.at(0) : object;
    }
    default:
      return expression;
  }
}

// Kept apart from core `memberName`: it also names a private field (`a.#value`) and takes this
// parser's member nodes.
function staticMemberName(node: NodeOfType<"MemberExpression">): string | undefined {
  const key = node.property;
  if (!node.computed)
    return key.type === "Identifier" || key.type === "PrivateIdentifier" ? key.name : undefined;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  if (key.type === "TemplateLiteral" && key.expressions.length === 0)
    return key.quasis.at(0)?.value.cooked ?? undefined;
}

// Kept apart from core `unwrapExpression`: this AST has no parentheses and no `satisfies` or `<T>x`
// wrapper is crossed, and its node types are the parsers' own.
function unwrapExpression(node: LintNode | null | undefined): LintNode | null | undefined {
  while (
    node?.type === "ChainExpression" ||
    node?.type === "TSAsExpression" ||
    node?.type === "TSNonNullExpression"
  )
    node = node.expression;
  return node;
}
