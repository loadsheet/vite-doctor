import {
  AnyNode,
  createRule,
  isClientOnlyPath,
  isNuxtRuntimeFile,
  rendersOnServer,
  report,
} from "./shared.js";
import { hasNoSsrCaller, isNuxtUiShortcutCallback } from "./evidence.js";
import { nuxtStateInitializer } from "./no-diverging-usestate-init.js";
import { returnsDefinedOnServer } from "../../../../core/internal/doctor-helpers/server-values.js";

export const preferUseCookieForInitialClientState = createRule({
  meta: {
    id: "nuxt/hydration/prefer-usecookie-for-initial-client-state",
    title: "Use useCookie for SSR-visible browser preference state",
    category: "hydration",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-cookie#basic-usage",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["localStorage.getItem", "sessionStorage.getItem"] },
  },
  create(ctx) {
    if (!isNuxtRuntimeFile(ctx) || isClientOnlyPath(ctx.file.relativePath) || !rendersOnServer(ctx))
      return;
    return {
      CallExpression(node: AnyNode) {
        if (
          !ctx.helpers.isCall(node) ||
          !["localStorage.getItem", "sessionStorage.getItem"].includes(
            ctx.helpers.getCalleeName(node) ?? "",
          )
        )
          return;
        const initializer = nuxtStateInitializer(ctx, node);
        if (
          isNuxtUiShortcutCallback(ctx, node) ||
          ctx.helpers.isClientOnlyExecutionContext(node, ctx.file.text, {
            initialRender: !initializer || !returnsDefinedOnServer(initializer, ctx.file.text),
            vueSfc: ctx.file.isVueSfc,
            nuxt: ctx.project.nuxt,
          }) ||
          hasNoSsrCaller(ctx, node, true)
        )
          return;
        report(
          ctx,
          node,
          "nuxt/hydration/prefer-usecookie-for-initial-client-state",
          "warn",
          "hydration",
          "Reading browser storage for initial render state can mismatch SSR markup.",
          "Use useCookie() for user preference state that affects initial SSR-rendered UI.",
        );
      },
    };
  },
});
