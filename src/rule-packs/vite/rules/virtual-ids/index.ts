import { createRule, type RuleContext, type SourceRange } from "../../../../core/index.js";
import { diagnostics } from "../../../../diagnostics.js";
import { findBrowserImports, type BrowserImport } from "./browser-imports.js";
import { UNKNOWN } from "./evaluate.js";
import { displayPath, ModuleReader } from "./modules.js";
import { storybookApps, viteApps } from "./plugins.js";
import { couldResolveBuiltin, resolveSpecifier } from "./resolve.js";

const RULE_ID = "vite/plugin/no-fragment-in-virtual-id";

export const noFragmentInVirtualId = createRule({
  meta: {
    id: RULE_ID,
    title: "Keep # out of virtual module ids the browser loads",
    category: "plugins",
    severity: "error",
    confidence: "heuristic-high",
    docsUrl: "https://vite.dev/guide/api-plugin.html#virtual-modules-convention",
    execution: "workspace",
    activationScope: "workspace",
    cacheScope: "none",
    requires: { crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast"],
    cost: "medium",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        const files = new Set(await ctx.inventory.sourcePaths());
        const modules = new ModuleReader(ctx, files);
        const apps = viteApps(modules, files);
        const storybooks = storybookApps(modules, files);
        if (!storybooks.length && !apps.some((app) => app.hooks?.length)) return;
        const importers = await findBrowserImports(ctx, files, modules, apps, storybooks);
        if (!importers.length) return;

        const findings = new Map<string, Finding>();
        for (const imported of importers) {
          if (/^(?:[a-z]+:)?\/\/|^data:/.test(imported.specifier)) continue;
          const app = imported.app;
          for (const hook of app?.hooks ?? []) {
            if (!hook.beforeBuiltin && couldResolveBuiltin(imported, modules)) break;
            const resolved = resolveSpecifier(hook, imported, modules);
            if (resolved === UNKNOWN) break;
            if (!resolved) continue;
            if (!resolved.wrapped || !resolved.value.includes("#")) break;
            const site = resolved.node;
            const { module } = hook.scope;
            const key = `${module.path}\0${site.start}\0${resolved.value}`;
            const finding = findings.get(key) ?? {
              file: module.path,
              range: ctx.helpers.rangeFromOffsets(module.path, module.text, site.start, site.end),
              id: resolved.value,
              specifier: imported.specifier,
              importers: [],
            };
            if (!finding.importers.some((item) => item.file === imported.file))
              finding.importers.push(imported);
            findings.set(key, finding);
            break;
          }
        }
        for (const finding of findings.values()) report(ctx, finding);
      },
    };
  },
});

interface Finding {
  file: string;
  range: SourceRange;
  id: string;
  specifier: string;
  importers: BrowserImport[];
}

function report(ctx: RuleContext, finding: Finding) {
  const url = `/@id/${finding.id.replace("\0", "__x00__")}`;
  const requested = url.slice(0, url.indexOf("#"));
  const [first] = finding.importers;
  const where = `${displayPath(ctx, first!.file)}:${first!.range.line}`;
  ctx.report(
    diagnostics.VITE0028({
      why: `This resolveId hook resolves "${finding.specifier}" to ${printId(finding.id)}, and ${where} imports it in browser code (${first!.evidence}). The Vite dev server serves that module at "${url}", but the browser treats everything after "#" as a URL fragment and requests "${requested}", so the import fails and the page does not load.`,
      fix: `Resolve "${finding.specifier}" to an id without "#", such as ${printId(suggestedId(finding.id))}, and update the load hook and any filter that matches the old id. Keep "${finding.specifier}" as the import specifier.`,
      sources: finding.importers.map((item) => `${displayPath(ctx, item.file)}:${item.range.line}`),
    }),
    {
      ruleId: RULE_ID,
      severity: ctx.severity,
      category: "plugins",
      file: finding.file,
      range: finding.range,
      related: finding.importers.map((item) => ({
        file: item.file,
        range: item.range,
        message: `Imports "${item.specifier}" in browser code (${item.evidence})`,
      })),
      evidence: [
        {
          kind: "ast",
          file: finding.file,
          range: finding.range,
          summary: `resolveId returns ${printId(finding.id)} for "${finding.specifier}".`,
        },
        ...finding.importers.map((item) => ({
          kind: "ast" as const,
          file: item.file,
          range: item.range,
          summary: `Browser code imports "${item.specifier}": ${item.evidence}.`,
        })),
      ],
    },
  );
}

function printId(id: string): string {
  return `"${id.replace("\0", "\\0")}"`;
}

function suggestedId(id: string): string {
  const virtual = id.replace(/^\0#/, "\0virtual:").replace(/^#/, "virtual:");
  return virtual.replaceAll("#", "/");
}
