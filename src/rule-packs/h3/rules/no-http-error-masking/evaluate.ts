import type { AnyNode } from "../shared.js";
import { unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";
import { callOutcomes } from "./calls.js";
import { conditionPaths, isLoop, loopOutcomes } from "./control-flow.js";
import {
  assignmentOutcomes,
  childExpressions,
  childOutcomes,
  comparisonOutcomes,
  logicalOutcomes,
  memberOutcomes,
  updateOutcomes,
} from "./expressions.js";
import { httpStatus, isHttpErrorInstance } from "./http-errors.js";
import {
  type Bindings,
  type Evaluation,
  type NormalPath,
  type Path,
  type Value,
  analysisLimit,
} from "./paths.js";
import {
  blockOutcomes,
  classOutcomes,
  declarationOutcomes,
  labeledOutcomes,
  switchOutcomes,
  throwOutcomes,
  tryOutcomes,
} from "./statements.js";

export function outcomes(
  node: AnyNode,
  path: Path,
  bindings: Bindings,
  conditions: Set<string>,
  argumentValues?: readonly (Value | undefined)[],
  evaluatedArguments?: AnyNode[],
): Path[] {
  return evaluateOutcomes(node, path, bindings, conditions, argumentValues, evaluatedArguments).map(
    (current) => {
      if (current.outcome !== "normal") return current;
      const expression = unwrapExpression(node, TYPE_AND_PARENS);
      const status = httpStatus(expression, current);
      if (status !== undefined)
        return {
          ...current,
          value: {
            error: {
              id: --current.budget.remaining,
              status,
              instanceofError: isHttpErrorInstance(expression, current),
              httpError: isHttpErrorInstance(expression, current) && (current.h3Major ?? 2) >= 2,
            },
          },
        };
      if (expression?.type === "Literal")
        return { ...current, value: { literal: expression.value } };
      if (expression?.type === "Identifier") {
        const binding = current.resolveBinding(expression);
        if (binding && current.uninitialized?.has(binding)) return { ...current, outcome: "throw" };
        const error = current.bindings?.get(binding);
        return {
          ...current,
          value: error
            ? { error }
            : binding
              ? (current.promises?.get(binding) ?? current.literals?.get(binding))
              : expression.name === "undefined"
                ? { literal: undefined }
                : undefined,
        };
      }
      return current;
    },
  );
}

export function evaluateOutcomes(
  node: AnyNode,
  path: Path,
  bindings: Bindings,
  conditions: Set<string>,
  argumentValues?: readonly (Value | undefined)[],
  evaluatedArguments?: AnyNode[],
): Path[] {
  if (--path.budget.remaining < 0) throw analysisLimit;
  bindings = path.bindings ?? bindings;
  const normal: NormalPath = {
    ...path,
    value: undefined,
    bindings,
    outcome: "normal",
    label: undefined,
  };
  const evaluation: Evaluation = {
    node,
    path,
    bindings,
    conditions,
    argumentValues,
    evaluatedArguments,
    normal,
  };
  if (!node) return [normal];
  if (node.type === "ChainExpression") {
    const expression = node.expression;
    if (shortCircuitsChain(expression, normal))
      return [{ ...normal, value: { literal: undefined } }];
    return outcomes(expression, normal, bindings, conditions);
  }
  if (unwrapExpression(node, TYPE_AND_PARENS) !== node || node.type === "ExpressionStatement")
    return outcomes(node.expression, normal, bindings, conditions);
  if (node.type === "BlockStatement") return blockOutcomes(evaluation);
  if (node.type === "ThrowStatement") return throwOutcomes(evaluation);
  if (node.type === "ReturnStatement")
    return outcomes(
      node.argument,
      {
        ...normal,
        adoptingAsync: normal.asyncBody,
      },
      bindings,
      conditions,
    ).map((current) => ({
      ...current,
      outcome: current.outcome === "normal" ? "exit" : current.outcome,
      adoptingAsync: path.adoptingAsync,
    }));
  if (node.type === "BreakStatement" || node.type === "ContinueStatement")
    return [
      {
        ...path,
        outcome: node.type === "BreakStatement" ? "break" : "continue",
        label: node.label?.name,
      },
    ];
  if (node.type === "LabeledStatement") return labeledOutcomes(evaluation);
  if (node.type === "SwitchStatement") return switchOutcomes(evaluation);
  if (node.type === "VariableDeclaration") return declarationOutcomes(evaluation);
  if (node.type === "ClassDeclaration" || node.type === "ClassExpression")
    return classOutcomes(evaluation);
  if (node.type === "UpdateExpression") return updateOutcomes(evaluation);
  if (node.type === "AssignmentExpression") return assignmentOutcomes(evaluation);
  if (node.type === "LogicalExpression") return logicalOutcomes(evaluation);
  if (isLoop(node)) return loopOutcomes(node, normal, bindings, conditions);
  if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
    return conditionPaths(node.test, normal, bindings, conditions).flatMap(({ path, value }) =>
      path.outcome === "normal"
        ? outcomes(value ? node.consequent : node.alternate, path, bindings, conditions)
        : [path],
    );
  }
  if (node.type === "TryStatement") return tryOutcomes(evaluation);
  if (
    node.type === "BinaryExpression" &&
    ["===", "!==", "==", "!=", "<", "<=", ">", ">=", "instanceof"].includes(node.operator)
  )
    return comparisonOutcomes(evaluation);
  const children = childExpressions(node);
  if (children) return childOutcomes(evaluation, children);
  if (node.type === "MemberExpression") return memberOutcomes(evaluation);
  return callOutcomes(evaluation);
}

export function knownLiteral(node: AnyNode, path: Path): unknown {
  node = unwrapExpression(node, TYPE_AND_PARENS);
  return node?.type === "Identifier"
    ? path.literals?.get(path.resolveBinding(node))?.literal
    : node?.type === "Literal"
      ? node.value
      : undefined;
}

export function knownNullish(node: AnyNode, path: Path): boolean {
  node = unwrapExpression(node, TYPE_AND_PARENS);
  if (node?.type === "Literal") return node.value == null;
  if (node?.type !== "Identifier") return false;
  const binding = path.resolveBinding(node);
  return binding
    ? path.literals?.has(binding) === true && path.literals.get(binding)?.literal == null
    : node.name === "undefined";
}

function shortCircuitsChain(node: AnyNode, path: Path): boolean {
  node = unwrapExpression(node, TYPE_AND_PARENS);
  if (node.type === "MemberExpression")
    return (
      (node.optional && knownNullish(node.object, path)) || shortCircuitsChain(node.object, path)
    );
  if (node.type === "CallExpression")
    return (
      (node.optional && knownNullish(node.callee, path)) || shortCircuitsChain(node.callee, path)
    );
  return false;
}
