import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { RuleContext } from "../../../../../core/index.js";
import { fileScriptScope, scriptMayName } from "../../../../../core/internal/script-scope.js";
import { createRule, isNuxtVueRuntimePath, namePattern, report } from "../shared.js";
import { isFunctionNode, scopeProgram, type Node } from "../../../../../core/ast.js";
import { type Analysis, visitorChildNodes, vueFunction } from "./analysis.js";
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
      CallExpression(node) {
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
    // Boundary: SfcHandle types the compiler-sfc descriptor as unknown.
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
      reactiveSources: new Map(),
      earlyTemplateRef: undefined,
      earlyDomReads: new Set(),
      lateDomReads: new Set(),
    };
    const result = new Map<number, EarlyRead>();
    const visit = (node: Node) => {
      if (node.type === "CallExpression" && vueFunction(analysis, node.callee, ["watch"])) {
        const [source, callback, options] = [0, 1, 2].map((index) => node.arguments.at(index));
        startWatcher(analysis);
        if (analysis.vIfRefs.size) collectSource(analysis, source, options);
        if (
          // Scans any callback with a body: a function or a class.
          (isFunctionNode(callback) || callback?.type === "ClassExpression") &&
          callback.body &&
          !hasPostFlush(options) &&
          scan(analysis, callback.body).found &&
          (analysis.earlyTemplateRef || !measuresAcrossFlush(analysis, callback.body))
        )
          result.set(node.start, { templateRef: analysis.earlyTemplateRef });
      }
      for (const child of visitorChildNodes(analysis, node)) visit(child);
    };
    visit(scopeProgram(scope));
    return result;
  } catch {
    // A script shape the analysis cannot follow reports nothing rather than failing the file.
    return new Map();
  }
}

/** Forgets what the previous watcher's source and callback read. */
function startWatcher(analysis: Analysis) {
  analysis.watchedPaths.clear();
  analysis.reactiveSources.clear();
  analysis.earlyTemplateRef = undefined;
  analysis.earlyDomReads.clear();
  analysis.lateDomReads.clear();
}
