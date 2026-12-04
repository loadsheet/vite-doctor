import type { StringLiteral } from "oxc-parser";
import { isAbsolute, join, relative, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { autoRegisteredNuxtLayers } from "../../../../core/internal/nuxt-config.js";
import { parseScriptResult } from "../../../../core/internal/script.js";
import { NUXT_CONFIG_FILES, inferNuxtAppSourceDirectory } from "./app-source-directory.js";
import { NUXT_APP_DIRS, createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import {
  defaultExportOf,
  literalValueOf,
  propertyName,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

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
    if (
      !evidence ||
      evidence.registered.has(ctx.file.path) ||
      evidence.configured.has(first) ||
      evidence.layerScanPrefixes.some((prefix) => ctx.file.path.startsWith(prefix))
    )
      return;
    if ((await nonAppRuntimeFiles(ctx, evidence)).has(ctx.file.path)) return;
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
  /** Layer scan paths where an absent manifest entry is not proof of non-registration. */
  layerScanPrefixes: string[];
  serverDirectories: Set<string>;
  modules: Set<string>;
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
  const layerScanPrefixes: string[] = [];
  const serverDirectories = new Set([join(root, "server")]);
  const modules = new Set<string>();
  const prepared = nuxt?.manifest?.isCurrent ? nuxt : undefined;

  const config = readPlacementConfig(ctx, root);
  if (!config) return null;
  const rootDir = config.options.get("rootDir");
  if (rootDir && (!isString(rootDir) || resolve(root, rootDir.value) !== root)) return null;
  const srcDir = config.options.get("srcDir");
  if (srcDir && !isString(srcDir)) return null;
  const source = srcDir?.value
    ? resolve(root, srcDir.value)
    : inferNuxtAppSourceDirectory(ctx, root);
  if (source !== app || (prepared && prepared.appDir !== app)) return null;
  const layers = layerRoots(ctx, root, config.options);
  if (!layers) return null;

  for (const directory of [root, ...layers]) {
    const authored = directory === root ? config : readPlacementConfig(ctx, directory);
    if (!authored) return null;
    const { options } = authored;
    if (directory !== root) {
      if (options.has("rootDir") || options.has("extends") || options.has("theme")) return null;
      if (options.has("srcDir")) {
        const preparedLayer = prepared?.layers.find(
          (layer) => resolve(root, layer.root) === directory,
        );
        if (!preparedLayer?.srcDir) return null;
        const layerSource = resolve(directory, preparedLayer.srcDir);
        for (const name of NUXT_APP_DIRS) {
          layerScanPrefixes.push(`${join(layerSource, name)}/`);
        }
      }
    }
    const rc = readNuxtrc(ctx, directory);
    if (!rc || rc.some(unreadNuxtrcOption)) return null;
    if (!addRegistrations(configured, options, rc) || !addCalls(configured, authored.text))
      return null;

    const serverDir = options.get("serverDir");
    if (serverDir && !isString(serverDir)) return null;
    const serverPath = serverDir?.value ?? "server";
    serverDirectories.add(resolve(directory, serverPath));

    const localFiles = localModuleFiles(ctx, directory, authored, root, source, config);
    if (!localFiles) return null;
    for (const file of localFiles) {
      if (modules.has(file)) continue;
      const text = ctx.fs.readText(file);
      if (text === undefined || !addCalls(configured, text)) return null;
      modules.add(file);
    }
  }
  if (prepared?.manifest) {
    const { manifest } = prepared;
    for (const layer of prepared.layers) {
      if (layer.serverDir) serverDirectories.add(resolve(layer.root, layer.serverDir));
    }
    for (const file of [
      ...(manifest.pages ?? []).flatMap(({ file, parentFile }) => [file, parentFile]),
      ...Object.values(manifest.resolvedApp?.layouts ?? {}),
      ...Array.from(prepared.components.values(), ({ file }) => file),
      ...manifest.pluginFiles,
      ...(manifest.resolvedPlugins ?? []).map(({ file }) => file),
      ...(manifest.middleware ?? []).map(({ path }) => path),
      ...(manifest.scannedComposableFiles ?? []),
    ]) {
      if (file) registered.add(resolve(root, file));
    }
  }
  return { source: app, configured, registered, layerScanPrefixes, serverDirectories, modules };
}

/**
 * Whether server, module or other non-app code loads the file. Moving it under `app/` would put
 * app code in their import path, so the root placement is deliberate.
 */
function nonAppRuntimeFiles(ctx: RuleContext, evidence: PlacementEvidence) {
  const key = "nuxt:app-directory-placement:non-app-runtime";
  const cached = ctx.cache.get<Promise<Set<string>>>(key);
  if (cached) return cached;
  const files = collectNonAppRuntimeFiles(ctx, evidence);
  ctx.cache.set(key, files);
  return files;
}

async function collectNonAppRuntimeFiles(ctx: RuleContext, evidence: PlacementEvidence) {
  const graph = await ctx.inventory.importGraph();
  const { root } = ctx.project;
  const entries = graph.files.filter((file) => {
    if (evidence.modules.has(file)) return true;
    const path = relative(root, file);
    if (TEST_PATH.test(path)) return false;
    for (const server of evidence.serverDirectories) {
      if (file.startsWith(`${server}/`)) return true;
    }
    if (file.startsWith(`${evidence.source}/`)) return false;
    const [first] = path.split("/");
    return !NUXT_APP_DIRS.has(first) && !/^(?:app|error)\.vue$/i.test(path);
  });
  const reached = new Set(entries);
  for (let file = entries.pop(); file !== undefined; file = entries.pop()) {
    for (const { to, typeOnly } of graph.importsOf(file)) {
      if (!to || typeOnly || reached.has(to)) continue;
      reached.add(to);
      entries.push(to);
    }
  }
  return reached;
}

const TEST_PATH = /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.(?:spec|test)\.[cm]?[jt]sx?$/;

function isString(node: Node): node is StringLiteral {
  return node.type === "Literal" && typeof node.value === "string";
}

/** Adds directories that registration options name. False when `dir` cannot be read. */
function addRegistrations(configured: Set<string>, options: Map<string, Node>, rc: string[]) {
  for (const key of [...options.keys(), ...rc]) {
    const [top, sub] = key.split(".");
    if (!sub && !rc.includes(key) && isConventionalRegistration(top, options.get(key))) continue;
    for (const dir of REGISTERS[top] ?? []) configured.add(dir);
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
        property.type === "Property" && !property.computed ? propertyName(property) : undefined;
      if (name === undefined || name === "app") return false;
      if (DIR_OPTIONS.has(name)) configured.add(name);
    }
  }
  return true;
}

function isConventionalRegistration(key: string, value: Node | undefined): boolean {
  return (
    ((key === "components" || key === "pages") && literalValueOf(value) === true) ||
    (key === "plugins" && value?.type === "ArrayExpression" && !value.elements.length) ||
    (key === "imports" && value?.type === "ObjectExpression" && !value.properties.length)
  );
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
    .map((line) => line.split("=")[0].trim().replace(/\[\]$/, ""));
}

function unreadNuxtrcOption(key: string): boolean {
  const [top = ""] = key.split(".");
  return (
    SOURCE_OPTIONS.has(top) ||
    top === "modules" ||
    top === "_modules" ||
    top === "serverDir" ||
    top === "hooks" ||
    top === "alias" ||
    top.startsWith("$") ||
    key === "dir" ||
    key.startsWith("dir.modules")
  );
}

/** Local layer roots: `extends`, `theme`, and auto-registered `layers/*`. Null when one is remote. */
function layerRoots(ctx: RuleContext, root: string, options: Map<string, Node>) {
  const roots = autoRegisteredNuxtLayers(root, ctx.fs).map((name) => join(root, "layers", name));
  for (const key of ["extends", "theme"]) {
    const value = options.get(key);
    if (!value) continue;
    const entries: (Node | null)[] = value.type === "ArrayExpression" ? value.elements : [value];
    for (const entry of entries) {
      if (entry?.type === "ArrayExpression" && entry.elements.length > 1) return null;
      const node = unwrapExpression(
        entry?.type === "ArrayExpression" ? entry.elements.at(0) : entry,
        TYPE_AND_PARENS,
      );
      if (!node || !isString(node) || !/^\.{1,2}\//.test(node.value)) return null;
      roots.push(resolve(root, node.value));
    }
  }
  return [...new Set(roots)].filter((layer) => layer !== root);
}

function localModuleFiles(
  ctx: RuleContext,
  layer: string,
  config: PlacementConfig,
  root: string,
  source: string,
  rootConfig: PlacementConfig,
): Set<string> | null {
  const files = new Set<string>();
  const dir = config.options.get("dir");
  const moduleProperty =
    dir?.type === "ObjectExpression"
      ? dir.properties.find((property) => propertyName(property) === "modules")
      : undefined;
  const moduleDir = moduleProperty?.type === "Property" ? moduleProperty.value : undefined;
  if (moduleDir && !isString(moduleDir)) return null;
  const directory = resolve(layer, moduleDir?.value || "modules");
  const entries = ctx.fs.readDir(directory);
  if (!entries && ctx.fs.exists(directory)) return null;
  for (const entry of entries ?? []) {
    const path = join(directory, entry.name);
    const stat = entry.isSymbolicLink() ? ctx.fs.stat(path) : entry;
    if (stat?.isDirectory()) {
      for (const ext of MODULE_EXTENSIONS) {
        const index = join(path, `index${ext}`);
        if (ctx.fs.exists(index)) files.add(index);
      }
    } else if (MODULE_FILE.test(entry.name)) files.add(path);
  }
  for (const list of config.moduleLists) {
    if (list.type !== "ArrayExpression") return null;
    for (const element of list.elements) {
      const entry = unwrapExpression(element, TYPE_AND_PARENS);
      const node = unwrapExpression(
        entry?.type === "ArrayExpression" ? entry.elements.at(0) : entry,
        TYPE_AND_PARENS,
      );
      if (!node || (node.type === "Literal" && !node.value)) continue;
      if (!isString(node)) return null;
      const specifier = node.value;
      if (specifier.startsWith("#")) return null;
      if (
        [config, rootConfig].some(({ options }) => aliasesModule(options.get("alias"), specifier))
      )
        return null;
      const alias = /^(~{1,2}|@{1,2})\//.exec(specifier)?.[0];
      const candidates = alias
        ? [resolve(alias.length === 2 ? source : root, specifier.slice(alias.length))]
        : /^(?:\.{1,2})\//.test(specifier) || isAbsolute(specifier)
          ? [resolve(layer, specifier), resolve(root, specifier)]
          : [];
      if (!candidates.length) continue;
      const entries = [...new Set(candidates)].flatMap((entry) => moduleEntries(ctx, entry));
      if (!entries.length || candidates.some((path) => ctx.fs.exists(join(path, "package.json"))))
        return null;
      for (const file of entries) files.add(file);
    }
  }
  return files;
}

function aliasesModule(aliases: Node | undefined, specifier: string): boolean {
  if (!aliases) return false;
  if (aliases.type !== "ObjectExpression") return true;
  return aliases.properties.some((property) => {
    if (property.type !== "Property" || property.computed) return true;
    const name = propertyName(property);
    return name !== undefined && (specifier === name || specifier.startsWith(`${name}/`));
  });
}

const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const MODULE_EXTENSIONS = [".ts", ".js", ".mts", ".mjs", ".cts", ".cjs", ".tsx", ".jsx"];

function moduleEntries(ctx: RuleContext, path: string): string[] {
  if (MODULE_FILE.test(path) && ctx.fs.stat(path)?.isFile()) return [path];
  return ["", "/nuxt", "/nuxt/index", "/module", "/module/index", "/index"]
    .flatMap((suffix) => MODULE_EXTENSIONS.map((extension) => `${path}${suffix}${extension}`))
    .filter((file) => ctx.fs.stat(file)?.isFile());
}

interface PlacementConfig {
  options: Map<string, Node>;
  moduleLists: Node[];
  text: string;
}

function readPlacementConfig(ctx: RuleContext, root: string): PlacementConfig | null {
  const entries = ctx.fs.readDir(root);
  if (!entries) return null;
  const files = entries.filter(
    ({ name }) => name === "nuxt.config" || name.startsWith("nuxt.config."),
  );
  const result: PlacementConfig = { options: new Map(), moduleLists: [], text: "" };
  if (!files.length) return result;
  const configFile = files.at(0);
  if (files.length !== 1 || !configFile || !NUXT_CONFIG_FILES.includes(configFile.name))
    return null;
  const file = join(root, configFile.name);
  const text = ctx.fs.readText(file);
  if (text === undefined) return null;
  result.text = text;
  const { ast, errors } = parseScriptResult(file, text);
  if (!ast || errors.length) return null;
  let config: Node | undefined = unwrapExpression(defaultExportOf(ast), TYPE_AND_PARENS);
  if (
    config?.type === "CallExpression" &&
    config.callee.type === "Identifier" &&
    config.callee.name === "defineNuxtConfig"
  ) {
    config = unwrapExpression(config.arguments.at(0), TYPE_AND_PARENS);
  }
  return config?.type === "ObjectExpression" && readOptions(config, result, 0) ? result : null;
}

/**
 * Reads plain config keys into `options`. Environment overrides such as `$production` add their
 * keys too, unless they move the source directory, since Doctor does not know which one applies.
 */
function readOptions(
  config: NodeOf<"ObjectExpression">,
  result: PlacementConfig,
  depth: number,
): boolean {
  for (const property of config.properties) {
    if (
      property.type !== "Property" ||
      property.computed ||
      property.kind !== "init" ||
      property.method
    )
      return false;
    const key = propertyName(property);
    if (key === undefined || key === "__proto__") return false;
    const value = unwrapExpression(property.value, TYPE_AND_PARENS);
    if (key === "$meta") continue;
    if (key.startsWith("$")) {
      if (depth > 0 || value.type !== "ObjectExpression") return false;
      const blocks =
        key === "$env"
          ? value.properties.map((env) =>
              env.type === "Property" ? unwrapExpression(env.value, TYPE_AND_PARENS) : undefined,
            )
          : [value];
      for (const block of blocks) {
        if (block?.type !== "ObjectExpression" || !readOptions(block, result, 1)) return false;
      }
      continue;
    }
    if (depth > 0 && (SOURCE_OPTIONS.has(key) || ["dir", "serverDir", "alias"].includes(key)))
      return false;
    if (key === "modules" || key === "_modules") result.moduleLists.push(value);
    if (!result.options.has(key) || !isConventionalRegistration(key, value))
      result.options.set(key, value);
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
