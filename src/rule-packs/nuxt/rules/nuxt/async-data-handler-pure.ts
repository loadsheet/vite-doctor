import { requestHandlerWrites } from "../../../nitro/rules/handler-writes/index.js";
import { AnyNode, createRule, report } from "./shared.js";
import {
  type SideEffectMatch,
  asyncDataRuleOptions,
  collectReplayableSideEffects,
  fileMayCallAsyncData,
  getAsyncDataCall,
  getSameOriginRequestPathname,
  isReadonlyRequestPath,
  replayableSeverity,
} from "./async-data.js";

export const asyncDataHandlerPure = createRule({
  meta: {
    id: "nuxt/async-data-handler-pure",
    title: "Keep async data handlers replay-safe",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-async-data#params",
    requires: { script: true, nuxt: true },
    // A POST's severity depends on the server handler it reaches, which lives in another file.
    cacheScope: "none",
  },
  create(ctx) {
    if (!fileMayCallAsyncData(ctx)) return;
    return {
      CallExpression(node: AnyNode) {
        const call = getAsyncDataCall(ctx, node);
        if (!call?.handler) return;
        const options = asyncDataRuleOptions(ctx);
        let effect: SideEffectMatch | undefined;
        let handlerWrite: string | undefined;
        for (let candidate of collectReplayableSideEffects(ctx, call.handler)) {
          if (candidate.kind === "mutating-fetch" && candidate.method === "POST") {
            if (call.readonlyMarked || isReadonlyRequestPath(candidate.path ?? call.path, options))
              continue;
            const pathname = getSameOriginRequestPathname(ctx, candidate.node);
            const handler = pathname ? requestHandlerWrites(ctx, pathname, "POST") : undefined;
            if (handler?.kind === "reads") continue;
            if (handler?.kind === "writes") {
              candidate = { ...candidate, confidence: "proven-write" };
              handlerWrite = `This async-data handler sends a POST $fetch() request to ${handler.file}, which writes with ${handler.label}, and the write can replay.`;
              effect = candidate;
              break;
            }
          }
          if (candidate.confidence === "proven-write") {
            effect = candidate;
            break;
          }
          effect ??= candidate;
        }
        if (!effect) return;
        const isMutatingFetch = effect.kind === "mutating-fetch";
        const isProvenWrite = effect.confidence === "proven-write";
        report(
          ctx,
          effect.node,
          "nuxt/async-data-handler-pure",
          replayableSeverity(effect.confidence),
          "fetching",
          handlerWrite ??
            (!isMutatingFetch
              ? "This async-data handler performs a side effect that can replay."
              : isProvenWrite
                ? "This async-data handler performs a mutating $fetch() request that can replay."
                : "This async-data handler sends a POST $fetch() request that may write and can replay."),
          isMutatingFetch && !isProvenWrite
            ? "If the endpoint only reads, add its path to this rule's readonlyPaths. If all POSTs in this handler are read-only, place /* nuxt-doctor: async-data-readonly */ inside the useAsyncData() call. Move writes to an explicit event handler or callOnce()."
            : "Return data from the handler. Move effects to explicit event handlers, callOnce(), or guarded watchers.",
          isProvenWrite ? "heuristic-high" : undefined,
        );
      },
    };
  },
});
