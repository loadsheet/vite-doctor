import {
  dataFactoryExport,
  inNuxtDataFactoryScan,
  isKeyedComposableRegistered,
} from "./data-factory-registration.js";
import { createRule, isRuntimeAppFile, report, type AnyNode } from "./shared.js";

export const createUseFetchMustBeExportedInScannedDir = createRule({
  meta: {
    id: "nuxt/fetch/create-usefetch-must-be-exported-in-scanned-dir",
    title: "Export data factories from scanned composable directories",
    category: "fetching",
    severity: "error",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/create-use-fetch#usage",
    requires: { script: true, nuxt: true },
    prefilter: { names: ["createUseFetch", "createUseAsyncData"] },
  },
  create(ctx) {
    const scanned = inNuxtDataFactoryScan(ctx);
    if (scanned !== true && !isRuntimeAppFile(ctx)) return;
    const visit = (node: AnyNode) => {
      const name = ctx.helpers.getCalleeName(node);
      if (name !== "createUseFetch" && name !== "createUseAsyncData") return;
      const { name: composable, exported } = dataFactoryExport(node);
      if (
        exported &&
        (scanned !== false || (composable && isKeyedComposableRegistered(ctx, composable)))
      )
        return;
      report(
        ctx,
        node,
        "nuxt/fetch/create-usefetch-must-be-exported-in-scanned-dir",
        "error",
        "fetching",
        "Nuxt's compiler registers data factories exported from its composables scan.",
        "Export the factory from a scanned composables file or register the export in optimization.keyedComposables.",
      );
    };
    return { CallExpression: visit, NewExpression: visit };
  },
});
