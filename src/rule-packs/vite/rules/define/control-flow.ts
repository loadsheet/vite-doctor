import type { Expression, Node, Statement } from "oxc-parser";
import { isNode, type NodeOf } from "../../../../core/ast.js";

type NodeInput = Node | null | undefined;
type ReturnVisitor = (value: Expression) => void;

export function staticBoolean(node: NodeInput): boolean | undefined {
  if (node?.type === "Literal") return Boolean(node.value);
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return Boolean(node.quasis[0].value.cooked);
  if (isDefinitelyNonNullish(node)) return true;
  if (node?.type === "UnaryExpression" && node.operator === "!") {
    const value = staticBoolean(node.argument);
    if (value !== undefined) return !value;
  }
}

export function isDefinitelyNonNullish(node: NodeInput): boolean {
  switch (node?.type) {
    case "ObjectExpression":
    case "ArrayExpression":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "ClassExpression":
      return true;
    case "TemplateLiteral":
      return node.expressions.length === 0;
    default:
      return false;
  }
}

function isFunctionLike(node: Node): boolean {
  return (
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration"
  );
}

/** The nodes directly below `node`, in property order; `parent` links are not children. */
export function childNodes(node: Node): Node[] {
  const children: Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) children.push(child);
    } else if (isNode(value)) children.push(value);
  }
  return children;
}

/** The body of a `while`, `do` or `for` loop whose test is `true` or missing. */
function endlessLoopBody(node: Node): Statement | undefined {
  if (
    node.type !== "WhileStatement" &&
    node.type !== "ForStatement" &&
    node.type !== "DoWhileStatement"
  )
    return undefined;
  const endless = node.test ? node.test.type === "Literal" && node.test.value === true : true;
  return endless ? node.body : undefined;
}

/** A `while` or `for` loop whose test is a falsy literal: its body never runs. */
function isNeverRunLoop(node: Node): boolean {
  return (
    (node.type === "WhileStatement" || node.type === "ForStatement") &&
    node.test?.type === "Literal" &&
    !node.test.value
  );
}

/**
 * Calls `visit` with every returned expression and `onUndefined` with every bare `return` under
 * `node`, skipping nested functions. Returns whether `node` always ends in `return`, `throw`,
 * `break` or `continue`.
 */
export function visitReturnValues(
  node: NodeInput,
  visit: ReturnVisitor,
  onUndefined: () => void = () => {},
  labels: string[] = [],
): boolean {
  if (!node || isFunctionLike(node)) return false;
  if (node.type === "ReturnStatement") {
    if (node.argument) visit(node.argument);
    else onUndefined();
    return true;
  }
  if (
    node.type === "ThrowStatement" ||
    node.type === "BreakStatement" ||
    node.type === "ContinueStatement"
  )
    return true;
  if (node.type === "BlockStatement") return visitStatementList(node.body, visit, onUndefined);
  if (node.type === "TryStatement") {
    const finalReturns: Expression[] = [];
    const final = { undefined: false };
    const finalTerminates = visitReturnValues(
      node.finalizer,
      (value) => finalReturns.push(value),
      () => {
        final.undefined = true;
      },
    );
    if (finalTerminates) {
      finalReturns.forEach(visit);
      if (final.undefined) onUndefined();
      return true;
    }
    const bodyTerminates = visitReturnValues(node.block, visit, onUndefined);
    const catchTerminates = node.handler
      ? visitReturnValues(node.handler.body, visit, onUndefined)
      : true;
    finalReturns.forEach(visit);
    if (final.undefined) onUndefined();
    return bodyTerminates && catchTerminates;
  }
  if (isNeverRunLoop(node)) return false;
  const loopBody = endlessLoopBody(node);
  if (loopBody) {
    visitReturnValues(loopBody, visit, onUndefined);
    return !hasExitingBreak(loopBody, new Set(labels));
  }
  if (node.type === "LabeledStatement") {
    const terminates = visitReturnValues(node.body, visit, onUndefined, [
      ...labels,
      node.label.name,
    ]);
    return terminates && !hasExitingBreak(node.body, new Set([node.label.name]), false);
  }
  if (node.type === "SwitchStatement") return visitSwitch(node, visit, onUndefined);
  if (node.type === "IfStatement") {
    const condition = staticBoolean(node.test);
    if (condition !== undefined)
      return visitReturnValues(condition ? node.consequent : node.alternate, visit, onUndefined);
    const consequent = visitReturnValues(node.consequent, visit, onUndefined);
    const alternate = visitReturnValues(node.alternate, visit, onUndefined);
    return consequent && alternate;
  }
  for (const child of childNodes(node)) visitReturnValues(child, visit, onUndefined);
  return false;
}

function visitStatementList(
  statements: readonly Statement[],
  visit: ReturnVisitor,
  onUndefined: () => void,
): boolean {
  for (const statement of statements) {
    if (visitReturnValues(statement, visit, onUndefined)) return true;
  }
  return false;
}

function visitSwitch(
  node: NodeOf<"SwitchStatement">,
  visit: ReturnVisitor,
  onUndefined: () => void,
): boolean {
  const { discriminant, cases } = node;
  if (
    discriminant.type === "Literal" &&
    cases.every((branch) => branch.test === null || branch.test.type === "Literal")
  ) {
    let index = cases.findIndex(
      (branch) => branch.test?.type === "Literal" && branch.test.value === discriminant.value,
    );
    if (index < 0) index = cases.findIndex((branch) => branch.test === null);
    if (index < 0) return false;
    const statements = cases.slice(index).flatMap((branch) => branch.consequent);
    const terminates = visitStatementList(statements, visit, onUndefined);
    return terminates && !hasExitingBreakInList(statements, new Set(), true);
  }
  let nextTerminates = false;
  let allTerminate = true;
  for (const branch of cases.toReversed()) {
    const terminates = visitStatementList(branch.consequent, visit, onUndefined);
    nextTerminates =
      !hasExitingBreakInList(branch.consequent, new Set(), true) && (terminates || nextTerminates);
    allTerminate &&= nextTerminates;
  }
  return cases.some((branch) => branch.test === null) && allTerminate;
}

function hasExitingBreakInList(
  statements: readonly Statement[],
  labels: Set<string>,
  unlabeled: boolean,
): boolean {
  for (const statement of statements) {
    if (hasExitingBreak(statement, labels, unlabeled)) return true;
    if (visitReturnValues(statement, () => {})) break;
  }
  return false;
}

function hasExitingBreak(node: NodeInput, labels: Set<string>, unlabeled = true): boolean {
  if (!node || isFunctionLike(node)) return false;
  if (node.type === "BreakStatement") return node.label ? labels.has(node.label.name) : unlabeled;
  if (node.type === "TryStatement") {
    if (hasExitingBreak(node.finalizer, labels, unlabeled)) return true;
    if (visitReturnValues(node.finalizer, () => {})) return false;
    return (
      hasExitingBreak(node.block, labels, unlabeled) ||
      hasExitingBreak(node.handler?.body, labels, unlabeled)
    );
  }
  if (node.type === "IfStatement" && node.test.type === "Literal")
    return hasExitingBreak(node.test.value ? node.consequent : node.alternate, labels, unlabeled);
  if (isNeverRunLoop(node)) return false;
  if (node.type === "BlockStatement") return hasExitingBreakInList(node.body, labels, unlabeled);
  if (
    node.type === "WhileStatement" ||
    node.type === "ForStatement" ||
    node.type === "DoWhileStatement" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement" ||
    node.type === "SwitchStatement"
  )
    unlabeled = false;
  return childNodes(node).some((child) => hasExitingBreak(child, labels, unlabeled));
}
