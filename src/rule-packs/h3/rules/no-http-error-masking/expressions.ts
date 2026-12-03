import type { AnyNode } from "../shared.js";
import { parentOf, unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";
import { conditionPaths, isArrayIterator } from "./control-flow.js";
import { knownLiteral, outcomes } from "./evaluate.js";
import { isHttpErrorClass } from "./http-errors.js";
import {
  type Evaluation,
  type Path,
  type Value,
  compoundStatus,
  conditionKey,
  errorStatus,
} from "./paths.js";
import { bindingNames, isLocalCallable } from "./scope.js";

export function updateOutcomes(evaluation: Evaluation): Path[] {
  const { node, bindings, conditions, normal } = evaluation;
  return outcomes(node.argument, normal, bindings, conditions).map((current) => {
    if (current.outcome !== "normal") return current;
    const member = node.argument;
    const previous = current.value;
    const value =
      previous && "literal" in previous && typeof previous.literal === "number"
        ? previous.literal + (node.operator === "++" ? 1 : -1)
        : undefined;
    const errors = new Map(current.errors);
    const literals = new Map(current.literals);
    if (member.type === "MemberExpression" && member.object.type === "Identifier") {
      const property = member.computed
        ? knownLiteral(member.property, current)
        : member.property.name;
      const error = current.bindings?.get(current.resolveBinding(member.object));
      if (error && (property === "statusCode" || property === "status"))
        errors.set(error.id, value ?? "throw");
    } else if (member.type === "Identifier") {
      const binding = current.resolveBinding(member);
      literals.delete(binding);
      if (value !== undefined) literals.set(binding, { literal: value });
    }
    return {
      ...current,
      errors,
      literals,
      value: node.prefix ? (value === undefined ? undefined : { literal: value }) : previous,
    };
  });
}

export function assignmentOutcomes(evaluation: Evaluation): Path[] {
  const { node: assignment, bindings, conditions, normal } = evaluation;
  const logical = ["&&=", "||=", "??="].includes(assignment.operator);
  const targets =
    assignment.left.type === "MemberExpression" || logical
      ? outcomes(assignment.left, normal, bindings, conditions)
      : [normal];
  return targets
    .flatMap((target) => {
      if (target.outcome !== "normal") return [{ target, evaluated: target, skipped: true }];
      if (logical) {
        const value = target.value;
        const literal = value && "literal" in value ? value.literal : undefined;
        const truthy = value && ("error" in value || (literal !== undefined && !!literal));
        const known = value && ("error" in value || "literal" in value);
        const shouldEvaluate =
          assignment.operator === "??="
            ? literal == null && !truthy
            : assignment.operator === "&&="
              ? truthy
              : !truthy;
        if (known && !shouldEvaluate) return [{ target, evaluated: target, skipped: true }];
        const evaluated = outcomes(assignment.right, target, bindings, conditions).map(
          (result) => ({ target, evaluated: result, skipped: false }),
        );
        return known ? evaluated : [{ target, evaluated: target, skipped: true }, ...evaluated];
      }
      return outcomes(assignment.right, target, bindings, conditions).map((evaluated) => ({
        target,
        evaluated,
        skipped: false,
      }));
    })
    .map(({ target, evaluated, skipped }) =>
      assignmentResult(evaluation, target, evaluated, skipped),
    );
}

function assignmentResult(
  evaluation: Evaluation,
  target: Path,
  evaluated: Path,
  skipped: boolean,
): Path {
  const { node: assignment, conditions } = evaluation;
  if (skipped) return evaluated;
  if (evaluated.outcome !== "normal") return evaluated;
  if (isArrayIterator(assignment.left, target)) {
    const iterator = unwrapExpression(assignment.right, TYPE_AND_PARENS);
    const elements =
      iterator?.generator && iterator.body?.type === "BlockStatement"
        ? iterator.body.body.map((statement: AnyNode) =>
            statement.type === "ExpressionStatement" &&
            statement.expression.type === "YieldExpression"
              ? unwrapExpression(statement.expression.argument, TYPE_AND_PARENS)
              : undefined,
          )
        : undefined;
    evaluated = {
      ...evaluated,
      arrayIteratorElements: elements?.every((element: AnyNode) => element?.type === "Literal")
        ? elements
        : null,
    };
  }
  if (assignment.left.type === "MemberExpression" && assignment.left.object.type === "Identifier") {
    const member = assignment.left;
    const objects = new Map(evaluated.objects);
    const object = objects.get(evaluated.resolveBinding(member.object));
    if (object)
      for (const [binding, candidate] of objects) if (candidate === object) objects.delete(binding);
    evaluated = { ...evaluated, objects };
    const property = member.computed ? knownLiteral(member.property, target) : member.property.name;
    if (property === "statusCode" || property === "status") {
      const error = target.bindings?.get(target.resolveBinding(member.object));
      const errors = new Map(evaluated.errors);
      const previous = error && errorStatus(error, target);
      const operand =
        evaluated.value && "literal" in evaluated.value ? evaluated.value.literal : undefined;
      const status =
        assignment.operator === "="
          ? operand
          : typeof previous === "number" && typeof operand === "number"
            ? compoundStatus(assignment.operator, previous, operand)
            : undefined;
      if (error) errors.set(error.id, typeof status === "number" ? status : "throw");
      return { ...evaluated, errors };
    }
  }
  if (assignment.left.type === "Identifier") {
    const next = new Map(evaluated.conditions);
    const values = new Map(evaluated.bindings);
    const functions = new Map(evaluated.functions);
    const objects = new Map(evaluated.objects);
    const binding = evaluated.resolveBinding(assignment.left);
    if (parentOf(binding)?.type === "FunctionExpression" && parentOf(binding).id === binding)
      return { ...evaluated, outcome: "throw" };
    functions.delete(binding);
    objects.delete(binding);
    const source = unwrapExpression(assignment.right, TYPE_AND_PARENS);
    const fn = isLocalCallable(source)
      ? source
      : source?.type === "Identifier"
        ? evaluated.functions?.get(evaluated.resolveBinding(source))
        : undefined;
    if (binding && assignment.operator === "=" && fn) functions.set(binding, fn);
    const object =
      source?.type === "ObjectExpression"
        ? source
        : source?.type === "Identifier"
          ? evaluated.objects?.get(evaluated.resolveBinding(source))
          : undefined;
    if (binding && assignment.operator === "=" && object) objects.set(binding, object);
    values.delete(binding);
    const value = assignment.operator === "=" ? evaluated.value : undefined;
    if (value && "error" in value) values.set(binding, value.error);
    const literals = new Map(evaluated.literals);
    const promises = new Map(evaluated.promises);
    if (binding) {
      literals.delete(binding);
      promises.delete(binding);
      if (value && "literal" in value) literals.set(binding, value);
      if (value && "promise" in value) promises.set(binding, value);
    }
    next.delete(conditionKey(assignment.left, evaluated));
    if (
      assignment.operator === "=" &&
      assignment.right.type === "Literal" &&
      typeof assignment.right.value === "boolean" &&
      conditions.has(assignment.left.name)
    )
      next.set(conditionKey(assignment.left, evaluated), assignment.right.value);
    return {
      ...evaluated,
      bindings: values,
      functions,
      objects,
      conditions: next,
      literals,
      promises,
    };
  }
  const values = new Map(evaluated.bindings);
  const functions = new Map(evaluated.functions);
  const next = new Map(evaluated.conditions);
  for (const name of bindingNames(assignment.left)) {
    values.delete(evaluated.resolveBinding({ name } as AnyNode, assignment.left));
    functions.delete(evaluated.resolveBinding({ name } as AnyNode, assignment.left));
    next.delete(conditionKey({ name } as AnyNode, evaluated, assignment.left));
  }
  return { ...evaluated, bindings: values, functions, conditions: next };
}

export function logicalOutcomes(evaluation: Evaluation): Path[] {
  const { node, bindings, conditions, normal } = evaluation;
  if (node.operator === "??")
    return outcomes(node.left, normal, bindings, conditions).flatMap((current) => {
      if (current.outcome !== "normal") return [current];
      const value = current.value;
      if (value && ("error" in value || "promise" in value || value.literal != null))
        return [current];
      const right = outcomes(node.right, current, bindings, conditions);
      return value ? right : [current, ...right];
    });
  return conditionPaths(node.left, normal, bindings, conditions).flatMap(({ path, value }) =>
    path.outcome === "normal" && value === (node.operator === "&&")
      ? outcomes(node.right, path, bindings, conditions)
      : [path],
  );
}

export function comparisonOutcomes(evaluation: Evaluation): Path[] {
  const { node, bindings, conditions, normal } = evaluation;
  return outcomes(node.left, normal, bindings, conditions).flatMap((left) => {
    if (left.outcome !== "normal") return [left];
    const leftValue = left.value;
    return outcomes(node.right, left, bindings, conditions).map((right) => {
      if (right.outcome !== "normal") return right;
      const rightValue = right.value;
      let value: Value | undefined;
      if (
        node.operator === "instanceof" &&
        leftValue &&
        "error" in leftValue &&
        node.right.type === "Identifier" &&
        node.right.name === "Error" &&
        !right.resolveBinding(node.right) &&
        leftValue.error.instanceofError === true
      )
        value = { literal: true };
      if (
        node.operator === "instanceof" &&
        leftValue &&
        "error" in leftValue &&
        leftValue.error.httpError === true &&
        isHttpErrorClass(unwrapExpression(node.right, TYPE_AND_PARENS), right)
      )
        value = { literal: true };
      if (leftValue && "literal" in leftValue && rightValue && "literal" in rightValue) {
        const a = leftValue.literal;
        const b = rightValue.literal;
        if (node.operator === "===") value = { literal: a === b };
        else if (node.operator === "!==") value = { literal: a !== b };
        else if (
          (typeof a === "number" || typeof a === "string") &&
          (typeof b === "number" || typeof b === "string")
        ) {
          const comparisons: Record<string, boolean> = {
            "==": a == b,
            "!=": a != b,
            "<": a < b,
            "<=": a <= b,
            ">": a > b,
            ">=": a >= b,
          };
          value = { literal: comparisons[node.operator] };
        }
      }
      return { ...right, value };
    });
  });
}

export function childExpressions(node: AnyNode): AnyNode[] | undefined {
  return node.type === "ArrayExpression"
    ? node.elements
    : node.type === "ObjectExpression"
      ? node.properties.flatMap((property: AnyNode) =>
          property.type === "SpreadElement"
            ? [property.argument]
            : [...(property.computed ? [property.key] : []), property.value],
        )
      : node.type === "BinaryExpression"
        ? [node.left, node.right]
        : node.type === "UnaryExpression" || node.type === "SpreadElement"
          ? [node.argument]
          : node.type === "TemplateLiteral" || node.type === "SequenceExpression"
            ? node.expressions
            : node.type === "TaggedTemplateExpression"
              ? [node.tag, ...node.quasi.expressions]
              : undefined;
}

export function childOutcomes(evaluation: Evaluation, children: AnyNode[]): Path[] {
  const { node, bindings, conditions, normal } = evaluation;
  let paths: Path[] = [normal];
  for (const child of children)
    paths = paths.flatMap((current) =>
      current.outcome === "normal" ? outcomes(child, current, bindings, conditions) : [current],
    );
  if (node.type === "UnaryExpression")
    return paths.map((current) => {
      if (current.outcome !== "normal" || !current.value || !("literal" in current.value))
        return { ...current, value: undefined };
      const value = current.value.literal;
      const literal =
        node.operator === "!"
          ? !value
          : node.operator === "void"
            ? undefined
            : node.operator === "+" && (typeof value === "number" || typeof value === "string")
              ? +value
              : node.operator === "-" && typeof value === "number"
                ? -value
                : node.operator === "~" && typeof value === "number"
                  ? ~value
                  : node.operator === "typeof"
                    ? typeof value
                    : undefined;
      return { ...current, value: { literal } };
    });
  if (node.type === "TaggedTemplateExpression")
    return paths.flatMap((current) =>
      current.outcome === "normal"
        ? outcomes(
            {
              type: "CallExpression",
              callee: node.tag,
              arguments: [{ type: "UnknownExpression" }, ...node.quasi.expressions],
            } as AnyNode,
            current,
            bindings,
            conditions,
            [undefined, ...node.quasi.expressions.map(() => undefined)],
            [{ type: "UnknownExpression" }, ...node.quasi.expressions],
          )
        : [current],
    );
  return node.type === "SequenceExpression"
    ? paths
    : paths.map((current) => ({ ...current, value: undefined }));
}

export function memberOutcomes(evaluation: Evaluation): Path[] {
  const { node, bindings, conditions, normal } = evaluation;
  return outcomes(node.object, normal, bindings, conditions).flatMap((object) => {
    if (object.outcome !== "normal") return [object];
    const objectValue = object.value;
    const properties = node.computed
      ? outcomes(node.property, object, bindings, conditions)
      : [object];
    return properties.map((current) => {
      if (current.outcome !== "normal") return current;
      if (
        !node.optional &&
        ((objectValue && "literal" in objectValue && objectValue.literal == null) ||
          (node.object.type === "Identifier" &&
            node.object.name === "undefined" &&
            !current.resolveBinding(node.object)))
      )
        return { ...current, outcome: "throw" };
      const property = node.computed
        ? current.value && "literal" in current.value
          ? current.value.literal
          : undefined
        : node.property.name;
      const status =
        objectValue && "error" in objectValue ? errorStatus(objectValue.error, current) : undefined;
      return {
        ...current,
        value:
          (property === "statusCode" || property === "status") && typeof status === "number"
            ? { literal: status }
            : property === "then" && objectValue && "promise" in objectValue
              ? objectValue
              : undefined,
      };
    });
  });
}
