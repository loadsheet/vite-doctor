import { SUPPORTED_EXTENSIONS } from "c12";
import { dirname, join, relative, resolve } from "pathe";
import { minVersion, satisfies, valid, validRange } from "semver";
import type { RuleContext } from "../../../../core/index.js";
import { nuxtRegistrationFilter } from "../../../../core/internal/nuxt-inventory.js";
import { readExportedNuxtOption } from "../../../../core/internal/runtime-graph.js";
import { scopeDialect, scriptScope } from "../../../../core/internal/script-scope.js";
import { isAnalyzableScript } from "./composable-analysis.js";
import { isNuxtAppExport } from "./nuxt-app-binding.js";
import type { AnyNode } from "./shared.js";

export function supportsNuxtDataFactories(ctx: RuleContext): boolean {
  const nuxt = ctx.project.nuxt;
  const runtime = ctx.project.runtimeGraph?.packages.nuxt;
  if (runtime?.state === "resolved" && runtime.version)
    return satisfies(runtime.version, ">=4.4.0");
  const preparedVersion = nuxt?.manifest?.isCurrent && valid(nuxt.version);
  const declaredRange = runtime?.declaration && validRange(runtime.declaration);
  const version = preparedVersion || (declaredRange && minVersion(declaredRange));
  return !!version && satisfies(version, ">=4.4.0");
}

export function nuxtDataCallBinding(
  ctx: RuleContext,
  node: AnyNode,
  name: string,
): boolean | undefined {
  const nuxt = ctx.project.nuxt;
  if (!nuxt || node.callee?.type !== "Identifier") return false;
  const scope = scriptScope(ctx, ctx.file.text, scopeDialect(ctx.file.path));
  const reference =
    scope &&
    [...scope.references.values()].find((ref) => ref.identifier.range[0] === node.callee.start);
  const module = name.endsWith("Fetch") ? "composables/fetch" : "composables/asyncData";
  if (!reference || !isNuxtAppExport(reference, nuxt, name, module)) return false;
  if (reference.resolved || nuxt.autoImportsAuthoritative) return true;
  const enabled = sourceFlag(ctx, ctx.project.root, "imports", "autoImport");
  if (enabled === false) return false;
  return enabled === true && hasStaticRootConfig(ctx, ctx.project.root) ? true : undefined;
}

export function dataFactoryExport(node: AnyNode) {
  const expression = node.__doctorParent?.type === "ChainExpression" ? node.__doctorParent : node;
  const declarator = expression.__doctorParent;
  if (declarator?.type === "ExportDefaultDeclaration")
    return { name: "default", exported: node.type === "CallExpression" };
  if (
    declarator?.type !== "VariableDeclarator" ||
    declarator.init !== expression ||
    declarator.id?.type !== "Identifier"
  )
    return { name: undefined, exported: false };
  const name = declarator.id.name;
  return { name, exported: node.type === "CallExpression" && isExported(declarator, name) };
}

export function isKeyedComposableRegistered(ctx: RuleContext, composable: string): boolean {
  const file = withoutExtension(ctx.file.path);
  return (ctx.project.nuxt?.manifest?.keyedComposables ?? []).some(
    (entry) =>
      entry.name === composable && (!entry.source || withoutExtension(entry.source) === file),
  );
}

function withoutExtension(path: string): string {
  return path.replace(/\.[^./]+$/, "");
}

function isExported(declarator: AnyNode, name: string): boolean {
  const declaration = declarator.__doctorParent;
  if (declaration?.type !== "VariableDeclaration") return false;
  const parent = declaration.__doctorParent;
  if (parent?.type === "ExportNamedDeclaration") return true;
  if (parent?.type !== "Program") return false;
  return parent.body.some(
    (statement: AnyNode) =>
      statement.type === "ExportNamedDeclaration" &&
      !statement.source &&
      statement.exportKind !== "type" &&
      statement.specifiers?.some(
        (specifier: AnyNode) =>
          specifier.type === "ExportSpecifier" &&
          specifier.exportKind !== "type" &&
          specifier.exported?.type === "Identifier" &&
          specifier.local?.type === "Identifier" &&
          specifier.local.name === name,
      ),
  );
}

export function nuxtDataFactoryScan(ctx: RuleContext): boolean | "ignored" | undefined {
  if (!isAnalyzableScript(ctx)) return false;
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return false;
  const root = ctx.project.root;
  const prepared = nuxt.manifest?.isCurrent === true;
  const layers: typeof nuxt.layers = prepared ? nuxt.layers : [{ root, priority: 0 }];
  const main = layers.find((layer) => layer.priority === 0);
  const mainRoot = resolve(root, main?.root ?? root);
  const knownRoot = prepared || hasStaticRootConfig(ctx, mainRoot);
  const includes = knownRoot
    ? scanFilter(
        ctx,
        mainRoot,
        layers.map((entry) => resolve(root, entry.root)),
      )?.(ctx.file.path)
    : undefined;
  if (includes === false) return "ignored";

  const globalScan =
    nuxt.manifest?.compilerScan ??
    main?.compilerScan ??
    sourceFlag(ctx, mainRoot, "compiler", "scan");
  if (globalScan === false) return false;
  if (!dirname(ctx.file.path).split("/").includes("composables")) return false;
  if (!knownRoot) return;

  let unknown = false;
  for (const layer of layers) {
    const layerRoot = resolve(root, layer.root);
    const scan = layer.compilerScan ?? sourceFlag(ctx, layerRoot, "compiler", "scan");
    if (scan === false) continue;
    const srcDir = layer.srcDir
      ? resolve(root, layer.srcDir)
      : layerRoot === mainRoot
        ? sourceDir(ctx, mainRoot, prepared ? nuxt.appDir : defaultSourceDir(ctx, mainRoot))
        : undefined;
    if (!srcDir) {
      unknown = true;
      continue;
    }
    const path = relative(join(srcDir, "composables"), ctx.file.path);
    if (
      !path ||
      path.startsWith("../") ||
      path === ".." ||
      path.split("/").some((part) => part.startsWith("."))
    )
      continue;
    if (globalScan === undefined || scan === undefined || includes === undefined) {
      unknown = true;
      continue;
    }
    return true;
  }
  return unknown ? undefined : false;
}

export async function hasRuntimeImporter(ctx: RuleContext): Promise<boolean> {
  const graph = await ctx.inventory.importGraph();
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return false;
  const root = ctx.project.root;
  const layers = nuxt.layers.map((entry) => resolve(root, entry.root));
  const mainRoot = resolve(root, nuxt.layers.find((layer) => layer.priority === 0)?.root ?? root);
  const included = scanFilter(ctx, mainRoot, layers);
  const manifest = nuxt.manifest?.isCurrent ? nuxt.manifest : undefined;
  const entries = new Set(
    [
      ...(manifest?.pluginFiles ?? []),
      ...(manifest?.resolvedPlugins ?? []).map(({ file }) => file),
      ...(manifest?.resolvedComponents ?? []).map(({ file }) => file),
      ...(manifest?.pages ?? []).map(({ file }) => file),
      ...(manifest?.resolvedMiddleware ?? []),
      ...(manifest?.resolvedAppCurrent?.mainComponent ? [manifest.resolvedApp?.mainComponent] : []),
      ...Object.values(
        manifest?.resolvedAppCurrent?.layouts ? (manifest.resolvedApp?.layouts ?? {}) : {},
      ),
    ].flatMap((file) => (file ? [resolve(root, file)] : [])),
  );
  const sourceAppDir = manifest
    ? undefined
    : sourceDir(ctx, mainRoot, defaultSourceDir(ctx, mainRoot));
  const sourceDirs = manifest
    ? [nuxt.appDir, ...nuxt.layers.flatMap((layer) => (layer.srcDir ? [layer.srcDir] : []))]
    : [sourceAppDir];
  const pages =
    sourceAppDir && included
      ? cached(ctx, `nuxt:data-factory-page-entries:${mainRoot}`, () =>
          conventionalPageEntries(ctx, mainRoot, sourceAppDir, included),
        )
      : undefined;
  const isEntry = (file: string) => {
    const includedFile = included?.(file);
    return (
      includedFile !== false &&
      (entries.has(file) ||
        pages?.has(file) ||
        sourceDirs.some(
          (dir) => dir && /^(?:(?:app|error)\.vue$|layouts\/.*\.vue$)/.test(relative(dir, file)),
        ))
    );
  };

  const reachable = [ctx.file.path];
  const seen = new Set(reachable);
  for (const target of reachable) {
    for (const edge of graph.importersOf(target)) {
      if (
        edge.typeOnly ||
        edge.autoImportBundle === "nitro" ||
        seen.has(edge.from) ||
        (edge.requiresVerbatimModuleSyntax && !preservesValueImports(ctx, mainRoot))
      )
        continue;
      if (isEntry(edge.from)) return true;
      seen.add(edge.from);
      reachable.push(edge.from);
    }
  }
  return false;
}

function conventionalPageEntries(
  ctx: RuleContext,
  root: string,
  appDir: string,
  included: (file: string) => boolean,
) {
  if (!hasStaticRootConfig(ctx, root)) return;
  if (
    ["hooks", "router", "alias", "future", "theme", "_modules"].some(
      (option) => sourceOption(ctx, root, option) !== undefined,
    )
  )
    return;
  const modules = sourceOption(ctx, root, "modules");
  if (modules !== undefined && !(modules?.type === "ArrayExpression" && !modules.elements.length))
    return;
  if (sourceOption(ctx, root, "dir", "modules") !== undefined) return;
  for (const dir of new Set([root, appDir])) {
    if (ctx.fs.exists(join(dir, "modules"))) return;
    const files = ctx.fs.readDir(dir);
    if (!files || files.some(({ name }) => name.startsWith("router.options."))) return;
  }
  const pages = sourceOption(ctx, root, "pages");
  if (pages?.type === "ObjectExpression") {
    const enabled = sourceOption(ctx, root, "pages", "enabled");
    if (enabled !== undefined && !(enabled?.type === "Literal" && enabled.value === true)) return;
    if (sourceOption(ctx, root, "pages", "pattern") !== undefined) return;
  } else if (pages !== undefined && !(pages?.type === "Literal" && pages.value === true)) {
    return;
  }
  const extensions = new Set([
    ".vue",
    ".mjs",
    ".js",
    ".cjs",
    ".mts",
    ".ts",
    ".cts",
    ".tsx",
    ".jsx",
  ]);
  const extraExtensions = sourceOption(ctx, root, "extensions");
  if (extraExtensions !== undefined && extraExtensions?.type !== "ArrayExpression") return;
  for (const entry of extraExtensions?.elements ?? []) {
    if (
      entry?.type !== "Literal" ||
      typeof entry.value !== "string" ||
      !/^\.\w+$/.test(entry.value)
    )
      return;
    extensions.add(entry.value);
  }
  const dir = sourceOption(ctx, root, "dir", "pages");
  if (dir !== undefined && !(dir?.type === "Literal" && typeof dir.value === "string")) return;
  const pagesDir = resolve(appDir, dir?.value || "pages");
  const files = ctx.fs.readDirRecursive(pagesDir);
  if (!files) return;

  const entries = new Map<string, string | undefined>();
  for (const path of files) {
    const ext = path.slice(path.lastIndexOf("."));
    if (!extensions.has(ext)) continue;
    const file = join(pagesDir, path);
    if (!included(file) || !ctx.fs.stat(file)?.isFile()) continue;
    const stem = path.slice(0, -ext.length).replace(/\.(?:client|server)$/, "");
    if (!/^[\w-]+(?:\/[\w-]+)*$/.test(stem)) return;
    const text = ctx.fs.readText(file);
    if (text === undefined || /\bdefinePageMeta\b/.test(text)) return;
    const name = stem.replace(/(?:^|\/)index$/, "").replaceAll("/", "-");
    entries.set(
      name,
      entries.has(name) || !path.endsWith(".vue") || path.endsWith(".server.vue")
        ? undefined
        : file,
    );
  }
  return new Set([...entries.values()].filter((file) => file !== undefined));
}

function preservesValueImports(ctx: RuleContext, root: string): boolean {
  for (const config of ["appTsConfig", "tsConfig"]) {
    const option = sourceOption(ctx, root, "typescript", [
      config,
      "compilerOptions",
      "verbatimModuleSyntax",
    ]);
    if (option !== undefined) return option?.type === "Literal" && option.value === true;
  }
  return hasStaticRootConfig(ctx, root);
}

function defaultSourceDir(ctx: RuleContext, root: string): string {
  const app = join(root, "app");
  return ctx.fs.exists(app) ? app : root;
}

function hasStaticRootConfig(ctx: RuleContext, root: string): boolean {
  return cached(
    ctx,
    `nuxt:data-factory-static-root:${root}`,
    () =>
      ["extends", "rootDir"].every((option) => sourceOption(ctx, root, option) === undefined) &&
      !ctx.fs.exists(join(root, ".nuxtrc")) &&
      !ctx.fs.exists(join(root, "layers")),
  );
}

function sourceDir(ctx: RuleContext, root: string, fallback: string): string | undefined {
  const option = sourceOption(ctx, root, "srcDir");
  if (option === undefined) return fallback;
  if (option?.type === "Literal" && typeof option.value === "string")
    return option.value ? resolve(root, option.value) : fallback;
}

function sourceFlag(ctx: RuleContext, root: string, parent: string, name: string) {
  const option = sourceOption(ctx, root, parent, name);
  if (option === undefined) return true;
  if (option?.type === "Literal" && typeof option.value === "boolean") return option.value;
}

function sourceOption(
  ctx: RuleContext,
  root: string,
  name: string,
  nested?: string | readonly string[],
) {
  const config = cached(ctx, `nuxt:data-factory-config:${root}`, () => readConfig(ctx, root));
  if (config === null) return null;
  if (!config) return;
  const key = typeof nested === "string" ? nested : (nested?.join(".") ?? "");
  return cached(ctx, `nuxt:data-factory-option:${root}:${name}:${key}`, () =>
    readExportedNuxtOption(config.file, config.text, name, nested, true),
  );
}

function readConfig(ctx: RuleContext, root: string) {
  for (const base of ["nuxt.config", ".config/nuxt", ".config/nuxt.config"]) {
    for (const suffix of ["", "/index"]) {
      for (const ext of ["", ...SUPPORTED_EXTENSIONS]) {
        const file = join(root, `${base}${suffix}${ext}`);
        if (!ctx.fs.stat(file)?.isFile()) continue;
        if (ext && !/^[.][cm]?[jt]s$/.test(ext)) return null;
        const text = ctx.fs.readText(file);
        return text === undefined ? null : { file, text };
      }
    }
  }
}

function scanFilter(ctx: RuleContext, root: string, layerRoots: string[]) {
  return cached(ctx, `nuxt:data-factory-scan-filter:${root}`, () => {
    const resolved = ctx.project.nuxt?.manifest?.appRegistrationIgnore;
    if (resolved) return nuxtRegistrationFilter(root, resolved);
    const ignorePath = join(root, ".nuxtignore");
    const ignoreFile = ctx.fs.readText(ignorePath);
    if (ignoreFile === undefined && ctx.fs.exists(ignorePath)) return;
    const prefix = sourceOption(ctx, root, "ignorePrefix");
    if (prefix !== undefined && !(prefix?.type === "Literal" && typeof prefix.value === "string"))
      return;
    const configured = sourceOption(ctx, root, "ignore");
    if (configured !== undefined && configured?.type !== "ArrayExpression") return;
    const patterns = [
      `**/${prefix?.value || "-"}*.*`,
      "/vendor",
      "**/node-compile-cache",
      "**/test-results",
    ];
    for (const ext of ["js", "cts", "mts", "ts", "jsx", "tsx"]) {
      patterns.push(`**/*.stories.${ext}`, `**/*.spec.${ext}`, `**/*.test.${ext}`);
    }
    for (const item of configured?.elements ?? []) {
      if (item?.type !== "Literal" || typeof item.value !== "string" || /[{}]/.test(item.value))
        return;
      patterns.push(item.value);
    }
    if (sourceOption(ctx, root, "ignoreOptions") !== undefined) return;
    if (ignoreFile) patterns.push(...ignoreFile.trim().split(/\r?\n/));
    return nuxtRegistrationFilter(root, {
      patterns,
      layerRoots: layerRoots.sort((left, right) => right.length - left.length),
    });
  });
}

function cached<T>(ctx: RuleContext, key: string, read: () => T): T {
  const existing = ctx.cache.get<{ value: T }>(key);
  if (existing) return existing.value;
  const value = read();
  ctx.cache.set(key, { value });
  return value;
}
