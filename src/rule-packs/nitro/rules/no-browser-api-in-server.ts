import { memberName } from "./nitro-handlers.js";
import {
  BROWSER_GLOBALS,
  createRule,
  isNitroServerFile,
  isObjectPropertyKey,
  report,
} from "./shared.js";
import { parentOf, unwrapExpression, PARENS, type Node, type NodeOf } from "../../../core/ast.js";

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
      Identifier(node) {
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
        const isSameGlobal = (identifier: Node | null | undefined) =>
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

function outerParentheses(node: Node): Node {
  for (
    let parent = parentOf(node);
    parent?.type === "ParenthesizedExpression";
    parent = parentOf(node)
  )
    node = parent;
  return node;
}

/** The expression inside a parenthesis or type wrapper, which leaves an optional chain going. */
function wrappedExpression(node: Node): Node | undefined {
  switch (node.type) {
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSInstantiationExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
    case "TSTypeAssertion":
      return node.expression;
    default:
      return undefined;
  }
}

function hasOptionalContinuation(access: Node): boolean {
  const expression = outerParentheses(access);
  const first = parentOf(expression);
  if (!first || !continuesChain(first, expression) || !first.optional) return false;

  let chainEnded = false;
  for (
    let node: Node = first, parent = parentOf(node);
    parent;
    node = parent, parent = parentOf(node)
  ) {
    if (continuesChain(parent, node)) {
      if (chainEnded && !parent.optional) return false;
      chainEnded = false;
    } else if (parent.type === "ChainExpression" && parent.expression === node) {
      chainEnded = true;
    } else if (
      (parent.type === "NewExpression" && parent.callee === node) ||
      (parent.type === "TaggedTemplateExpression" && parent.tag === node)
    ) {
      return false;
    } else if (wrappedExpression(parent) !== node) {
      break;
    }
  }
  return true;
}

function continuesChain(
  operation: Node,
  value: Node,
): operation is NodeOf<"MemberExpression" | "CallExpression"> {
  return (
    (operation.type === "MemberExpression" && operation.object === value) ||
    (operation.type === "CallExpression" && operation.callee === value)
  );
}

function testsMemberPresence(
  test: Node,
  member: string,
  isSameGlobal: (node: Node) => boolean,
): boolean {
  if (test.type !== "BinaryExpression" || test.operator !== "in") return false;
  const key = unwrapExpression(test.left, PARENS);
  return (
    key.type === "Literal" &&
    key.value === member &&
    isSameGlobal(unwrapExpression(test.right, PARENS))
  );
}

function provesDefined(
  test: Node,
  truthy: boolean,
  isSameGlobal: (node: Node) => boolean,
): boolean {
  if (test.type !== "BinaryExpression") return false;
  if (!(truthy ? ["!=", "!=="] : ["==", "==="]).includes(test.operator)) return false;
  const left = unwrapExpression(test.left, PARENS);
  const right = unwrapExpression(test.right, PARENS);
  const [operand, kind] = left.type === "UnaryExpression" ? [left, right] : [right, left];
  return (
    operand.type === "UnaryExpression" &&
    operand.operator === "typeof" &&
    isSameGlobal(unwrapExpression(operand.argument, PARENS)) &&
    kind.type === "Literal" &&
    kind.value === "undefined"
  );
}

function hasEnclosingGuard(node: Node, proves: (test: Node, truthy: boolean) => boolean) {
  const implies = (expression: Node, truthy: boolean): boolean => {
    const test = unwrapExpression(expression, PARENS);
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
    let child: Node = node, parent = parentOf(child);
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
