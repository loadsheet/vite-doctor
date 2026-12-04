import type { AnyNode } from "../../../../../core/rule-authoring.js";
import type { Analysis } from "./analysis.js";
import { type BindingOf, waitsForFlush } from "./flush-waits.js";
import { staticPath, staticProperty } from "./paths.js";

export function measuresAcrossFlush(analysis: Analysis, body: AnyNode): boolean {
  if (body.type !== "BlockStatement" || analysis.earlyDomReads.size === 0) return false;
  const statements: AnyNode[] = body.body;
  const flush = statements.findIndex(
    ({ expression }) =>
      expression?.type === "AwaitExpression" && waitsForFlush(analysis, expression.argument),
  );
  if (flush === -1) return false;
  const bindingOf = (node: AnyNode) => analysis.references.get(node)?.resolved;
  const captures = statements.map(measurementCapture);
  return [...analysis.earlyDomReads].every((read) => {
    const index = captures.findIndex((capture) => capture?.read === read);
    if (index < 0 || index >= flush) return false;
    const before = captures[index]!;
    const binding = bindingOf(before.target.root);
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
      if (binding === bindingOf(after.target.root) && before.target.path === after.target.path)
        return true;
      return (
        before.metric === "rect.height" &&
        before.target.path === "[]" &&
        statements
          .slice(index + 1, flush)
          .some((statement) => pinsMeasuredHeight(statement, before, bindingOf))
      );
    });
  });
}

function measurementCapture(statement: AnyNode) {
  if (statement.type !== "VariableDeclaration" || statement.declarations.length !== 1) return;
  const [{ id, init }] = statement.declarations;
  if (id.type !== "Identifier" || init?.type !== "MemberExpression") return;
  const metric = staticProperty(init);
  if (!metric) return;
  const call = init.object;
  const rect =
    call.type === "CallExpression" &&
    call.callee.type === "MemberExpression" &&
    staticProperty(call.callee) === "getBoundingClientRect" &&
    call.arguments.length === 0;
  if (!rect && !isLayoutProperty(metric)) return;
  const read = rect ? call.callee : init;
  const target = staticPath(read.object);
  if (target)
    return {
      id,
      read,
      target: { root: target.root, path: JSON.stringify(target.parts) },
      metric: rect ? `rect.${metric}` : metric,
    };
}

function pinsMeasuredHeight(
  statement: AnyNode,
  before: NonNullable<ReturnType<typeof measurementCapture>>,
  bindingOf: BindingOf,
): boolean {
  const write = statement.expression;
  if (write?.type !== "AssignmentExpression" || write.operator !== "=") return false;
  const path = staticPath(write.left);
  const value = write.right;
  return (
    !!path &&
    path.parts.length === 2 &&
    path.parts[0] === "style" &&
    path.parts[1] === "height" &&
    bindingOf(path.root) === bindingOf(before.target.root) &&
    value.type === "TemplateLiteral" &&
    value.expressions.length === 1 &&
    bindingOf(value.expressions[0])?.identifiers.includes(before.id) === true &&
    value.quasis[0].value.cooked === "" &&
    value.quasis[1].value.cooked === "px"
  );
}

export function isDomRead(node: AnyNode, parent: AnyNode): boolean {
  if (node.type !== "MemberExpression") return false;
  if (
    (parent?.type === "AssignmentExpression" && parent.left === node && parent.operator === "=") ||
    (parent?.type === "UnaryExpression" && parent.operator === "delete")
  )
    return false;
  const property = staticProperty(node);
  const object = node.object;
  const documentQuery =
    object.name === "document" ||
    (object.type === "MemberExpression" &&
      object.object.name === "document" &&
      ["body", "documentElement"].includes(staticProperty(object) ?? ""));
  return (
    typeof property === "string" &&
    (property === "getBoundingClientRect" ||
      isLayoutProperty(property) ||
      (node.object.name === "window" && property === "getComputedStyle") ||
      (documentQuery &&
        /^(querySelector|querySelectorAll|getElementById|getElementsBy.*)$/.test(property)))
  );
}

function isLayoutProperty(property: string): boolean {
  return /^(offset|client|scroll)(Width|Height|Left|Top)$/.test(property);
}
