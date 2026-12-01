import {
  AnyNode,
  BROWSER_GLOBALS,
  createRule,
  isNitroServerFile,
  isObjectPropertyKey,
  report,
} from "./shared.js";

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
        if (
          ctx.helpers.isTypeOnlyContext(node) ||
          ctx.helpers.isTypeofOperand(node) ||
          isObjectPropertyKey(node) ||
          ctx.helpers.hasLocalBinding(node) ||
          isGuardedByTypeof(node, ctx.helpers.hasLocalBinding)
        )
          return;
        report(
          ctx,
          node,
          "nitro/server/no-browser-api",
          "error",
          "server",
          `${node.name} is not available in Nitro server runtime.`,
          "Use request/event data, server utilities, or move browser work to app client code.",
        );
      },
    };
  },
});

function isGuardedByTypeof(node: AnyNode, hasLocalBinding: (node: AnyNode) => boolean) {
  const provesDefined = (test: AnyNode, truthy: boolean): boolean => {
    if (test?.type === "UnaryExpression" && test.operator === "!")
      return provesDefined(test.argument, !truthy);
    if (test?.type === "LogicalExpression") {
      if (test.operator !== "&&" && test.operator !== "||") return false;
      const left = provesDefined(test.left, truthy);
      const right = provesDefined(test.right, truthy);
      return (test.operator === "&&") === truthy ? left || right : left && right;
    }
    if (test?.type !== "BinaryExpression") return false;
    if (!(truthy ? ["!=", "!=="] : ["==", "==="]).includes(test.operator)) return false;
    const [operand, kind] =
      test.left?.type === "UnaryExpression" ? [test.left, test.right] : [test.right, test.left];
    return (
      operand?.type === "UnaryExpression" &&
      operand.operator === "typeof" &&
      operand.argument?.type === "Identifier" &&
      operand.argument.name === node.name &&
      !hasLocalBinding(operand.argument) &&
      kind?.type === "Literal" &&
      kind.value === "undefined"
    );
  };

  for (
    let child = node, parent = child.__doctorParent;
    parent;
    child = parent, parent = child.__doctorParent
  ) {
    if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
      if (parent.consequent === child && provesDefined(parent.test, true)) return true;
      if (parent.alternate === child && provesDefined(parent.test, false)) return true;
    } else if (parent.type === "LogicalExpression" && parent.right === child) {
      if (parent.operator === "&&" && provesDefined(parent.left, true)) return true;
      if (parent.operator === "||" && provesDefined(parent.left, false)) return true;
    }
  }
  return false;
}
