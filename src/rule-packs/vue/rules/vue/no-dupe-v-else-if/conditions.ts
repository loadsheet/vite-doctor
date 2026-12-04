import type {
  RuleContext,
  TemplateDirectiveNode,
  TemplateExpressionNode,
} from "../../../../../core/index.js";
import {
  propertyIdentifier,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import type { Reads } from "./setup-reads.js";

const PRIMITIVE_UNARY = new Set(["!", "-", "+", "~", "typeof", "void"]);
const PRIMITIVE_BINARY = new Set([
  "===",
  "!==",
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "&",
  "|",
  "^",
  "<<",
  ">>",
  ">>>",
]);

/**
 * How far a condition can be trusted to give the same result twice in one render: `PROVEN` when
 * it only reads primitive constants, `HEURISTIC` when it also reads refs, computed values, models
 * or props, which return the same value twice unless something writes to them in between.
 */
export const UNKNOWN = 0;
export const PROVEN = 1;
export const HEURISTIC = 2;
export type Stability = typeof UNKNOWN | typeof PROVEN | typeof HEURISTIC;

export interface Test {
  node: Node;
  expression: TemplateExpressionNode;
  stability: Stability;
}

export function stableTest(
  ctx: RuleContext,
  directive: TemplateDirectiveNode,
  reads: Reads,
): Test | null {
  const { exp: expression } = directive;
  if (!expression) return null;
  const node = ctx.helpers.parseTemplateExpression(expression);
  if (!node) return null;
  const stability = stabilityOf(node, reads);
  return stability === UNKNOWN ? null : { node, expression, stability };
}

export function moreStable(left: Stability, right: Stability): Stability {
  return left > right ? left : right;
}

function all(...levels: Stability[]): Stability {
  return levels.includes(UNKNOWN) ? UNKNOWN : levels.reduce(moreStable, PROVEN);
}

function logicalOf(node: Node, operator: "&&" | "||"): NodeOf<"LogicalExpression"> | undefined {
  const inner = unwrapExpression(node, TYPE_PARENS_CHAIN);
  return inner.type === "LogicalExpression" && inner.operator === operator ? inner : undefined;
}

export function isLogical(node: Node, operator: "&&" | "||"): boolean {
  return logicalOf(node, operator) !== undefined;
}

/** The operands of a chain of `operator`, so `a && (b && c)` gives `a`, `b`, `c`. */
export function split(node: Node, operator: "&&" | "||"): Node[] {
  const inner = logicalOf(node, operator);
  return inner ? [...split(inner.left, operator), ...split(inner.right, operator)] : [node];
}

/** Every literal but a regular expression is a string, number, bigint, boolean or null. */
export function isPrimitiveLiteral(node: Node | null | undefined): boolean {
  return node?.type === "Literal" && !("regex" in node);
}

function isNullLiteral(node: Node): boolean {
  return node.type === "Literal" && node.value === null && !("bigint" in node);
}

function stabilityOf(input: Node, reads: Reads, requirePrimitive = false): Stability {
  const node = unwrapExpression(input, TYPE_PARENS_CHAIN);
  switch (node.type) {
    case "Identifier":
      if (reads.proven.has(node.name)) return PROVEN;
      return !requirePrimitive && reads.heuristic().names.has(node.name) ? HEURISTIC : UNKNOWN;
    case "MemberExpression":
      return !requirePrimitive && isPropsMember(node, reads) ? HEURISTIC : UNKNOWN;
    case "Literal":
      return isPrimitiveLiteral(node) ? PROVEN : UNKNOWN;
    case "UnaryExpression":
      return PRIMITIVE_UNARY.has(node.operator)
        ? stabilityOf(node.argument, reads, ["-", "+", "~"].includes(node.operator))
        : UNKNOWN;
    case "BinaryExpression": {
      if (!PRIMITIVE_BINARY.has(node.operator)) return UNKNOWN;
      const coerces =
        node.operator !== "===" &&
        node.operator !== "!==" &&
        !(
          ["==", "!="].includes(node.operator) &&
          [node.left, node.right].some((operand) =>
            isNullLiteral(unwrapExpression(operand, TYPE_PARENS_CHAIN)),
          )
        );
      return all(stabilityOf(node.left, reads, coerces), stabilityOf(node.right, reads, coerces));
    }
    case "LogicalExpression":
      return all(
        stabilityOf(node.left, reads, requirePrimitive),
        stabilityOf(node.right, reads, requirePrimitive),
      );
    case "ConditionalExpression":
      return all(
        stabilityOf(node.test, reads),
        stabilityOf(node.consequent, reads, requirePrimitive),
        stabilityOf(node.alternate, reads, requirePrimitive),
      );
    case "TemplateLiteral":
      return all(PROVEN, ...node.expressions.map((part) => stabilityOf(part, reads, true)));
    default:
      return UNKNOWN;
  }
}

/** `props.key`, one level deep, on the object `defineProps()` returns. */
function isPropsMember(node: NodeOf<"MemberExpression">, reads: Reads): boolean {
  const object = unwrapExpression(node.object, TYPE_PARENS_CHAIN);
  if (node.computed || node.property.type !== "Identifier" || object.type !== "Identifier") {
    return false;
  }
  const { propsObjects, propKeys } = reads.heuristic();
  return propsObjects.has(object.name) && propKeys.has(node.property.name);
}

/** The names a stable test reads, as `name` or `props.key`, for the diagnostic text. */
export function readNames(tests: Node[], reads: Reads): string[] {
  const names = new Set<string>();
  const visit = (input: Node) => {
    const node = unwrapExpression(input, TYPE_PARENS_CHAIN);
    switch (node.type) {
      case "Identifier":
        if (!reads.proven.has(node.name)) names.add(node.name);
        return;
      case "MemberExpression": {
        // A stable test only has `props.key` members: see `isPropsMember`.
        const object = unwrapExpression(node.object, TYPE_PARENS_CHAIN);
        const key = propertyIdentifier(node);
        if (object.type === "Identifier" && key !== undefined) names.add(`${object.name}.${key}`);
        return;
      }
      case "UnaryExpression":
        return visit(node.argument);
      case "BinaryExpression":
      case "LogicalExpression":
        visit(node.left);
        return visit(node.right);
      case "ConditionalExpression":
        visit(node.test);
        visit(node.consequent);
        return visit(node.alternate);
      case "TemplateLiteral":
        return node.expressions.forEach(visit);
    }
  };
  tests.forEach(visit);
  return [...names];
}

export function listNames(names: string[]): string {
  const quoted = names.map((name) => `"${name}"`);
  return quoted.length <= 1
    ? (quoted[0] ?? "")
    : `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}`;
}

function bigintOf(node: NodeOf<"Literal">): string | undefined {
  return "bigint" in node ? node.bigint : undefined;
}

/** Whether two conditions are the same expression; `truthinessOnly` also accepts `a && b` for `b && a`. */
export function isEqual(left: Node, right: Node, truthinessOnly = false): boolean {
  const a = unwrapExpression(left, TYPE_PARENS_CHAIN);
  const b = unwrapExpression(right, TYPE_PARENS_CHAIN);
  switch (a.type) {
    case "Identifier":
      return b.type === "Identifier" && a.name === b.name;
    case "MemberExpression":
      return (
        b.type === "MemberExpression" &&
        !a.computed &&
        !b.computed &&
        a.optional === b.optional &&
        a.property.name === b.property.name &&
        isEqual(a.object, b.object)
      );
    case "Literal": {
      if (b.type !== "Literal") return false;
      const [leftBigint, rightBigint] = [bigintOf(a), bigintOf(b)];
      if (leftBigint !== undefined || rightBigint !== undefined) return leftBigint === rightBigint;
      return Object.is(a.value, b.value);
    }
    case "UnaryExpression":
      return (
        b.type === "UnaryExpression" &&
        a.operator === b.operator &&
        isEqual(a.argument, b.argument, a.operator === "!")
      );
    case "BinaryExpression":
      return (
        b.type === "BinaryExpression" &&
        a.operator === b.operator &&
        isEqual(a.left, b.left) &&
        isEqual(a.right, b.right)
      );
    case "LogicalExpression": {
      if (b.type !== "LogicalExpression") return false;
      const canSwap = truthinessOnly && (a.operator === "&&" || a.operator === "||");
      return (
        a.operator === b.operator &&
        ((isEqual(a.left, b.left, canSwap) && isEqual(a.right, b.right, truthinessOnly)) ||
          (canSwap && isEqual(a.left, b.right, true) && isEqual(a.right, b.left, true)))
      );
    }
    case "ConditionalExpression":
      return (
        b.type === "ConditionalExpression" &&
        isEqual(a.test, b.test, true) &&
        isEqual(a.consequent, b.consequent, truthinessOnly) &&
        isEqual(a.alternate, b.alternate, truthinessOnly)
      );
    case "TemplateLiteral":
      return (
        b.type === "TemplateLiteral" &&
        a.quasis.length === b.quasis.length &&
        a.quasis.every((quasi, index) => quasi.value.cooked === b.quasis.at(index)?.value.cooked) &&
        a.expressions.every((expression, index) => {
          const other = b.expressions.at(index);
          return other !== undefined && isEqual(expression, other);
        })
      );
    default:
      return false;
  }
}
