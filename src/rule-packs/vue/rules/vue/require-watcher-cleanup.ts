import { createRule, report } from "./shared.js";
import { uncleanedWatcherResources } from "./resource-cleanup-evidence/index.js";

export const requireWatcherCleanup = createRule({
  meta: {
    id: "vue/watch/require-side-effect-cleanup",
    title: "Clean up watcher side effects",
    category: "watchers",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/guide/essentials/watchers.html#side-effect-cleanup",
    cacheScope: "none",
    requires: { script: true, vue: true, crossFile: true },
  },
  async create(ctx) {
    const resources = await uncleanedWatcherResources(ctx);
    if (!resources.length) return;
    return {
      Program() {
        for (const resource of resources) {
          report(
            ctx,
            resource,
            "vue/watch/require-side-effect-cleanup",
            "warn",
            "watchers",
            "This watcher creates a side effect without registering cleanup.",
            "Register cleanup for this resource with onWatcherCleanup() or the watcher onCleanup argument.",
          );
        }
      },
    };
  },
});
