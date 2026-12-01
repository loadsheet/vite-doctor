import { join, relative, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { unwrapExpression } from "../../../../core/internal/nuxt-module-inventory.js";
import { autoRegisteredNuxtLayers } from "../../../../core/internal/runtime-graph.js";
import { parseScriptResult } from "../../../../core/internal/script.js";
import type { AnyNode } from "../../../../core/rule-authoring.js";
import { NUXT_CONFIG_FILES, inferNuxtAppSourceDirectory } from "./app-source-directory.js";
import { NUXT_APP_DIRS, createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";

export const preferAppDirectoryPlacement = createRule({
  meta: {
    id: "nuxt/project/prefer-app-directory-placement",
    title: "Place app directories under app/",
    category: "architecture",
    severity: "info",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/guide/directory-structure/app",
    cacheScope: "none",
    requires: { nuxt: true, crossFile: true },
  },
  async create(ctx) {
    if (nuxtMajor(ctx.project.nuxt?.version ?? ctx.project.nuxtVersion) < 4) return;
    if (isExternalComponentRoot(ctx.file.relativePath, ctx.project.nuxt?.modules)) return;
    const [first] = ctx.file.relativePath.split("/");
    if (!first || !NUXT_APP_DIRS.has(first)) return;
    const evidence = placementEvidence(ctx);
    if (!evidence || evidence.registered.has(ctx.file.path) || evidence.configured.has(first))
      return;
    if (await importedOutsideApp(ctx, evidence.source)) return;
    let reported = false;
    const reportOnce = () => {
      if (reported) return;
      reported = true;
      ctx.report(
        diagnostics.NUXT0044({
          why: `Nuxt uses app/ as its source directory. Root ${first}/ is outside the conventional app tree.`,
          fix: `Move ${ctx.file.relativePath} to app/${ctx.file.relativePath} if Nuxt should discover it there.`,
        }),
        {
          ruleId: "nuxt/project/prefer-app-directory-placement",
          severity: "info",
          category: "architecture",
          file: ctx.file.path,
        },
      );
    };
    return {
      SFC: reportOnce,
      Program() {
        reportOnce();
      },
    };
  },
});

/** Root directories each Nuxt registration source can point at. */
const REGISTERS: Record<string, string[]> = {
  components: ["components"],
  imports: ["composables", "utils"],
  pages: ["pages"],
  plugins: ["plugins"],
};

/** Config `dir` keys that move a directory Nuxt scans. `app` moves all of them. */
const DIR_OPTIONS = new Set(["assets", "layouts", "middleware", "pages", "plugins"]);

/** Kit utilities and hooks a module or config hook uses to register a directory or its files. */
const REGISTRATION_CALLS: Array<[RegExp, string[] | "all"]> = [
  [/\baddComponents?Dir\b|\baddComponent\s*\(|['"]components:(?:dirs|extend)['"]/, ["components"]],
  [
    /\baddImports(?:Dir|Sources)?\s*\(|['"]imports:(?:dirs|extend|sources)['"]/,
    ["composables", "utils"],
  ],
  [/\bextendPages\s*\(|['"]pages:(?:extend|resolved)['"]/, ["pages"]],
  [/\baddPlugin(?:Template)?\s*\(/, ["plugins"]],
  [/\baddLayout\s*\(/, ["layouts"]],
  [/\baddRouteMiddleware\s*\(/, ["middleware"]],
  [/['"]app:(?:resolve|templates)['"]/, "all"],
];

/** Options that move the source directory itself or add layers that can. */
const SOURCE_OPTIONS = new Set(["srcDir", "rootDir", "extends", "theme"]);

interface PlacementEvidence {
  /** The source directory Nuxt uses, always the root `app/` here. */
  source: string;
  /** First path segments of root directories that config, a layer or a local module registers. */
  configured: Set<string>;
  /** Files a current Nuxt manifest registered. */
  registered: Set<string>;
}

function placementEvidence(ctx: RuleContext): PlacementEvidence | null {
  const key = "nuxt:app-directory-placement:evidence";
  const cached = ctx.cache.get<PlacementEvidence | null>(key);
  if (cached !== undefined) return cached;
  const evidence = readPlacementEvidence(ctx);
  ctx.cache.set(key, evidence);
  return evidence;
}

/**
 * Evidence that Nuxt uses `app/` as its source directory and which root directories something
 * else registers. Null when Doctor cannot tell where the source directory is. A plain `modules`
 * list is not evidence: modules from packages register their own files, and local ones are read.
 */
function readPlacementEvidence(ctx: RuleContext): PlacementEvidence | null {
  const { root, nuxt } = ctx.project;
  const app = join(root, "app");
  const configured = new Set<string>();
  const registered = new Set<string>();
  const manifest = nuxt?.manifest?.isCurrent ? nuxt.manifest : undefined;

  const config = readPlacementConfig(ctx, root);
  if (!config) return null;
  const rc = readNuxtrc(ctx, root);
  if (!rc) return null;
  if (!addRegistrations(configured, [...config.options.keys(), ...rc], config.options)) return null;
  if (!addCalls(configured, config.text)) return null;

  for (const file of localModuleFiles(ctx, root, config.options.get("modules"))) {
    if (!addCalls(configured, ctx.fs.readText(file) ?? "")) return null;
  }

  if (rc.some((key) => SOURCE_OPTIONS.has(key))) return null;
  const rootDir = config.options.get("rootDir");
  if (rootDir && (!isString(rootDir) || resolve(root, rootDir.value) !== root)) return null;
  // A current manifest already resolved what layers contribute.
  const layers = manifest ? [] : layerRoots(ctx, root, config.options);
  if (!layers) return null;
  for (const layer of layers) {
    const layerConfig = readPlacementConfig(ctx, layer);
    if (!layerConfig || layerConfig.options.has("extends") || layerConfig.options.has("theme"))
      return null;
    if (layerConfig.options.has("srcDir") || layerConfig.options.has("rootDir")) return null;
    if (!addRegistrations(configured, [...layerConfig.options.keys()], layerConfig.options))
      return null;
    if (!addCalls(configured, layerConfig.text)) return null;
  }
  const srcDir = config.options.get("srcDir");
  if (srcDir && !isString(srcDir)) return null;
  const source = srcDir?.value
    ? resolve(root, srcDir.value as string)
    : inferNuxtAppSourceDirectory(ctx, root);
  if (source !== app) return null;
  if (manifest) {
    if (nuxt!.appDir !== app) return null;
    for (const file of [
      ...(manifest.pages ?? []).flatMap(({ file, parentFile }) => [file, parentFile]),
      ...Object.values(manifest.resolvedApp?.layouts ?? {}),
      ...Array.from(nuxt!.components.values(), ({ file }) => file),
      ...manifest.pluginFiles,
      ...(manifest.middleware ?? []).map(({ path }) => path),
      ...(manifest.scannedComposableFiles ?? []),
    ]) {
      if (file) registered.add(resolve(root, file));
    }
  }
  return { source: app, configured, registered };
}

/**
 * Whether server, module or other non-app code loads the file. Moving it under `app/` would put
 * app code in their import path, so the root placement is deliberate.
 */
async function importedOutsideApp(ctx: RuleContext, source: string) {
  const graph = await ctx.inventory.importGraph();
  const { root } = ctx.project;
  return graph.importersOf(resolve(root, ctx.file.path)).some(({ from, typeOnly }) => {
    if (typeOnly || from === source || from.startsWith(`${source}/`)) return false;
    const path = relative(root, from);
    const [first] = path.split("/");
    return (
      !NUXT_APP_DIRS.has(first!) && !/^(?:app|error)\.vue$/i.test(path) && !TEST_PATH.test(path)
    );
  });
}

const TEST_PATH = /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.(?:spec|test)\.[cm]?[jt]sx?$/;

function isString(node: AnyNode): node is AnyNode & { value: string } {
  return node.type === "Literal" && typeof node.value === "string";
}

/** Adds directories that registration options name. False when `dir` cannot be read. */
function addRegistrations(configured: Set<string>, keys: string[], options: Map<string, AnyNode>) {
  for (const key of keys) {
    const [top, sub] = key.split(".");
    if (top === "hooks") continue;
    for (const dir of REGISTERS[top!] ?? []) configured.add(dir);
    if (top !== "dir") continue;
    if (sub) {
      if (sub === "app") return false;
      if (DIR_OPTIONS.has(sub)) configured.add(sub);
      continue;
    }
    const value = options.get("dir");
    if (!value) continue;
    if (value.type !== "ObjectExpression") return false;
    for (const property of value.properties) {
      const name =
        property.type === "Property" && !property.computed
          ? (property.key.name ?? property.key.value)
          : undefined;
      if (typeof name !== "string" || name === "app") return false;
      if (DIR_OPTIONS.has(name)) configured.add(name);
    }
  }
  return true;
}

/** Adds directories registered through Kit calls or hooks in `text`. False when `app:resolve` can. */
function addCalls(configured: Set<string>, text: string) {
  for (const [pattern, dirs] of REGISTRATION_CALLS) {
    if (!pattern.test(text)) continue;
    if (dirs === "all") return false;
    for (const dir of dirs) configured.add(dir);
  }
  return true;
}

/** Top-level keys of the project `.nuxtrc`, or null when it cannot be read. */
function readNuxtrc(ctx: RuleContext, root: string): string[] | null {
  const file = join(root, ".nuxtrc");
  if (!ctx.fs.exists(file)) return [];
  const text = ctx.fs.readText(file);
  if (text === undefined) return null;
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split("=")[0]!.trim().replace(/\[\]$/, ""));
}

/** Local layer roots: `extends`, `theme`, and auto-registered `layers/*`. Null when one is remote. */
function layerRoots(ctx: RuleContext, root: string, options: Map<string, AnyNode>) {
  const roots = autoRegisteredNuxtLayers(root, ctx.fs).map((name) => join(root, "layers", name));
  for (const key of ["extends", "theme"]) {
    const value = options.get(key);
    if (!value) continue;
    const entries = value.type === "ArrayExpression" ? value.elements : [value];
    for (const entry of entries) {
      const node = unwrapExpression(entry?.type === "ArrayExpression" ? entry.elements[0] : entry);
      if (!node || !isString(node) || !/^\.{1,2}\//.test(node.value)) return null;
      roots.push(resolve(root, node.value));
    }
  }
  return [...new Set(roots)].filter((layer) => layer !== root);
}

/** Source files of local modules: root `modules/` and relative entries of the `modules` option. */
function localModuleFiles(ctx: RuleContext, root: string, modules: AnyNode | undefined): string[] {
  const files: string[] = [];
  const directory = join(root, "modules");
  for (const entry of ctx.fs.readDir(directory) ?? []) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...moduleEntry(ctx, path));
    else if (MODULE_FILE.test(entry.name)) files.push(path);
  }
  for (const element of modules?.type === "ArrayExpression" ? modules.elements : []) {
    const node = unwrapExpression(
      element?.type === "ArrayExpression" ? element.elements[0] : element,
    );
    if (node && isString(node) && /^(?:\.{1,2}|~~?)\//.test(node.value)) {
      files.push(...moduleEntry(ctx, resolve(root, node.value.replace(/^~~?\//, "./"))));
    }
  }
  return files;
}

const MODULE_FILE = /\.(?:[cm]?[jt]s)$/;

function moduleEntry(ctx: RuleContext, path: string): string[] {
  if (MODULE_FILE.test(path) && ctx.fs.exists(path)) return [path];
  for (const candidate of ["", "/index"].flatMap((suffix) =>
    ["ts", "js", "mjs", "mts"].map((extension) => `${path}${suffix}.${extension}`),
  )) {
    if (ctx.fs.exists(candidate)) return [candidate];
  }
  return [];
}

interface PlacementConfig {
  options: Map<string, AnyNode>;
  text: string;
}

function readPlacementConfig(ctx: RuleContext, root: string): PlacementConfig | null {
  const entries = ctx.fs.readDir(root);
  if (!entries) return null;
  const files = entries.filter(
    ({ name }) => name === "nuxt.config" || name.startsWith("nuxt.config."),
  );
  const options = new Map<string, AnyNode>();
  if (!files.length) return { options, text: "" };
  if (files.length !== 1 || !NUXT_CONFIG_FILES.includes(files[0]!.name)) return null;
  const file = join(root, files[0]!.name);
  const text = ctx.fs.readText(file);
  if (text === undefined) return null;
  const { ast, errors } = parseScriptResult(file, text);
  if (!ast || errors.length || !Array.isArray(ast.body)) return null;
  let config = unwrapExpression(
    ast.body.find((node) => node.type === "ExportDefaultDeclaration")?.declaration,
  );
  if (
    config?.type === "CallExpression" &&
    config.callee?.type === "Identifier" &&
    config.callee.name === "defineNuxtConfig"
  ) {
    config = unwrapExpression(config.arguments[0]);
  }
  return config?.type === "ObjectExpression" && readOptions(config, options, 0)
    ? { options, text }
    : null;
}

/**
 * Reads plain config keys into `options`. Environment overrides such as `$production` add their
 * keys too, unless they move the source directory, since Doctor does not know which one applies.
 */
function readOptions(config: AnyNode, options: Map<string, AnyNode>, depth: number): boolean {
  for (const property of config.properties) {
    if (
      property.type !== "Property" ||
      property.computed ||
      property.kind !== "init" ||
      property.method
    )
      return false;
    const key = property.key.name ?? property.key.value;
    if (typeof key !== "string" || key === "__proto__") return false;
    const value = unwrapExpression(property.value);
    if (key === "$meta") continue;
    if (key.startsWith("$")) {
      if (depth > 0 || value?.type !== "ObjectExpression") return false;
      const blocks =
        key === "$env"
          ? value.properties.map((env: AnyNode) =>
              env.type === "Property" ? unwrapExpression(env.value) : undefined,
            )
          : [value];
      for (const block of blocks) {
        if (block?.type !== "ObjectExpression" || !readOptions(block, options, 1)) return false;
      }
      continue;
    }
    if (depth > 0 && (SOURCE_OPTIONS.has(key) || key === "dir")) return false;
    if (!options.has(key)) options.set(key, value);
  }
  return true;
}

function isExternalComponentRoot(
  relativePath: string,
  modules: Array<{ name: string }> | undefined,
) {
  if (!relativePath.startsWith("components/ui/")) return false;
  return modules?.some((module) => module.name === "shadcn-nuxt") ?? false;
}

function nuxtMajor(version?: string): number {
  return Number(version?.match(/\d+/)?.[0] ?? 4);
}
