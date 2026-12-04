import {
  dataFactoryExport,
  hasRuntimeImporter,
  isKeyedComposableRegistered,
  nuxtDataCallBinding,
  nuxtDataFactoryScan,
  supportsNuxtDataFactories,
} from "./data-factory-registration.js";
import { createRule, report } from "./shared.js";
import type { CallExpression, NewExpression } from "oxc-parser";

export const keyedComposableRegistrationRequired = createRule({
  meta: {
    id: "nuxt/fetch/keyed-composable-registration-required",
    title: "Register custom keyed data composables",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/create-use-fetch#usage",
    cacheScope: "none",
    requires: { script: true, nuxt: true, crossFile: true },
    prefilter: { names: ["createUseFetch", "createUseAsyncData"] },
  },
  async create(ctx) {
    const scanned = nuxtDataFactoryScan(ctx);
    if (scanned === "ignored" && !(await hasRuntimeImporter(ctx))) return;
    const visit = (node: CallExpression | NewExpression) => {
      const name = ctx.helpers.getCalleeName(node);
      if (name !== "createUseFetch" && name !== "createUseAsyncData") return;
      const { name: composable, exported } = dataFactoryExport(node);
      if (composable && isKeyedComposableRegistered(ctx, composable)) return;
      if (
        exported &&
        (scanned === true || scanned === undefined) &&
        (ctx.project.nuxt?.autoImportsAuthoritative ||
          supportsNuxtDataFactories(ctx) ||
          ctx.helpers.hasLocalBinding(node.callee)) &&
        nuxtDataCallBinding(ctx, node, name) !== false
      )
        return;
      report(
        ctx,
        node,
        "nuxt/fetch/keyed-composable-registration-required",
        "warn",
        "fetching",
        "Custom data factory composables should be registered for key injection.",
        "Add the composable name to Nuxt keyed composables configuration when it is not auto-detected.",
      );
    };
    return { CallExpression: visit, NewExpression: visit };
  },
});
