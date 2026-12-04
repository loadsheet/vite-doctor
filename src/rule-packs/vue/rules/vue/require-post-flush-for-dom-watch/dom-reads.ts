import { scopeNode, type Node, type NodeOf } from "../../../../../core/ast.js";
import { type Analysis, bindingOf } from "./analysis.js";
import { waitsForFlush } from "./flush-waits.js";
import { staticPath, staticProperty } from "./paths.js";

type Statement = NodeOf<"BlockStatement">["body"][number];

/** `const id = <target>.<metric>` or `const id = <target>.getBoundingClientRect().<metric>`. */
interface Capture {
  id: NodeOf<"Identifier">;
  read: NodeOf<"MemberExpression">;
  target: { root: NodeOf<"Identifier">; path: string };
  metric: string;
}

/**
 * Whether the callback measures each early DOM read again after awaiting a flush, so the early read
 * is the "before" half of a before/after measurement.
 */
export function measuresAcrossFlush(analysis: Analysis, body: Node): boolean {
  if (body.type !== "BlockStatement" || analysis.earlyDomReads.size === 0) return false;
  const statements = body.body;
  const flush = statements.findIndex(
    (statement) =>
      statement.type === "ExpressionStatement" &&
      statement.expression.type === "AwaitExpression" &&
      waitsForFlush(analysis, statement.expression.argument),
  );
  if (flush === -1) return false;
  const captures = statements.map(measurementCapture);
  return [...analysis.earlyDomReads].every((read) => {
    const index = captures.findIndex((capture) => capture?.read === read);
    if (index < 0 || index >= flush) return false;
    const before = captures.at(index);
    if (!before) return false;
    const binding = bindingOf(analysis, before.target.root);
    if (!binding || binding.references.some((reference) => reference.isWrite() && !reference.init))
      return false;
    return captures.some((after, afterIndex) => {
      if (
        !after ||
        afterIndex <= flush ||
        !analysis.lateDomReads.has(after.read) ||
        before.metric !== after.metric
      )
        return false;
      const between = statements.slice(index + 1, afterIndex);
      if (
        !between.every(
          (statement) =>
            statement.type === "VariableDeclaration" || statement.type === "ExpressionStatement",
        )
      )
        return false;
      if (
        binding === bindingOf(analysis, after.target.root) &&
        before.target.path === after.target.path
      )
        return true;
      return (
        before.metric === "rect.height" &&
        before.target.path === "[]" &&
        statements
          .slice(index + 1, flush)
          .some((statement) => pinsMeasuredHeight(analysis, statement, before))
      );
    });
  });
}

function measurementCapture(statement: Statement): Capture | undefined {
  if (statement.type !== "VariableDeclaration" || statement.declarations.length !== 1) return;
  const [{ id, init }] = statement.declarations;
  if (id.type !== "Identifier" || init?.type !== "MemberExpression") return;
  const metric = staticProperty(init);
  if (!metric) return;
  const call = init.object;
  const rectRead =
    call.type === "CallExpression" &&
    call.callee.type === "MemberExpression" &&
    staticProperty(call.callee) === "getBoundingClientRect" &&
    call.arguments.length === 0
      ? call.callee
      : undefined;
  if (!rectRead && !isLayoutProperty(metric)) return;
  const read = rectRead ?? init;
  const target = staticPath(read.object);
  if (target)
    return {
      id,
      read,
      target: { root: target.root, path: JSON.stringify(target.parts) },
      metric: rectRead ? `rect.${metric}` : metric,
    };
}

/** `<target>.style.height = `${id}px`` for the height `before` captured. */
function pinsMeasuredHeight(analysis: Analysis, statement: Statement, before: Capture): boolean {
  if (statement.type !== "ExpressionStatement") return false;
  const write = statement.expression;
  if (write.type !== "AssignmentExpression" || write.operator !== "=") return false;
  const path = staticPath(write.left);
  const value = write.right;
  return (
    !!path &&
    path.parts.length === 2 &&
    path.parts.at(0) === "style" &&
    path.parts.at(1) === "height" &&
    bindingOf(analysis, path.root) === bindingOf(analysis, before.target.root) &&
    value.type === "TemplateLiteral" &&
    value.expressions.length === 1 &&
    bindingOf(analysis, value.expressions.at(0))?.identifiers.some(
      (identifier) => scopeNode(identifier) === before.id,
    ) === true &&
    value.quasis.at(0)?.value.cooked === "" &&
    value.quasis.at(1)?.value.cooked === "px"
  );
}

export function isDomRead(node: Node, parent: Node | undefined): boolean {
  if (node.type !== "MemberExpression") return false;
  if (
    (parent?.type === "AssignmentExpression" && parent.left === node && parent.operator === "=") ||
    (parent?.type === "UnaryExpression" && parent.operator === "delete")
  )
    return false;
  const property = staticProperty(node);
  const { object } = node;
  const documentQuery =
    isIdentifierNamed(object, "document") ||
    (object.type === "MemberExpression" &&
      isIdentifierNamed(object.object, "document") &&
      ["body", "documentElement"].includes(staticProperty(object) ?? ""));
  return (
    property !== undefined &&
    (property === "getBoundingClientRect" ||
      isLayoutProperty(property) ||
      (isIdentifierNamed(object, "window") && property === "getComputedStyle") ||
      (documentQuery &&
        /^(querySelector|querySelectorAll|getElementById|getElementsBy.*)$/.test(property)))
  );
}

function isIdentifierNamed(node: Node, name: string): boolean {
  return node.type === "Identifier" && node.name === name;
}

function isLayoutProperty(property: string): boolean {
  return /^(offset|client|scroll)(Width|Height|Left|Top)$/.test(property);
}
