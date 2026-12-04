import {
  BROWSER_SIDE_EFFECTS,
  createRule,
  isNuxtRuntimeFile,
  rendersOnServer,
  report,
} from "./shared.js";
import { createNuxtRuntimeEvidence, isNuxtUiShortcutCallback, ssrCallerOf } from "./evidence.js";
import type { NodeOf } from "../../../../core/ast.js";

export const noBrowserSideEffectsInSetup = createRule({
  meta: {
    id: "nuxt/hydration/no-browser-side-effects-in-setup",
    title: "Avoid browser side effects in universal setup",
    category: "hydration",
    severity: "error",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/guide/best-practices/hydration#third-party-libraries-with-side-effects",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    if (
      !isNuxtRuntimeFile(ctx) ||
      ctx.file.relativePath.includes(".client.") ||
      !rendersOnServer(ctx)
    )
      return;
    const evidence = createNuxtRuntimeEvidence(ctx);
    const visit = (node: NodeOf<"CallExpression" | "NewExpression">) => {
      const name = ctx.helpers.getCalleeName(node);
      if (name && BROWSER_SIDE_EFFECTS.has(name)) {
        if (ctx.helpers.isTypeOnlyContext(node)) return;
        if (
          isNuxtUiShortcutCallback(ctx, node) ||
          ctx.helpers.isClientOnlyExecutionContext(node, ctx.file.text, ctx.project.nuxt)
        )
          return;
        const caller = ssrCallerOf(ctx, node);
        if (caller === null) return;
        const runsDuringSsr = caller || evidence.executionFor(node) === "setup-time";
        report(
          ctx,
          node,
          "nuxt/hydration/no-browser-side-effects-in-setup",
          runsDuringSsr ? "error" : "warn",
          "hydration",
          `${name} is a browser-only side effect in universal code. Move it to onMounted() or a client-only plugin.`,
          `Move ${name} into onMounted(), a client-only plugin, or a client-only execution branch.`,
        );
      }
    };
    return { CallExpression: visit, NewExpression: visit };
  },
});
