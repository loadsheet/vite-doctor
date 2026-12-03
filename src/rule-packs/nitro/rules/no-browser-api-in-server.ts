import { memberName } from "./nitro-handlers.js";
import {
  AnyNode,
  BROWSER_GLOBALS,
  createRule,
  isNitroServerFile,
  isObjectPropertyKey,
  report,
} from "./shared.js";
import { parentOf } from "../../../core/ast.js";

export const noBrowserApiInServer = createRule({
  meta: {
    id: "nitro/server/no-browser-api",
    title: "Do not use browser APIs in Nitro server files",
    description: "Browser globals are unavailable in Nitro server runtime.",
    why: "Nitro code can run in Node, edge, or worker runtimes where browser APIs such as window, document, and localStorage do not exist.",
    recommendedReplacement:
      "Use request/event data, server utilities, or move browser work to app client code.",
    category: "server",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nitro.build/guide/routing#request-handler",
    requires: { script: true, nitro: true },
    prefilter: { names: [...BROWSER_GLOBALS] },
  },
  create(ctx) {
    if (!isNitroServerFile(ctx)) return;
    return {
      Identifier(node: AnyNode) {
        if (!BROWSER_GLOBALS.has(node.name)) return;
        const expression = outerParentheses(node);
        const parent = parentOf(expression);
        const navigatorAccess =
          node.name === "navigator" &&
          parent?.type === "MemberExpression" &&
          parent.object === expression
            ? parent
            : undefined;
        const member = memberName(navigatorAccess);
        if (
          ctx.helpers.isTypeOnlyContext(node) ||
          ctx.helpers.isTypeofOperand(expression) ||
          isObjectPropertyKey(node) ||
          ctx.helpers.hasLocalBinding(node)
        )
          return;
        const isSameGlobal = (identifier: AnyNode) =>
          identifier?.type === "Identifier" &&
          identifier.name === node.name &&
          !ctx.helpers.hasLocalBinding(identifier);
        if (
          hasEnclosingGuard(node, (test, truthy) => provesDefined(test, truthy, isSameGlobal)) &&
          (!navigatorAccess ||
            member === "userAgent" ||
            hasOptionalContinuation(navigatorAccess) ||
            (member !== undefined &&
              hasEnclosingGuard(
                node,
                (test, truthy) => truthy && testsMemberPresence(test, member, isSameGlobal),
              )))
        )
          return;
        report(
          ctx,
          node,
          "nitro/server/no-browser-api",
          "error",
          "server",
          navigatorAccess && member !== "userAgent"
            ? "This navigator member is not guaranteed to be available in Nitro server runtime."
            : `${node.name} is not available in Nitro server runtime.`,
          "Use request/event data, server utilities, or move browser work to app client code.",
        );
      },
    };
  },
});

function outerParentheses(node: AnyNode): AnyNode {
  while (node.__doctorParent?.type === "ParenthesizedExpression") node = node.__doctorParent;
  return node;
}

function unwrapParentheses(node: AnyNode): AnyNode {
  while (node?.type === "ParenthesizedExpression") node = node.expression;
  return node;
}

function hasOptionalContinuation(access: AnyNode): boolean {
  const expression = outerParentheses(access);
  const first = parentOf(expression);
  if (first?.optional !== true || !continuesChain(first, expression)) return false;

  let chainEnded = false;
  for (let node = first, parent = parentOf(node); parent; node = parent, parent = parentOf(node)) {
    if (continuesChain(parent, node)) {
      if (chainEnded && parent.optional !== true) return false;
      chainEnded = false;
    } else if (parent.expression === node && parent.type === "ChainExpression") {
      chainEnded = true;
    } else if (
      (parent.type === "NewExpression" && parent.callee === node) ||
      (parent.type === "TaggedTemplateExpression" && parent.tag === node)
    ) {
      return false;
    } else if (
      parent.expression !== node ||
      ![
        "ParenthesizedExpression",
        "TSAsExpression",
        "TSInstantiationExpression",
        "TSNonNullExpression",
        "TSSatisfiesExpression",
        "TSTypeAssertion",
      ].includes(parent.type)
    ) {
      break;
    }
  }
  return true;
}

function continuesChain(operation: AnyNode, value: AnyNode): boolean {
  return (
    (operation.type === "MemberExpression" && operation.object === value) ||
    (operation.type === "CallExpression" && operation.callee === value)
  );
}

function testsMemberPresence(
  test: AnyNode,
  member: string,
  isSameGlobal: (node: AnyNode) => boolean,
): boolean {
  if (test.type !== "BinaryExpression" || test.operator !== "in") return false;
  const key = unwrapParentheses(test.left);
  return (
    key?.type === "Literal" && key.value === member && isSameGlobal(unwrapParentheses(test.right))
  );
}

function provesDefined(
  test: AnyNode,
  truthy: boolean,
  isSameGlobal: (node: AnyNode) => boolean,
): boolean {
  if (test.type !== "BinaryExpression") return false;
  if (!(truthy ? ["!=", "!=="] : ["==", "==="]).includes(test.operator)) return false;
  const left = unwrapParentheses(test.left);
  const right = unwrapParentheses(test.right);
  const [operand, kind] = left?.type === "UnaryExpression" ? [left, right] : [right, left];
  return (
    operand?.type === "UnaryExpression" &&
    operand.operator === "typeof" &&
    isSameGlobal(unwrapParentheses(operand.argument)) &&
    kind?.type === "Literal" &&
    kind.value === "undefined"
  );
}

function hasEnclosingGuard(node: AnyNode, proves: (test: AnyNode, truthy: boolean) => boolean) {
  const implies = (test: AnyNode, truthy: boolean): boolean => {
    test = unwrapParentheses(test);
    if (!test) return false;
    if (test.type === "UnaryExpression" && test.operator === "!")
      return implies(test.argument, !truthy);
    if (test.type === "LogicalExpression") {
      if (test.operator !== "&&" && test.operator !== "||") return false;
      const left = implies(test.left, truthy);
      const right = implies(test.right, truthy);
      return (test.operator === "&&") === truthy ? left || right : left && right;
    }
    return proves(test, truthy);
  };

  for (
    let child = node, parent = parentOf(child);
    parent;
    child = parent, parent = parentOf(child)
  ) {
    if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
      if (parent.consequent === child && implies(parent.test, true)) return true;
      if (parent.alternate === child && implies(parent.test, false)) return true;
    } else if (parent.type === "LogicalExpression" && parent.right === child) {
      if (parent.operator === "&&" && implies(parent.left, true)) return true;
      if (parent.operator === "||" && implies(parent.left, false)) return true;
    }
  }
  return false;
}
