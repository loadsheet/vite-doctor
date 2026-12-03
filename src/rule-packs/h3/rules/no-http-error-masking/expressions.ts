import {
  parentOf,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { conditionPaths, isArrayIterator } from "./control-flow.js";
import { knownLiteral, outcomes } from "./evaluate.js";
import { isHttpErrorClass } from "./http-errors.js";
import {
  type Evaluation,
  type Path,
  type Subject,
  type Unknown,
  type Value,
  compoundStatus,
  conditionKey,
  errorStatus,
  synthetic,
} from "./paths.js";
import { bindingNames, isLocalCallable } from "./scope.js";

export function updateOutcomes(evaluation: Evaluation<NodeOf<"UpdateExpression">>): Path[] {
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

function isLiteral(element: Node | null | undefined): element is NodeOf<"Literal"> {
  return element?.type === "Literal";
}

/** One way an assignment can run: the evaluated target, the evaluated right side, or neither. */
type Step = { target: Path; evaluated: Path; skipped: boolean };

export function assignmentOutcomes(evaluation: Evaluation<NodeOf<"AssignmentExpression">>): Path[] {
  const { node: assignment, bindings, conditions, normal } = evaluation;
  const logical = ["&&=", "||=", "??="].includes(assignment.operator);
  const targets =
    assignment.left.type === "MemberExpression" || logical
      ? outcomes(assignment.left, normal, bindings, conditions)
      : [normal];
  return targets
    .flatMap((target): Step[] => {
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
  evaluation: Evaluation<NodeOf<"AssignmentExpression">>,
  target: Path,
  evaluated: Path,
  skipped: boolean,
): Path {
  const { node: assignment, conditions } = evaluation;
  const { left, right } = assignment;
  if (skipped) return evaluated;
  if (evaluated.outcome !== "normal") return evaluated;
  if (isArrayIterator(left, target)) {
    const iterator = unwrapExpression(right, TYPE_AND_PARENS);
    // An arrow function's `generator` is always false, so only a function expression can match.
    const elements =
      iterator.type === "FunctionExpression" && iterator.generator && iterator.body
        ? iterator.body.body.map((statement) =>
            statement.type === "ExpressionStatement" &&
            statement.expression.type === "YieldExpression"
              ? unwrapExpression(statement.expression.argument, TYPE_AND_PARENS)
              : undefined,
          )
        : undefined;
    evaluated = {
      ...evaluated,
      arrayIteratorElements: elements?.every(isLiteral) ? elements : null,
    };
  }
  if (left.type === "MemberExpression" && left.object.type === "Identifier") {
    const objects = new Map(evaluated.objects);
    const object = objects.get(evaluated.resolveBinding(left.object));
    if (object)
      for (const [binding, candidate] of objects) if (candidate === object) objects.delete(binding);
    evaluated = { ...evaluated, objects };
    const property = left.computed ? knownLiteral(left.property, target) : left.property.name;
    if (property === "statusCode" || property === "status") {
      const error = target.bindings?.get(target.resolveBinding(left.object));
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
  if (left.type === "Identifier") {
    const next = new Map(evaluated.conditions);
    const values = new Map(evaluated.bindings);
    const functions = new Map(evaluated.functions);
    const objects = new Map(evaluated.objects);
    const binding = evaluated.resolveBinding(left);
    const owner = parentOf(binding);
    if (owner?.type === "FunctionExpression" && owner.id === binding)
      return { ...evaluated, outcome: "throw" };
    functions.delete(binding);
    objects.delete(binding);
    const source = unwrapExpression(right, TYPE_AND_PARENS);
    const fn = isLocalCallable(source)
      ? source
      : source.type === "Identifier"
        ? evaluated.functions?.get(evaluated.resolveBinding(source))
        : undefined;
    if (binding && assignment.operator === "=" && fn) functions.set(binding, fn);
    const object =
      source.type === "ObjectExpression"
        ? source
        : source.type === "Identifier"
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
    next.delete(conditionKey(left, evaluated));
    if (
      assignment.operator === "=" &&
      right.type === "Literal" &&
      typeof right.value === "boolean" &&
      conditions.has(left.name)
    )
      next.set(conditionKey(left, evaluated), right.value);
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
  for (const name of bindingNames(left)) {
    values.delete(evaluated.resolveBinding({ name }, left));
    functions.delete(evaluated.resolveBinding({ name }, left));
    next.delete(conditionKey({ name }, evaluated, left));
  }
  return { ...evaluated, bindings: values, functions, conditions: next };
}

export function logicalOutcomes(evaluation: Evaluation<NodeOf<"LogicalExpression">>): Path[] {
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

export function comparisonOutcomes(evaluation: Evaluation<NodeOf<"BinaryExpression">>): Path[] {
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

/** The sub-expressions of a node that evaluate in order; `null` is the hole of an array literal. */
export function childExpressions(node: Subject): readonly (Subject | null)[] | undefined {
  switch (node.type) {
    case "ArrayExpression":
      return node.elements;
    case "ObjectExpression":
      return node.properties.flatMap((property) =>
        property.type === "SpreadElement"
          ? [property.argument]
          : [...(property.computed ? [property.key] : []), property.value],
      );
    case "BinaryExpression":
      return [node.left, node.right];
    case "UnaryExpression":
    case "SpreadElement":
      return [node.argument];
    case "TemplateLiteral":
    case "SequenceExpression":
      return node.expressions;
    case "TaggedTemplateExpression":
      return [node.tag, ...node.quasi.expressions];
    default:
      return undefined;
  }
}

export function childOutcomes(
  evaluation: Evaluation,
  children: readonly (Subject | null)[],
): Path[] {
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
  if (node.type === "TaggedTemplateExpression") {
    // The tag receives the template's strings first; their values are not known.
    const unknown: Unknown = { type: "UnknownExpression" };
    const templateArguments = [unknown, ...node.quasi.expressions];
    return paths.flatMap((current) =>
      current.outcome === "normal"
        ? outcomes(
            synthetic<NodeOf<"CallExpression">, { arguments: readonly Subject[] }>({
              type: "CallExpression",
              callee: node.tag,
              optional: false,
              arguments: templateArguments,
            }),
            current,
            bindings,
            conditions,
            [undefined, ...node.quasi.expressions.map(() => undefined)],
            templateArguments,
          )
        : [current],
    );
  }
  return node.type === "SequenceExpression"
    ? paths
    : paths.map((current) => ({ ...current, value: undefined }));
}

export function memberOutcomes(evaluation: Evaluation<NodeOf<"MemberExpression">>): Path[] {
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
