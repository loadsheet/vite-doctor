import { join, resolve } from "pathe";
import { minVersion, satisfies, valid, validRange } from "semver";
import type { RuleContext } from "../../../../core/index.js";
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

export function inNuxtDataFactoryScan(ctx: RuleContext): boolean {
  if (!isAnalyzableScript(ctx)) return false;
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return false;
  const layers = nuxt.layers.map((layer) => ({
    ...layer,
    root: resolve(ctx.project.root, layer.root),
  }));
  const mainRoot = layers.find((layer) => layer.priority === 0)?.root ?? ctx.project.root;
  return layers.some((layer) => {
    const srcDir = layer.srcDir
      ? resolve(ctx.project.root, layer.srcDir)
      : layer.root === mainRoot
        ? nuxt.appDir
        : undefined;
    if (!srcDir || !ctx.file.path.startsWith(`${join(srcDir, "composables")}/`)) return false;
    return layer.compilerScan ?? compilerScanEnabled(ctx, layer.root);
  });
}

function compilerScanEnabled(ctx: RuleContext, root: string): boolean {
  const key = `nuxt:compiler-scan:${root}`;
  const cached = ctx.cache.get<boolean>(key);
  if (cached !== undefined) return cached;
  for (const ext of ["ts", "mts", "js", "mjs", "cjs", "cts"]) {
    const file = join(root, `nuxt.config.${ext}`);
    const text = ctx.fs.readText(file);
    if (text === undefined) continue;
    const value = readExportedNuxtOption(file, text, "compiler", "scan");
    const enabled = !(value?.type === "Literal" && value.value === false);
    ctx.cache.set(key, enabled);
    return enabled;
  }
  ctx.cache.set(key, true);
  return true;
}
