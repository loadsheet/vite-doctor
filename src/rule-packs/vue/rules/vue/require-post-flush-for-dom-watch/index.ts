import type { AnyNode } from "../../../../../core/rule-authoring.js";
import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { RuleContext } from "../../../../../core/index.js";
import { fileScriptScope, scriptMayName } from "../../../../../core/internal/script-scope.js";
import { createRule, isNuxtVueRuntimePath, namePattern, report } from "../shared.js";
import { type Analysis, vueFunction } from "./analysis.js";
import { measuresAcrossFlush } from "./dom-reads.js";
import { scan } from "./flush-scan.js";
import { templateRefsUnderVIf } from "./template-refs.js";
import { collectSource, hasPostFlush } from "./watch-sources.js";

const WATCH_NAMES = namePattern(["watch"]);

export const requirePostFlushForDomWatch = createRule({
  meta: {
    id: "vue/watch/require-post-flush-for-dom-read",
    title: "Use post-flush watchers for DOM reads",
    category: "watchers",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/guide/essentials/watchers.html#post-watchers",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    if (ctx.project.framework === "nuxt" && !isNuxtVueRuntimePath(ctx.file.relativePath)) return;
    if (!scriptMayName(ctx, WATCH_NAMES)) return;
    let unsafeWatchers: Map<number, EarlyRead> | undefined;
    return {
      CallExpression(node: AnyNode) {
        const read = (unsafeWatchers ??= watchersWithEarlyDomReads(ctx)).get(node.start);
        if (!read) return;
        report(
          ctx,
          node,
          "vue/watch/require-post-flush-for-dom-read",
          "warn",
          "watchers",
          read.templateRef
            ? `This watcher reads the template ref ${read.templateRef} before Vue mounts its v-if element.`
            : "This watcher reads DOM state before Vue has flushed owner DOM updates.",
          `Pass { flush: 'post' }, use watchPostEffect(), or await nextTick() before reading ${read.templateRef ?? "DOM state"}.`,
        );
      },
    };
  },
});

interface EarlyRead {
  templateRef?: string;
}

function watchersWithEarlyDomReads(ctx: RuleContext): Map<number, EarlyRead> {
  const scope = fileScriptScope(ctx);
  if (!scope) return new Map();
  try {
    const { ast } = scope;
    const setup = (ctx.file.sfc?.descriptor as SFCDescriptor | undefined)?.scriptSetup;
    const analysis: Analysis = {
      ctx,
      references: scope.references,
      visitorKeys: scope.visitorKeys,
      vIfRefs: templateRefsUnderVIf(ctx),
      setupBindings: new Set(
        scope.scopeManager.scopes
          .find((current) => current.type === "module")
          ?.variables.filter(
            (binding) =>
              setup &&
              binding.defs.some(
                (definition) =>
                  definition.name.range[0] >= setup.loc.start.offset &&
                  definition.name.range[1] <= setup.loc.end.offset,
              ),
          ),
      ),
      watchedPaths: new Set<string>(),
      reactiveSources: new Map<string, { object: AnyNode; depth: number }>(),
      earlyTemplateRef: undefined,
      earlyDomReads: new Set<AnyNode>(),
      lateDomReads: new Set<AnyNode>(),
    };
    const result = new Map<number, EarlyRead>();
    const visit = (node: AnyNode) => {
      if (!node?.type) return;
      if (node.type === "CallExpression" && vueFunction(analysis, node.callee, ["watch"])) {
        const callback = node.arguments[1];
        analysis.watchedPaths.clear();
        analysis.reactiveSources.clear();
        if (analysis.vIfRefs.size) collectSource(analysis, node.arguments[0], node.arguments[2]);
        analysis.earlyTemplateRef = undefined;
        analysis.earlyDomReads.clear();
        analysis.lateDomReads.clear();
        if (
          callback?.body &&
          !hasPostFlush(node.arguments[2]) &&
          scan(analysis, callback.body).found &&
          (analysis.earlyTemplateRef || !measuresAcrossFlush(analysis, callback.body))
        )
          result.set(node.range[0], { templateRef: analysis.earlyTemplateRef });
      }
      for (const key of analysis.visitorKeys[node.type] ?? []) {
        const value = node[key];
        if (Array.isArray(value)) value.forEach(visit);
        else visit(value);
      }
    };
    visit(ast);
    return result;
  } catch {
    return new Map();
  }
}
