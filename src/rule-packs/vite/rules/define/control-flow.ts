import type { AnyNode } from "../shared.js";

export function staticBoolean(node: AnyNode): boolean | undefined {
  if (node?.type === "Literal") return Boolean(node.value);
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return Boolean(node.quasis[0].value.cooked);
  if (isDefinitelyNonNullish(node)) return true;
  if (node?.type === "UnaryExpression" && node.operator === "!") {
    const value = staticBoolean(node.argument);
    if (value !== undefined) return !value;
  }
}

export function isDefinitelyNonNullish(node: AnyNode): boolean {
  return (
    [
      "ObjectExpression",
      "ArrayExpression",
      "FunctionExpression",
      "ArrowFunctionExpression",
      "ClassExpression",
    ].includes(node?.type) ||
    (node?.type === "TemplateLiteral" && node.expressions.length === 0)
  );
}

export function visitReturnValues(
  node: AnyNode,
  visit: (value: AnyNode) => void,
  onUndefined: () => void = () => {},
  labels: string[] = [],
): boolean {
  if (!node || typeof node !== "object") return false;
  if (["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node.type))
    return false;
  if (node.type === "ReturnStatement") {
    if (node.argument) visit(node.argument);
    else onUndefined();
    return true;
  }
  if (["ThrowStatement", "BreakStatement", "ContinueStatement"].includes(node.type)) return true;
  if (node.type === "BlockStatement") {
    for (const statement of node.body) {
      if (visitReturnValues(statement, visit, onUndefined)) return true;
    }
    return false;
  }
  if (node.type === "TryStatement") {
    const finalReturns: AnyNode[] = [];
    let finalUndefined = false;
    const finalTerminates = visitReturnValues(
      node.finalizer,
      (value) => finalReturns.push(value),
      () => {
        finalUndefined = true;
      },
    );
    if (finalTerminates) {
      finalReturns.forEach(visit);
      if (finalUndefined) onUndefined();
      return true;
    }
    const bodyTerminates = visitReturnValues(node.block, visit, onUndefined);
    const catchTerminates = node.handler
      ? visitReturnValues(node.handler.body, visit, onUndefined)
      : true;
    finalReturns.forEach(visit);
    if (finalUndefined) onUndefined();
    return bodyTerminates && catchTerminates;
  }
  if (
    ["WhileStatement", "ForStatement"].includes(node.type) &&
    node.test?.type === "Literal" &&
    !node.test.value
  )
    return false;
  if (
    ["WhileStatement", "ForStatement", "DoWhileStatement"].includes(node.type) &&
    ((node.test?.type === "Literal" && node.test.value === true) ||
      (node.type === "ForStatement" && !node.test))
  ) {
    visitReturnValues(node.body, visit, onUndefined);
    return !hasExitingBreak(node.body, new Set(labels));
  }
  if (node.type === "LabeledStatement") {
    const terminates = visitReturnValues(node.body, visit, onUndefined, [
      ...labels,
      node.label.name,
    ]);
    return terminates && !hasExitingBreak(node.body, new Set([node.label.name]), false);
  }
  if (node.type === "SwitchStatement") {
    if (
      node.discriminant.type === "Literal" &&
      node.cases.every((branch: AnyNode) => branch.test === null || branch.test.type === "Literal")
    ) {
      let index = node.cases.findIndex(
        (branch: AnyNode) => branch.test?.value === node.discriminant.value && branch.test !== null,
      );
      if (index < 0) index = node.cases.findIndex((branch: AnyNode) => branch.test === null);
      if (index < 0) return false;
      const body = {
        type: "BlockStatement",
        body: node.cases.slice(index).flatMap((branch: AnyNode) => branch.consequent),
      };
      const terminates = visitReturnValues(body, visit, onUndefined);
      return terminates && !hasExitingBreak(body, new Set());
    }
    let nextTerminates = false;
    let allTerminate = true;
    for (const branch of [...node.cases].reverse()) {
      const body = { type: "BlockStatement", body: branch.consequent };
      const terminates = visitReturnValues(body, visit, onUndefined);
      nextTerminates = !hasExitingBreak(body, new Set()) && (terminates || nextTerminates);
      allTerminate &&= nextTerminates;
    }
    return node.cases.some((branch: AnyNode) => branch.test === null) && allTerminate;
  }
  if (node.type === "IfStatement") {
    const condition = staticBoolean(node.test);
    if (condition !== undefined)
      return visitReturnValues(condition ? node.consequent : node.alternate, visit, onUndefined);
    const consequent = visitReturnValues(node.consequent, visit, onUndefined);
    const alternate = visitReturnValues(node.alternate, visit, onUndefined);
    return consequent && alternate;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    if (Array.isArray(value))
      value.forEach((child) => visitReturnValues(child, visit, onUndefined));
    else if (value && typeof value === "object") visitReturnValues(value, visit, onUndefined);
  }
  return false;
}

function hasExitingBreak(node: AnyNode, labels: Set<string>, unlabeled = true): boolean {
  if (!node || typeof node !== "object") return false;
  if (["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node.type))
    return false;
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
  if (
    ["WhileStatement", "ForStatement"].includes(node.type) &&
    node.test?.type === "Literal" &&
    !node.test.value
  )
    return false;
  if (node.type === "BlockStatement") {
    for (const statement of node.body) {
      if (hasExitingBreak(statement, labels, unlabeled)) return true;
      if (visitReturnValues(statement, () => {})) break;
    }
    return false;
  }
  if (
    [
      "WhileStatement",
      "ForStatement",
      "DoWhileStatement",
      "ForInStatement",
      "ForOfStatement",
      "SwitchStatement",
    ].includes(node.type)
  )
    unlabeled = false;
  return Object.entries(node).some(
    ([key, value]) =>
      key !== "parent" &&
      (Array.isArray(value)
        ? value.some((child) => hasExitingBreak(child, labels, unlabeled))
        : hasExitingBreak(value, labels, unlabeled)),
  );
}
