import { createRule } from "../../../../core/index.js";
import { SharedKeyAnalysis } from "./no-ssr-refetch-of-shared-key/analysis.js";

export const noSsrRefetchOfSharedKey = createRule({
  meta: {
    // A literal, so the docs site can read the rule id from this file.
    id: "nuxt/fetch/no-ssr-refetch-of-shared-key",
    title: "Share data fetched by several callers in one server render",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-async-data#params",
    execution: "workspace",
    cacheScope: "none",
    requires: { nuxt: true, crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast", "graph"],
    cost: "medium",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        const nuxt = ctx.project.nuxt;
        if (!nuxt || nuxt.ssr === false) return;
        await new SharedKeyAnalysis(ctx, nuxt).run();
      },
    };
  },
});
