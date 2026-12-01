import type { RuleContext } from "../../../../core/index.js";
import {
  AnyNode,
  createRule,
  nearestFunctionOrProgram,
  report,
  walkScriptLocal,
} from "./shared.js";

const DATA_COMPOSABLES = new Set(["useFetch", "useAsyncData"]);
const WRAPPER_NAME = /^use[A-Z]\w*$/;

export const noAwaitInsideCustomWrapper = createRule({
  meta: {
    id: "nuxt/fetch/no-await-inside-custom-wrapper",
    title: "Do not await inside custom useFetch/useAsyncData wrappers",
    category: "fetching",
    severity: "error",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-fetch#usage",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    return {
      AwaitExpression(node: AnyNode) {
        const wrapper = nearestFunctionOrProgram(node);
        if (!WRAPPER_NAME.test(functionName(wrapper) ?? "")) return;
        if (!awaitsDataComposable(ctx, node.argument, wrapper)) return;
        report(
          ctx,
          node,
          "nuxt/fetch/no-await-inside-custom-wrapper",
          "error",
          "fetching",
          "Custom wrappers around useFetch/useAsyncData should return the composable directly. Awaiting inside the wrapper can break Nuxt async context behavior.",
          "Return the useFetch/useAsyncData promise directly from the custom wrapper.",
        );
      },
    };
  },
});

function functionName(fn: AnyNode): string | null {
  if (fn?.type === "FunctionDeclaration") return fn.id?.name ?? null;
  if (fn?.type !== "FunctionExpression" && fn?.type !== "ArrowFunctionExpression") return null;
  const parent = fn.__doctorParent;
  if (parent?.type === "VariableDeclarator" && parent.init === fn)
    return parent.id?.type === "Identifier" ? parent.id.name : null;
  return fn.id?.name ?? null;
}

function isDataComposableCall(ctx: RuleContext, node: AnyNode) {
  return DATA_COMPOSABLES.has(ctx.helpers.getCalleeName(node) ?? "");
}

// A binding only stands for the composable when it is the wrapper's one const with that name.
function awaitsDataComposable(ctx: RuleContext, argument: AnyNode, wrapper: AnyNode) {
  if (isDataComposableCall(ctx, argument)) return true;
  if (argument?.type !== "Identifier") return false;
  if (
    wrapper.params?.some(
      (param: AnyNode) => param.type === "Identifier" && param.name === argument.name,
    )
  )
    return false;
  const declarators: AnyNode[] = [];
  walkScriptLocal(wrapper.body, (current) => {
    if (
      current.type === "VariableDeclarator" &&
      current.id?.type === "Identifier" &&
      current.id.name === argument.name &&
      nearestFunctionOrProgram(current) === wrapper
    )
      declarators.push(current);
  });
  const [declarator] = declarators;
  return (
    declarators.length === 1 &&
    declarator.__doctorParent?.kind === "const" &&
    isDataComposableCall(ctx, declarator.init)
  );
}
