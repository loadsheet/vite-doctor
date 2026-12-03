import {
  AnyNode,
  classifyExecutionEvidence,
  createRule,
  isClientOnlyPath,
  report,
} from "./shared.js";
import { isFunctionNode } from "./async-data.js";
import { createNuxtRuntimeEvidence } from "./evidence.js";
import { routingCalleeName } from "./routing-bindings.js";
import type { RuleContext } from "../../../../core/index.js";
import { parentOf, unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";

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
      if (ctx.file.isVueSfc) {
        const execution = classifyExecutionEvidence(ctx, node, undefined, {
          nearbyEventHint: false,
        });
        if (
          execution === "client-only" ||
          execution === "event-handler" ||
          execution === "returned-command"
        )
          return;
        if (isInsideLaterCallback(ctx, node)) return;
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
  "watchAtMost",
  "watchOnce",
  "watchDeep",
  "whenever",
]);
const TIMER_CALLEES = new Set(["useIntervalFn", "useTimeoutFn"]);
const VUEUSE_IMPORT_SOURCES =
  /^(?:.*\/node_modules\/)?@vueuse\/(?:core|shared)(?:\/dist\/index\.[cm]?[jt]s)?$/;

function isInsideLaterCallback(ctx: RuleContext, node: AnyNode): boolean {
  for (let child = node, parent = parentOf(node); parent;) {
    if (
      parent.type === "CallExpression" &&
      isFunctionNode(unwrapExpression(child, TYPE_AND_PARENS))
    ) {
      const { arguments: args } = parent;
      if (args[0] === child || args[1] === child) {
        const name = routingCalleeName(ctx, parent.callee, VUEUSE_IMPORT_SOURCES);
        if (name && !args.slice(0, 3).some((arg: AnyNode) => arg.type === "SpreadElement")) {
          if (
            args[0] === child &&
            TIMER_CALLEES.has(name) &&
            optionIsDisabled(args[2], "immediateCallback")
          )
            return true;
          if (
            args[1] === child &&
            LATER_WATCH_CALLEES.has(name) &&
            optionIsDisabled(args[2], "immediate")
          )
            return true;
        }
      }
    }
    child = parent;
    parent = parentOf(parent);
  }
  return false;
}

function optionIsDisabled(argument: AnyNode, option: string): boolean {
  const options = unwrapExpression(argument, TYPE_AND_PARENS);
  if (!options) return true;
  if (options.type !== "ObjectExpression") return false;
  for (const property of [...options.properties].reverse()) {
    if (property.type !== "Property") return false;
    const key =
      property.key.type === "Literal"
        ? property.key.value
        : !property.computed && property.key.type === "Identifier"
          ? property.key.name
          : undefined;
    if (key === undefined || key === "__proto__") return false;
    if (key === option) {
      const value = unwrapExpression(property.value, TYPE_AND_PARENS);
      return property.kind === "init" && value?.type === "Literal" && value.value === false;
    }
  }
  return true;
}
