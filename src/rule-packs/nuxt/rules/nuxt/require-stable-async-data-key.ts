import {
  AnyNode,
  createRule,
  isObviouslyUnstableKeyNode,
  isStableKeyNode,
  report,
} from "./shared.js";
import { createNuxtRuntimeEvidence } from "./evidence.js";

export const requireStableAsyncDataKey = createRule({
  meta: {
    id: "nuxt/fetch/require-stable-asyncdata-key",
    title: "Use stable keys for async data payload entries",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-async-data#params",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["useAsyncData", "useFetch"] },
  },
  create(ctx) {
    const evidence = createNuxtRuntimeEvidence(ctx);
    return {
      CallExpression(node: AnyNode) {
        const fetch = ctx.helpers.isCall(node, "useFetch");
        if (!fetch && !ctx.helpers.isCall(node, "useAsyncData")) return;
        const [first, second] = node.arguments ?? [];
        if (!first) return;
        // useFetch's first argument is the URL; its key, when there is one, is an option.
        if (fetch && hasKeyOption(second)) return;
        if (isFunction(first)) {
          // useAsyncData(key, handler) accepts a key getter.
          if (!fetch && isFunction(second)) return;
          if (!evidence.isReusableDataComposable(node)) return;
          report(
            ctx,
            node,
            "nuxt/fetch/require-stable-asyncdata-key",
            "warn",
            "fetching",
            "This keyed composable relies on a generated location key.",
            fetch
              ? "Pass an explicit stable key option when data may be shared, prerendered, or wrapped."
              : "Pass an explicit stable key before the data handler when data may be shared, prerendered, or wrapped.",
          );
          return;
        }
        if (!isStableKeyNode(first) && isObviouslyUnstableKeyNode(first, ctx.file.text)) {
          report(
            ctx,
            first,
            "nuxt/fetch/require-stable-asyncdata-key",
            "warn",
            "fetching",
            "This async data key is dynamic and may not resolve to the same payload entry across builds or prerenders.",
            "Use a stable string key derived from route params or explicit inputs.",
          );
        }
      },
    };
  },
});

function isFunction(node: AnyNode): boolean {
  return node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";
}

function hasKeyOption(options: AnyNode): boolean {
  return (
    options?.type === "ObjectExpression" &&
    options.properties.some(
      (property: AnyNode) =>
        property.type === "Property" &&
        !property.computed &&
        (property.key.name ?? property.key.value) === "key",
    )
  );
}
