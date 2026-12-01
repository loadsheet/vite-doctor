import { AnyNode, createRule, isClientOnlyPath, report } from "./shared.js";
import { isFunctionNode } from "./async-data.js";
import type { RuleContext } from "../../../../core/index.js";
import { createNuxtRuntimeEvidence } from "./evidence.js";

export const noRouterNavigationInSetup = createRule({
  meta: {
    id: "nuxt/routing/no-router-navigation-in-setup",
    title: "Do not navigate with router.push/replace during setup",
    category: "routing",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/utils/navigate-to#usage",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    const evidence = createNuxtRuntimeEvidence(ctx);
    if (!evidence.isRuntimeAppFile() || isClientOnlyPath(ctx.file.relativePath)) return;
    const visit = (node: AnyNode) => {
      if (!["router.push", "router.replace"].includes(ctx.helpers.getCalleeName(node) ?? ""))
        return;
      if (ctx.helpers.isClientOnlyExecutionContext(node, ctx.file.text)) return;
      if (evidence.isClientCallable(node)) return;
      if (isInsideLaterCallback(ctx, node)) return;
      if (ctx.file.isVueSfc && !ctx.helpers.isLikelyEventHandler(ctx.file.text, node.start)) {
        report(
          ctx,
          node,
          "nuxt/routing/no-router-navigation-in-setup",
          "warn",
          "routing",
          `${ctx.helpers.getCalleeName(node)}() appears to run during setup. Trigger navigation from a client event/lifecycle guard, route middleware, or use navigateTo() in universal contexts.`,
          "Move navigation into a client event, lifecycle guard, route middleware, or navigateTo().",
        );
      }
    };
    return { CallExpression: visit, NewExpression: visit };
  },
});

// VueUse watchers call back on a change unless `immediate: true` is set.
const LATER_WATCH_CALLEES = new Set([
  "watchDebounced",
  "watchThrottled",
  "watchPausable",
  "watchIgnorable",
  "watchTriggerable",
  "watchAtMost",
  "watchOnce",
  "watchDeep",
  "whenever",
]);
// VueUse starts these timers only on the client.
const CLIENT_TIMER_CALLEES = new Set(["useIntervalFn", "useTimeoutFn"]);

// A callback handed to an on*() event registration also runs later. onServerPrefetch() is the
// one on*() hook that runs during SSR.
function isInsideLaterCallback(ctx: RuleContext, node: AnyNode): boolean {
  for (let child = node, parent = node.__doctorParent; parent;) {
    if (
      isFunctionNode(child) &&
      parent.type === "CallExpression" &&
      parent.arguments?.includes(child)
    ) {
      const name = (ctx.helpers.getCalleeName(parent) ?? "").split(".").at(-1) ?? "";
      if (CLIENT_TIMER_CALLEES.has(name)) return true;
      if (LATER_WATCH_CALLEES.has(name) && !hasImmediateOption(parent)) return true;
      if (/^on[A-Z]/.test(name) && name !== "onServerPrefetch") return true;
    }
    child = parent;
    parent = parent.__doctorParent;
  }
  return false;
}

function hasImmediateOption(call: AnyNode): boolean {
  return (call.arguments ?? []).some(
    (argument: AnyNode) =>
      argument?.type === "ObjectExpression" &&
      (argument.properties ?? []).some(
        (property: AnyNode) =>
          (property.key?.name ?? property.key?.value) === "immediate" &&
          property.value?.value === true,
      ),
  );
}
