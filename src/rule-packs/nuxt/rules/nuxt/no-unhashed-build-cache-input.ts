import { relative } from "pathe";
import type {
  Confidence,
  DiagnosticEvidence,
  NuxtProjectInfo,
  ProjectInfo,
  RuleContext,
} from "../../../../core/index.js";
import { evaluateRuntimeRange } from "../../../../core/internal/applicability.js";
import { diagnostics } from "../../diagnostics.js";
import { buildCacheSource } from "./nuxt-config-ast.js";
import { createRule } from "./shared.js";
import { InputAnalysis, type Group, type Site } from "./no-unhashed-build-cache-input/analysis.js";
import {
  absolute,
  localLayers,
  primaryLayerRoot,
  readConfig,
} from "./no-unhashed-build-cache-input/layers.js";

const RULE_ID = "nuxt/config/no-unhashed-build-cache-input";
// nuxt/nuxt#36704 adds dir.shared to the key on main. No release up to 4.6.2 includes it, and a
// later 4.x release may or may not, so shared/ is reported only where the gap is proven.
const SHARED_UNHASHED_NUXT = "<=4.6.2";
const RELATED_LIMIT = 10;

export const noUnhashedBuildCacheInput = createRule({
  meta: {
    id: RULE_ID,
    title: "Keep Vue build inputs inside the Nuxt build cache key",
    category: "cache",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/guide/going-further/experimental-features#buildcache",
    execution: "workspace",
    requires: { nuxt: true, crossFile: true },
    requiresContext: ["cross-file", "manifest"],
    consumesEvidence: ["ast", "manifest"],
    cost: "medium",
  },
  create(ctx) {
    return {
      async onProjectEnd(project) {
        if (project.nuxt) await reportUnhashedInputs(ctx, project, project.nuxt);
      },
    };
  },
});

async function reportUnhashedInputs(ctx: RuleContext, project: ProjectInfo, nuxt: NuxtProjectInfo) {
  // A stale inventory cannot prove the current layout or any registered build inputs.
  if (nuxt.manifest?.hasManifest && !nuxt.manifest.isCurrent) return;
  const appRoot = absolute(project.root, primaryLayerRoot(nuxt) ?? project.root);
  const config = readConfig(ctx, appRoot);
  const enabledBy = buildCacheSource(
    nuxt.productionBuildCache,
    config?.object ?? null,
    config?.bindings ?? new Map(),
  );
  if (!enabledBy) return;
  const layers = localLayers(ctx, project, nuxt, appRoot, config);
  if (!layers?.some((layer) => layer.srcDir && layer.srcDir !== layer.root)) return;
  const nuxtVersion = project.runtimeGraph?.packages.nuxt?.version;
  const sharedUnhashed =
    evaluateRuntimeRange(project, "nuxt", SHARED_UNHASHED_NUXT).state === "active";
  const analysis = new InputAnalysis(ctx, nuxt, appRoot, layers, sharedUnhashed);
  await analysis.run();

  for (const group of analysis.groups.values()) {
    const sites = group.sites.toSorted(
      (a, b) => a.file.localeCompare(b.file) || (a.range?.start ?? 0) - (b.range?.start ?? 0),
    );
    const first = sites.at(0);
    if (!first) continue;
    const rest = sites.slice(1);
    const label = displayPath(appRoot, group.path, group.directory);
    const srcLabel = displayPath(appRoot, group.srcDir, true);
    const files = new Set(sites.map((site) => site.file)).size;
    const version = nuxtVersion ? `Nuxt ${nuxtVersion}` : "This Nuxt version";
    const coverage = group.shared
      ? `${version} hashes only ${srcLabel} for this layer; nuxt/nuxt#36704 adds ${label} to the key, but no release up to 4.6.2 includes it.`
      : `Nuxt hashes only ${srcLabel} for this layer, plus its package.json, lockfiles, tsconfig.json, .npmrc, .nuxtrc and the raw nuxt.config.`;
    ctx.report(
      diagnostics.NUXT0093({
        why: `${label} feeds the Vue build but is not part of the experimental.buildCache key: ${describeSite(appRoot, first)}${files > 1 ? `, and ${files - 1} more file${files > 2 ? "s use" : " uses"} it` : ""}. ${coverage} A commit that only changes ${label} keeps the same cache key, so the build restores the old client and SSR bundles next to a freshly built server.`,
        fix: fixFor(label, srcLabel, group.shared),
      }),
      {
        ruleId: RULE_ID,
        severity: ctx.severity,
        category: "cache",
        file: first.file,
        range: first.range,
        confidence: confidenceFor(group, sites),
        related: rest.slice(0, RELATED_LIMIT).map((site) => ({
          file: site.file,
          range: site.range,
          message: relatedMessage(appRoot, site),
        })),
        evidence: [
          enabledBy === "manifest"
            ? {
                kind: "manifest",
                summary: "The resolved Nuxt config enables experimental.buildCache.",
              }
            : { kind: "ast", summary: "nuxt.config sets experimental.buildCache to true." },
          {
            kind: group.layer.srcDirFrom === "manifest" ? "manifest" : "facts",
            summary: `${group.layer.root === appRoot ? "The root layer" : `The layer at ${displayPath(appRoot, group.layer.root, true)}`} has srcDir ${srcLabel}, so the cache key covers ${srcLabel} and not ${label}.`,
          },
          ...(group.shared
            ? [
                {
                  kind: "facts" as const,
                  summary: `Installed ${version} predates nuxt/nuxt#36704, which adds shared/ to the cache key.`,
                },
              ]
            : []),
          ...sites.slice(0, RELATED_LIMIT + 1).map((site): DiagnosticEvidence => ({
            kind: site.how === "import" ? "ast" : "manifest",
            file: site.file,
            range: site.range,
            summary: describeSite(appRoot, site),
          })),
        ],
      },
    );
  }
}

function confidenceFor(group: Group, sites: Site[]): Confidence {
  if (group.layer.srcDirFrom === "layout") return "heuristic-high";
  return sites.some((site) => site.how === "import") ? "proven" : "manifest-backed";
}

function describeSite(appRoot: string, site: Site): string {
  const file = displayPath(appRoot, site.file);
  const at = site.range ? `${file}:${site.range.line}` : file;
  if (site.how === "plugin") return `Nuxt registers ${file} as a plugin of the Vue app`;
  if (site.how === "auto-import")
    return `${at} uses the auto-imported ${site.name} from ${displayPath(appRoot, site.target)}`;
  return `${at} imports ${site.name}`;
}

function relatedMessage(appRoot: string, site: Site): string {
  if (site.how === "plugin") return "Registered as a Vue app plugin";
  if (site.how === "auto-import")
    return `Uses the auto-imported ${site.name} from ${displayPath(appRoot, site.target)}`;
  return `Imports ${site.name}`;
}

function fixFor(label: string, srcLabel: string, shared: boolean): string {
  const cacheKey = `add ${label} to the CI cache key of node_modules/.cache/nuxt/builds (for example with hashFiles('${label}${label.endsWith("/") ? "**" : ""}'))`;
  if (shared) {
    return `Upgrade to a Nuxt release that includes nuxt/nuxt#36704 once one ships. Until then, ${cacheKey}, or turn off experimental.buildCache.`;
  }
  return `Move the code the app uses under ${srcLabel}, ${cacheKey}, or turn off experimental.buildCache.`;
}

function displayPath(appRoot: string, path: string, directory = false): string {
  const relativePath = relative(appRoot, path) || ".";
  return directory ? `${relativePath}/` : relativePath;
}
