import { join, relative, resolve } from "pathe";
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

export function nuxtDataCallBinding(ctx: RuleContext, node: AnyNode, name: string): boolean {
  const nuxt = ctx.project.nuxt;
  if (!nuxt || node.callee?.type !== "Identifier") return false;
  const scope = scriptScope(ctx, ctx.file.text, scopeDialect(ctx.file.path));
  const reference =
    scope &&
    [...scope.references.values()].find((ref) => ref.identifier.range[0] === node.callee.start);
  if (
    reference &&
    !reference.resolved &&
    !nuxt.autoImportsAuthoritative &&
    (!sourceFlag(ctx, ctx.project.root, "imports", "autoImport") ||
      !hasStaticRootConfig(ctx, ctx.project.root))
  )
    return false;
  const module = name.endsWith("Fetch") ? "composables/fetch" : "composables/asyncData";
  return isNuxtAppExport(reference ?? undefined, nuxt, name, module);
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

export function inNuxtDataFactoryScan(ctx: RuleContext): boolean | undefined {
  if (!isAnalyzableScript(ctx)) return false;
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return false;
  const root = ctx.project.root;
  const layers: typeof nuxt.layers = nuxt.manifest?.isCurrent
    ? nuxt.layers
    : [{ root, priority: 0 }];
  const main = layers.find((layer) => layer.priority === 0);
  const mainRoot = resolve(root, main?.root ?? root);
  const globalScan =
    nuxt.manifest?.compilerScan ??
    main?.compilerScan ??
    sourceFlag(ctx, mainRoot, "compiler", "scan");
  if (globalScan !== true) return globalScan;
  if (!nuxt.manifest?.isCurrent && !hasStaticRootConfig(ctx, mainRoot)) return;

  let unknown = false;
  for (const layer of layers) {
    const layerRoot = resolve(root, layer.root);
    const srcDir = layer.srcDir
      ? resolve(root, layer.srcDir)
      : layerRoot === mainRoot
        ? sourceDir(
            ctx,
            mainRoot,
            nuxt.manifest?.isCurrent ? nuxt.appDir : defaultSourceDir(ctx, mainRoot),
          )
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
    const scan = layer.compilerScan ?? sourceFlag(ctx, layerRoot, "compiler", "scan");
    if (scan === false) continue;
    if (scan === undefined) {
      unknown = true;
      continue;
    }
    const includes = scanFilter(
      ctx,
      mainRoot,
      layers.map((entry) => resolve(root, entry.root)),
    );
    return includes?.(ctx.file.path);
  }
  return unknown ? undefined : false;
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

function sourceOption(ctx: RuleContext, root: string, name: string, nested?: string) {
  const config = cached(ctx, `nuxt:data-factory-config:${root}`, () => readConfig(ctx, root));
  if (config === null) return null;
  if (!config) return;
  return cached(ctx, `nuxt:data-factory-option:${root}:${name}:${nested ?? ""}`, () =>
    readExportedNuxtOption(config.file, config.text, name, nested),
  );
}

function readConfig(ctx: RuleContext, root: string) {
  for (const ext of ["ts", "mts", "js", "mjs", "cjs", "cts"]) {
    const file = join(root, `nuxt.config.${ext}`);
    const text = ctx.fs.readText(file);
    if (text !== undefined) return { file, text };
    if (ctx.fs.exists(file)) return null;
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
