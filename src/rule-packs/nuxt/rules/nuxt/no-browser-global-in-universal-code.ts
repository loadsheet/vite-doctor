import { relative } from "pathe";
import {
  BROWSER_GLOBALS,
  createRule,
  nearestFunctionOrProgram,
  rendersOnServer,
  replacementForBrowserGlobal,
  report,
  type AnyNode,
} from "./shared.js";
import type { RuleContext } from "../../../../core/index.js";
import { createNuxtRuntimeEvidence } from "./evidence.js";
import { rendersOnlyInClientOnlyPages, requiresNuxtSsrProof } from "./browser-global-callers.js";
import { hasClientPluginRegistrations } from "./client-only-files.js";
import { blockRange, inRange, moduleScriptRange } from "./module-scope-state.js";
import { parentOf } from "../../../../core/ast.js";

function isModuleScopeRead(ctx: RuleContext, node: AnyNode) {
  if (nearestFunctionOrProgram(node)?.type !== "Program" || !inRange(node, moduleScriptRange(ctx)))
    return false;
  for (let child = node; parentOf(child); child = parentOf(child)) {
    const parent = parentOf(child);
    if (
      (parent.type === "PropertyDefinition" || parent.type === "AccessorProperty") &&
      !parent.static &&
      parent.value === child
    )
      return false;
  }
  return true;
}

export const noBrowserGlobalInUniversalCode = createRule({
  meta: {
    id: "nuxt/hydration/no-browser-global-in-universal-code",
    title: "Avoid browser globals in universal code",
    category: "hydration",
    severity: "error",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/guide/best-practices/hydration#browser-only-apis-in-server-context",
    reportScope: "project",
    cacheScope: "none",
    requires: { script: true, nuxt: true, crossFile: true },
  },
  async create(ctx) {
    if (!rendersOnServer(ctx)) return;
    const setup = blockRange(ctx, "scriptSetup");
    const clientOnlySetup = setup && (await rendersOnlyInClientOnlyPages(ctx)) ? setup : null;
    const needsGraph = requiresNuxtSsrProof(ctx) || hasClientPluginRegistrations(ctx);
    const graph = needsGraph ? await ctx.inventory.importGraph() : undefined;
    const evidence = createNuxtRuntimeEvidence(ctx, graph);
    return {
      Identifier(node: AnyNode) {
        if (!BROWSER_GLOBALS.has(node.name)) return;
        if (inRange(node, clientOnlySetup)) return;
        const proof = evidence.universalBrowserGlobalEvidence(node);
        if (!proof) return;
        const { caller, imports } = proof;
        const related = [
          ...(caller ? [caller, ...(caller.via ?? [])] : []).map((site) => ({
            file: site.file,
            range: site.range,
            message: `SSR call to ${site.callee}()`,
          })),
          ...(imports ?? []).map((edge) => ({
            file: edge.from,
            range: edge.range,
            message: `SSR dependency on ${edge.specifier}`,
          })),
        ];
        report(
          ctx,
          node,
          "nuxt/hydration/no-browser-global-in-universal-code",
          evidence.universalBrowserGlobalSeverity(node),
          "hydration",
          caller
            ? `${node.name} is browser-only, and ${relative(ctx.project.root, caller.file)}:${caller.line} calls ${caller.callee}() while Nuxt renders on the server.`
            : `${node.name} is browser-only and this file can run during SSR.`,
          replacementForBrowserGlobal(node, isModuleScopeRead(ctx, node)),
          undefined,
          related.length ? related : undefined,
        );
      },
    };
  },
});
