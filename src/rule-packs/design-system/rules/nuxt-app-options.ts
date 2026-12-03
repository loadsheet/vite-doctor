import { dirname, join, resolve } from "pathe";
import type { NuxtProjectInfo, RuleContext, RuleFileSystem } from "../../../core/index.js";
import {
  autoRegisteredNuxtLayers,
  readExportedNuxtOption,
} from "../../../core/internal/runtime-graph.js";

const NUXT_CONFIG_SCRIPT_EXTENSIONS = ["js", "ts", "mjs", "cjs", "mts", "cts"];
const NUXT_CONFIG_DATA_EXTENSIONS = ["json", "jsonc", "json5", "yaml", "yml", "toml"];
const NUXT_LAYER_OPTIONS = ["extends", "_extends", "theme"];
const WORKSPACE_FILES = [
  "pnpm-workspace.yaml",
  "lerna.json",
  "turbo.json",
  "rush.json",
  "deno.json",
  "deno.jsonc",
];
const LOCKFILES = [
  "yarn.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "npm-shrinkwrap.json",
  "bun.lockb",
  "bun.lock",
  "deno.lock",
];
const PACKAGE_FILES = ["package.json", "package.json5", "package.yaml"];

/** Whether a file is a page of the Nuxt app at `appRoot`; false wherever Doctor cannot tell. */
export function nuxtPageMatcher(
  ctx: RuleContext,
  appRoot: string,
  nuxt: NuxtProjectInfo | undefined,
) {
  if (!nuxt) return () => false;
  const manifest = nuxt.manifest;
  if (manifest?.resolvedAppCurrent?.pages && manifest.resolvedApp?.pagesResolved) {
    const pages = new Set(
      (manifest.pages ?? []).flatMap(({ file }) => (file ? [resolve(appRoot, file)] : [])),
    );
    return (file: string) => pages.has(file);
  }
  if (
    ctx.fs.exists(join(appRoot, ".nuxtignore")) ||
    appNuxtLayerNames(ctx, appRoot).length > 0 ||
    hasUnresolvedNuxtLayers(ctx, appRoot) ||
    ["ignore", "ignorePrefix", "hooks"].some(
      (key) => readNuxtOption(ctx, appRoot, key) !== undefined,
    )
  )
    return () => false;
  const patterns = nuxtPagePatterns(ctx, appRoot);
  if (patterns === null) return () => false;
  const srcDir = readLiteralNuxtOption(ctx, appRoot, "srcDir");
  const source = srcDir === undefined ? nuxt.appDir : srcDir;
  const pagesDir = readLiteralNuxtOption(ctx, appRoot, "dir", "pages");
  if (source == null || pagesDir === null) return () => false;
  const directory = resolve(appRoot, source, pagesDir ?? "pages");
  if (patterns !== undefined) {
    const isExclusion = (pattern: string) => pattern.startsWith("!") && !pattern.startsWith("!(");
    const exclude = patterns.filter(isExclusion).map((pattern) => pattern.slice(1));
    const include = patterns.filter((pattern) => !isExclusion(pattern));
    const pages = new Set(
      include.flatMap((pattern) => ctx.fs.glob(pattern, { cwd: directory, exclude })),
    );
    return (file: string) => pages.has(file);
  }
  return (file: string) => file.startsWith(`${directory}/`);
}

function nuxtPagePatterns(ctx: RuleContext, root: string): string[] | null | undefined {
  const pages = readNuxtOption(ctx, root, "pages");
  if (pages === undefined || (pages?.type === "Literal" && pages.value === true)) return undefined;
  if (pages?.type !== "ObjectExpression") return null;
  const enabled = readNuxtOption(ctx, root, "pages", "enabled");
  if (enabled !== undefined && (enabled?.type !== "Literal" || enabled.value !== true)) return null;
  const pattern = readNuxtOption(ctx, root, "pages", "pattern");
  if (pattern === undefined) return undefined;
  if (pattern?.type === "Literal" && typeof pattern.value === "string") return [pattern.value];
  if (pattern?.type !== "ArrayExpression") return null;
  const patterns: string[] = [];
  for (const element of pattern.elements) {
    if (element?.type !== "Literal" || typeof element.value !== "string") return null;
    patterns.push(element.value);
  }
  return patterns;
}

/** The prefix Nuxt UI registers its components under, or undefined when Doctor cannot read it. */
export function nuxtUiPrefix(ctx: RuleContext, appRoot: string) {
  const appPrefix = readLiteralNuxtOption(ctx, appRoot, "ui", "prefix");
  if (appPrefix !== undefined) return appPrefix ?? undefined;
  if (hasUnresolvedNuxtLayers(ctx, appRoot)) return undefined;
  let prefix: string | undefined;
  for (const name of appNuxtLayerNames(ctx, appRoot)) {
    const root = join(appRoot, "layers", name);
    if (NUXT_LAYER_OPTIONS.some((key) => readMainNuxtOption(ctx, root, key) !== undefined))
      return undefined;
    const layerPrefix = literalNuxtString(readMainNuxtOption(ctx, root, "ui", "prefix"));
    if (layerPrefix === undefined) continue;
    if (layerPrefix === null || (prefix !== undefined && layerPrefix !== prefix)) return undefined;
    prefix = layerPrefix;
  }
  return prefix ?? "U";
}

function appNuxtLayerNames(ctx: RuleContext, appRoot: string) {
  return autoRegisteredNuxtLayers(appRoot, ctx.fs).filter((name) => !name.startsWith("."));
}

function hasUnresolvedNuxtLayers(ctx: RuleContext, root: string) {
  return NUXT_LAYER_OPTIONS.some((key) => readNuxtOption(ctx, root, key) !== undefined);
}

function readLiteralNuxtOption(ctx: RuleContext, root: string, key: string, nested?: string) {
  return literalNuxtString(readNuxtOption(ctx, root, key, nested));
}

function literalNuxtString(option: ReturnType<typeof readMainNuxtOption>) {
  if (option === undefined) return undefined;
  return option?.type === "Literal" && typeof option.value === "string" ? option.value : null;
}

function readNuxtOption(ctx: RuleContext, root: string, key: string, nested?: string) {
  const main = readMainNuxtOption(ctx, root, key, nested);
  if (main === null || (main?.type === "Literal" && typeof main.value === "string")) return main;
  if (nuxtRcMaySetOption(ctx, root, key, nested)) return null;
  const workspace = nuxtRcWorkspaceRoot(ctx.fs, root);
  if (workspace && workspace !== root && nuxtRcMaySetOption(ctx, workspace, key, nested))
    return null;
  return main;
}

function nuxtRcWorkspaceRoot(fs: RuleFileSystem, appRoot: string): string | undefined {
  const contains = (root: string, names: string[]) =>
    names.some((name) => fs.stat(join(root, name))?.isFile());
  let workspace: string | undefined;
  let git: string | undefined;
  let lockfile: string | undefined;
  let pkg: string | undefined;
  for (let root = appRoot; root !== dirname(root); root = dirname(root)) {
    if (contains(root, WORKSPACE_FILES)) workspace = root;
    if (!git && fs.stat(join(root, ".git/config"))?.isFile()) git = root;
    if (contains(root, LOCKFILES)) lockfile = root;
    if (contains(root, PACKAGE_FILES)) pkg = root;
    if (root.endsWith("/node_modules")) break;
  }
  return workspace ?? git ?? lockfile ?? pkg;
}

function nuxtRcMaySetOption(ctx: RuleContext, root: string, key: string, nested?: string) {
  const file = join(root, ".nuxtrc");
  const text = ctx.fs.readText(file);
  if (text === undefined) return ctx.fs.exists(file);
  const path = nested ? `${key}.${nested}` : key;
  return text.split(/[\r\n]/).some((line) => {
    const assignment = /^\s*([^\s=]+)\s*=/.exec(line)?.[1];
    if (!assignment) return false;
    const rcPath = assignment.replace(/\[\]$/, "");
    return rcPath === key || rcPath === path || rcPath.startsWith(`${path}.`);
  });
}

function readMainNuxtOption(ctx: RuleContext, root: string, key: string, nested?: string) {
  for (const ext of NUXT_CONFIG_SCRIPT_EXTENSIONS) {
    const file = join(root, `nuxt.config.${ext}`);
    const text = ctx.fs.readText(file);
    if (text === undefined) {
      if (ctx.fs.exists(file)) return null;
      continue;
    }
    return readExportedNuxtOption(file, text, key, nested);
  }
  if (
    NUXT_CONFIG_DATA_EXTENSIONS.some((ext) => ctx.fs.exists(join(root, `nuxt.config.${ext}`))) ||
    ctx.fs
      .readDir(join(root, ".config"))
      ?.some(({ name }) => /^nuxt(?:\.config)?(?:\.|$)/.test(name))
  )
    return null;
}
