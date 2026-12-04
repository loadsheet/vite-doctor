import { relative, resolve } from "pathe";
import { createRule, namePattern, report } from "./shared.js";
import { replaceableEventListeners } from "./resource-cleanup-evidence/index.js";
import type { RuleContext } from "../../../../core/index.js";
import { isRecord } from "../../../../core/internal/utils.js";

const RULE_ID = "vue/lifecycle/prefer-use-event-listener";
const NUXT_CONFIG_FILES = [
  "nuxt.config.ts",
  "nuxt.config.js",
  "nuxt.config.mjs",
  "nuxt.config.mts",
];
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const ADD_EVENT_LISTENER_TEXT_RE = namePattern(["addEventListener"]);

export const preferUseEventListener = createRule({
  meta: {
    id: RULE_ID,
    title: "Prefer VueUse event listener cleanup",
    category: "lifecycle",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vueuse.org/core/useeventlistener/",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    if (!ADD_EVENT_LISTENER_TEXT_RE.test(ctx.file.text)) return;
    if (!projectHasVueUse(ctx)) return;
    if (ctx.project.framework === "nuxt" && !isNuxtVueRuntimePath(ctx)) return;

    return {
      Program() {
        for (const listener of replaceableEventListeners(ctx)) {
          report(
            ctx,
            listener,
            RULE_ID,
            "warn",
            "lifecycle",
            "This Vue scope manually pairs addEventListener() with cleanup even though VueUse is available.",
            "Use useEventListener() and call its returned stop handle at the original removal point, including in lifecycle hooks or per-run watcher cleanup. Do not rely on automatic scope disposal if it changes listener timing.",
          );
        }
      },
    };
  },
});

function projectHasVueUse(ctx: RuleContext) {
  const key = `${RULE_ID}:has-vueuse:${ctx.project.root}`;
  let hasVueUse = ctx.cache.get<boolean>(key);
  if (hasVueUse === undefined) {
    hasVueUse = readProjectHasVueUse(ctx);
    ctx.cache.set(key, hasVueUse);
  }
  return hasVueUse;
}

function readProjectHasVueUse(ctx: RuleContext) {
  const pkg = ctx.fs.readJson("package.json");
  // Later fields override earlier ones, as a spread of the four would.
  const deps: Record<string, unknown> = {};
  if (isRecord(pkg))
    for (const field of DEPENDENCY_FIELDS) {
      const value = pkg[field];
      if (isRecord(value)) Object.assign(deps, value);
    }
  if (deps["@vueuse/core"] || deps["@vueuse/nuxt"]) return true;
  return (ctx.project.nuxt?.modules ?? []).some((module) =>
    ["@vueuse/core", "@vueuse/nuxt"].includes(module.name),
  );
}

function isNuxtVueRuntimePath(ctx: RuleContext) {
  for (const candidate of nuxtRuntimePathCandidates(ctx)) {
    if (isNuxtVueRuntimeCandidate(candidate)) return true;
  }
  return false;
}

function nuxtRuntimePathCandidates(ctx: RuleContext) {
  const path = toPosixPath(ctx.file.relativePath);
  const candidates = new Set([path]);
  for (const root of nuxtRuntimeRoots(ctx)) {
    const relativeRoot = relativeProjectPath(ctx, root);
    if (!relativeRoot || relativeRoot === ".") continue;
    if (path === relativeRoot) candidates.add("");
    else if (path.startsWith(`${relativeRoot}/`)) {
      candidates.add(path.slice(relativeRoot.length + 1));
    }
  }
  return candidates;
}

function nuxtRuntimeRoots(ctx: RuleContext) {
  const nuxt = ctx.project.nuxt;
  return [
    nuxt?.appDir,
    ...configuredNuxtSrcDirs(ctx),
    ...(nuxt?.appRoots ?? []),
    ...(nuxt?.manifest?.appScanRoots ?? []),
  ].filter((root): root is string => Boolean(root));
}

function configuredNuxtSrcDirs(ctx: RuleContext) {
  const key = `${RULE_ID}:nuxt-src-dirs:${ctx.project.root}`;
  let dirs = ctx.cache.get<Set<string>>(key);
  if (!dirs) {
    dirs = readConfiguredNuxtSrcDirs(ctx);
    ctx.cache.set(key, dirs);
  }
  return dirs;
}

function readConfiguredNuxtSrcDirs(ctx: RuleContext) {
  const dirs = new Set<string>();
  for (const file of NUXT_CONFIG_FILES) {
    const srcDir = readNuxtSrcDir(ctx, file);
    if (srcDir) dirs.add(resolve(ctx.project.root, srcDir));
  }
  return dirs;
}

function readNuxtSrcDir(ctx: RuleContext, file: string) {
  const text = ctx.fs.readText(file) ?? "";
  const match = text.match(/\bsrcDir\s*:\s*(['"`])([^'"`]+)\1/);
  return match?.[2]?.replace(/\\/g, "/").replace(/\/$/, "") || null;
}

function relativeProjectPath(ctx: RuleContext, root: string) {
  const projectRoot = toPosixPath(ctx.project.root);
  let normalized = toPosixPath(root);
  if (normalized === projectRoot) return ".";
  const projectPrefix = `${projectRoot}/`;
  if (normalized.startsWith(projectPrefix)) normalized = normalized.slice(projectPrefix.length);
  else normalized = toPosixPath(relative(ctx.project.root, normalized));
  return normalized.replace(/^~\//, "app/").replace(/^@\//, "app/").replace(/^\.\//, "");
}

/**
 * Kept apart from shared `isNuxtVueRuntimePath`: this one also accepts `*.client.*` files and
 * `app.vue`.
 */
function isNuxtVueRuntimeCandidate(path: string) {
  if (
    /\.(md|mdc|markdown)$/.test(path) ||
    /^(content|server|app\/server|shared\/types|generated|app\/generated)\//.test(path)
  )
    return false;
  if (path === "app.vue" || path === "app/app.vue") return true;
  return /^(app\/)?(components|composables|layouts|middleware|pages|plugins|utils)\//.test(path);
}

function toPosixPath(path: string) {
  return path.replace(/\\/g, "/");
}
