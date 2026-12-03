import { unwrapExpression, TYPE_AND_PARENS, type Node, type NodeOf } from "../../../../core/ast.js";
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
  type Subject,
  type Value,
  analysisLimit,
  unwrapSubject,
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

/** A node that evaluates as the expression it wraps: a statement, parentheses or type syntax. */
type Transparent = NodeOf<
  | "ExpressionStatement"
  | "ParenthesizedExpression"
  | "TSAsExpression"
  | "TSSatisfiesExpression"
  | "TSNonNullExpression"
  | "TSTypeAssertion"
>;

function isTransparent(node: Node): node is Transparent {
  return node.type === "ExpressionStatement" || unwrapExpression(node, TYPE_AND_PARENS) !== node;
}

export function outcomes(
  node: Subject | null | undefined,
  path: Path,
  bindings: Bindings,
  conditions: Set<string>,
  argumentValues?: readonly (Value | undefined)[],
  evaluatedArguments?: readonly Subject[],
): Path[] {
  return evaluateOutcomes(node, path, bindings, conditions, argumentValues, evaluatedArguments).map(
    (current) => {
      if (current.outcome !== "normal") return current;
      const expression = unwrapSubject(node);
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
  node: Subject | null | undefined,
  path: Path,
  bindings: Bindings,
  conditions: Set<string>,
  argumentValues?: readonly (Value | undefined)[],
  evaluatedArguments?: readonly Subject[],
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
  if (!node) return [normal];
  const evaluation: Evaluation = {
    node,
    path,
    bindings,
    conditions,
    argumentValues,
    evaluatedArguments,
    normal,
  };
  // The same inputs, with the node narrowed by the branch.
  const evaluationOf = <N extends Subject>(narrowed: N): Evaluation<N> => ({
    ...evaluation,
    node: narrowed,
  });
  if (node.type === "ChainExpression") {
    const expression = node.expression;
    if (shortCircuitsChain(expression, normal))
      return [{ ...normal, value: { literal: undefined } }];
    return outcomes(expression, normal, bindings, conditions);
  }
  if (node.type !== "UnknownExpression" && isTransparent(node))
    return outcomes(node.expression, normal, bindings, conditions);
  if (node.type === "BlockStatement") return blockOutcomes(evaluationOf(node));
  if (node.type === "ThrowStatement") return throwOutcomes(evaluationOf(node));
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
  if (node.type === "LabeledStatement") return labeledOutcomes(evaluationOf(node));
  if (node.type === "SwitchStatement") return switchOutcomes(evaluationOf(node));
  if (node.type === "VariableDeclaration") return declarationOutcomes(evaluationOf(node));
  if (node.type === "ClassDeclaration" || node.type === "ClassExpression")
    return classOutcomes(evaluationOf(node));
  if (node.type === "UpdateExpression") return updateOutcomes(evaluationOf(node));
  if (node.type === "AssignmentExpression") return assignmentOutcomes(evaluationOf(node));
  if (node.type === "LogicalExpression") return logicalOutcomes(evaluationOf(node));
  if (isLoop(node)) return loopOutcomes(node, normal, bindings, conditions);
  if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
    return conditionPaths(node.test, normal, bindings, conditions).flatMap(({ path, value }) =>
      path.outcome === "normal"
        ? outcomes(value ? node.consequent : node.alternate, path, bindings, conditions)
        : [path],
    );
  }
  if (node.type === "TryStatement") return tryOutcomes(evaluationOf(node));
  if (
    node.type === "BinaryExpression" &&
    ["===", "!==", "==", "!=", "<", "<=", ">", ">=", "instanceof"].includes(node.operator)
  )
    return comparisonOutcomes(evaluationOf(node));
  const children = childExpressions(node);
  if (children) return childOutcomes(evaluation, children);
  if (node.type === "MemberExpression") return memberOutcomes(evaluationOf(node));
  return callOutcomes(evaluation);
}

export function knownLiteral(node: Subject | null | undefined, path: Path): unknown {
  const expression = unwrapSubject(node);
  return expression?.type === "Identifier"
    ? path.literals?.get(path.resolveBinding(expression))?.literal
    : expression?.type === "Literal"
      ? expression.value
      : undefined;
}

export function knownNullish(node: Subject | null | undefined, path: Path): boolean {
  const expression = unwrapSubject(node);
  if (expression?.type === "Literal") return expression.value == null;
  if (expression?.type !== "Identifier") return false;
  const binding = path.resolveBinding(expression);
  return binding
    ? path.literals?.has(binding) === true && path.literals.get(binding)?.literal == null
    : expression.name === "undefined";
}

function shortCircuitsChain(node: Node, path: Path): boolean {
  const expression = unwrapExpression(node, TYPE_AND_PARENS);
  if (expression.type === "MemberExpression")
    return (
      (expression.optional && knownNullish(expression.object, path)) ||
      shortCircuitsChain(expression.object, path)
    );
  if (expression.type === "CallExpression")
    return (
      (expression.optional && knownNullish(expression.callee, path)) ||
      shortCircuitsChain(expression.callee, path)
    );
  return false;
}
