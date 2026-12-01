import { relative } from "pathe";
import {
  AnyNode,
  BROWSER_GLOBALS,
  createRule,
  rendersOnServer,
  replacementForBrowserGlobal,
  report,
} from "./shared.js";
import { createNuxtRuntimeEvidence } from "./evidence.js";
import { requiresNuxtCaller } from "./browser-global-callers.js";

export const noBrowserGlobalInUniversalCode = createRule({
  meta: {
    id: "nuxt/hydration/no-browser-global-in-universal-code",
    title: "Avoid browser globals in universal code",
    category: "hydration",
    severity: "error",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/guide/best-practices/hydration#browser-only-apis-in-server-context",
    reportScope: "project",
    cacheScope: "none",
    requires: { script: true, nuxt: true, crossFile: true },
  },
  async create(ctx) {
    if (!rendersOnServer(ctx)) return;
    const graph = requiresNuxtCaller(ctx) ? await ctx.inventory.importGraph() : undefined;
    const evidence = createNuxtRuntimeEvidence(ctx, graph);
    return {
      Identifier(node: AnyNode) {
        if (!BROWSER_GLOBALS.has(node.name)) return;
        if (!evidence.isActionableUniversalBrowserGlobal(node)) return;
        const caller = evidence.universalBrowserGlobalCaller(node);
        report(
          ctx,
          node,
          "nuxt/hydration/no-browser-global-in-universal-code",
          evidence.universalBrowserGlobalSeverity(node),
          "hydration",
          caller
            ? `${node.name} is browser-only, and ${relative(ctx.project.root, caller.file)}:${caller.line} calls ${caller.callee}() while Nuxt renders on the server.`
            : `${node.name} is browser-only and this file can run during SSR.`,
          replacementForBrowserGlobal(node.name),
          undefined,
          caller
            ? [caller, ...(caller.via ?? [])].map((site) => ({
                file: site.file,
                range: site.range,
                message: `SSR call to ${site.callee}()`,
              }))
            : undefined,
        );
      },
    };
  },
});
