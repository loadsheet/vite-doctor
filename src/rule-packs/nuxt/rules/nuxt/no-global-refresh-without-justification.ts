import { AnyNode, createRule, nearestFunctionOrProgram, report } from "./shared.js";
import { hasGlobalRefreshIntentionalMarker, isInsideRouteHook } from "./async-data.js";

export const noGlobalRefreshWithoutJustification = createRule({
  meta: {
    id: "nuxt/no-global-refresh-without-justification",
    title: "Avoid unscoped refreshNuxtData calls",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/utils/refresh-nuxt-data#refresh-all-data",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["refreshNuxtData"] },
  },
  create(ctx) {
    return {
      CallExpression(node: AnyNode) {
        if (!ctx.helpers.isCall(node, "refreshNuxtData")) return;
        if ((node.arguments?.length ?? 0) > 0) return;
        if (hasGlobalRefreshIntentionalMarker(ctx, node)) return;
        const highBlastRadius =
          (/(^|\/)(plugins|middleware)\//.test(ctx.file.relativePath) &&
            runsInPluginOrMiddlewareBody(node)) ||
          isInsideRouteHook(ctx, node);
        report(
          ctx,
          node,
          "nuxt/no-global-refresh-without-justification",
          highBlastRadius ? "error" : "warn",
          "fetching",
          "refreshNuxtData() without keys refreshes every active async-data entry.",
          "Pass a specific key or key list. If global refresh is intentional, add a nuxt-doctor: global-refresh-intentional comment.",
        );
      },
    };
  },
});

// Plugin setup runs on every app start and middleware on every navigation. A nested callback
// runs when its own event fires, which the path says nothing about.
function runsInPluginOrMiddlewareBody(node: AnyNode): boolean {
  const fn = nearestFunctionOrProgram(node);
  if (!fn || fn.type === "Program") return true;
  let owner = fn.__doctorParent;
  if (owner?.type === "Property" && owner.value === fn && !owner.computed) {
    if ((owner.key?.name ?? owner.key?.value) !== "setup") return false;
    owner = owner.__doctorParent?.__doctorParent;
  }
  return (
    owner?.type === "CallExpression" &&
    owner.callee?.type === "Identifier" &&
    (owner.callee.name === "defineNuxtPlugin" || owner.callee.name === "defineNuxtRouteMiddleware")
  );
}
