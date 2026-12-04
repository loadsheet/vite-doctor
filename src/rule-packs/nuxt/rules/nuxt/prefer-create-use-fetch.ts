import { getAsyncDataCall } from "./async-data.js";
import { exportedFunctions } from "./composable-analysis.js";
import {
  nuxtDataFactoryScan,
  nuxtDataCallBinding,
  supportsNuxtDataFactories,
} from "./data-factory-registration.js";
import { createRule, nearestFunctionOrProgram, report } from "./shared.js";
import { parentOf, type FunctionNode, type Node } from "../../../../core/ast.js";
import type { CallExpression, Program } from "oxc-parser";

export const preferCreateUseFetch = createRule({
  meta: {
    id: "nuxt/fetch/prefer-create-use-fetch",
    title: "Prefer Nuxt data factories for custom data composables",
    category: "fetching",
    severity: "info",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/create-use-fetch#usage",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["useFetch", "useAsyncData"] },
  },
  create(ctx) {
    if (!supportsNuxtDataFactories(ctx) || nuxtDataFactoryScan(ctx) !== true) return;
    const composables = new Set<Node>();
    return {
      Program(program) {
        for (const { name, fn } of exportedFunctions(program)) {
          if (/^use[A-Z]/.test(name)) composables.add(fn);
        }
      },
      CallExpression(node) {
        const name = ctx.helpers.getCalleeName(node);
        if (name !== "useFetch" && name !== "useAsyncData") return;
        const fn = nearestFunctionOrProgram(node);
        if (!fn || !composables.has(fn) || !nuxtDataCallBinding(ctx, node, name)) return;
        const call = getAsyncDataCall(ctx, node);
        if (!call) return;
        const keyGetter =
          name === "useAsyncData" &&
          (node.arguments.length >= 3 ||
            ["ArrowFunctionExpression", "FunctionExpression"].includes(
              node.arguments.at(1)?.type ?? "",
            ));
        const opaqueOptions = name === "useFetch" && mayHideFetchKey(node.arguments.at(1));
        if ((call.hasExplicitKey || keyGetter || opaqueOptions) && !returnsCallResult(fn, node))
          return;
        const factory = name === "useFetch" ? "createUseFetch" : "createUseAsyncData";
        report(
          ctx,
          node,
          "nuxt/fetch/prefer-create-use-fetch",
          "info",
          "fetching",
          `Nuxt's compiler can inject keys for ${factory}() exports from this composables directory.`,
          `Use ${factory}() if the exported composable can expose the factory's return value directly.`,
        );
      },
    };
  },
});

function mayHideFetchKey(options: Node | undefined): boolean {
  return (
    !!options &&
    (options.type !== "ObjectExpression" ||
      options.properties.some((property) => property.type === "SpreadElement" || property.computed))
  );
}

function returnsCallResult(fn: FunctionNode | Program, node: CallExpression): boolean {
  const expression = parentOf(node)?.type === "AwaitExpression" ? parentOf(node) : node;
  return fn.body === expression || parentOf(expression)?.type === "ReturnStatement";
}
