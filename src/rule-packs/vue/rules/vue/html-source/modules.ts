import type { ImportBindingDefinition } from "@typescript-eslint/scope-manager";
import type { ExportDefaultDeclarationKind, ModuleExportName } from "oxc-parser";
import { basename, dirname, extname, isAbsolute, join, resolve } from "pathe";
import { minVersion, validRange } from "semver";
import { parseDocument } from "yaml";
import { isFunctionNode } from "../../../../../core/ast.js";
import type { NuxtProjectInfo, RuleContext } from "../../../../../core/index.js";
import { appAliases, sourcePath } from "../../../../../core/internal/nuxt-import-paths.js";
import {
  analyzeScript,
  scopeDialect,
  type ScopeVariable,
} from "../../../../../core/internal/script-scope.js";
import {
  matchViteAlias,
  readStaticViteAliases,
  type StaticViteAlias,
} from "../../../../vite/rules/static-aliases.js";
import { readNuxtConfigObject } from "../i18n-locales.js";
import { indexScriptScope } from "../vue-api.js";
import { type HtmlSource, type Unit, TRUSTED, unknown, type TracerState } from "./state.js";
import { importBinding, moduleVariable, isLocalSpecifier } from "./syntax.js";
import { UNTRUSTED_CALLS, SCRIPT_EXTENSIONS, MAX_STEPS } from "./tables.js";
import { classify, classifyVariable } from "./values.js";

export function importBindingValue(
  state: TracerState,
  definition: ImportBindingDefinition,
  path: string[],
  unit: Unit,
): HtmlSource {
  const { source, imported } = importBinding(definition);
  return moduleValue(state, source, imported, path, unit.file, new Set());
}

function moduleValue(
  state: TracerState,
  source: string,
  imported: string,
  path: string[],
  from: string,
  seen: Set<string>,
): HtmlSource {
  const unresolved = unknown(`\`${imported}\` from \`${source}\``);
  if (++state.steps > MAX_STEPS) return unresolved;
  if (UNTRUSTED_CALLS.has(imported) && !isLocalSpecifier(source) && !viteAlias(state, source))
    return unresolved;
  if (source.endsWith("?raw") && imported === "default") {
    const asset = moduleBase(state, from, source);
    const root = state.ctx.fs.realpath(state.ctx.project.root);
    const real = asset?.endsWith("?raw") ? state.ctx.fs.realpath(asset.slice(0, -4)) : undefined;
    return root &&
      real?.startsWith(`${root}/`) &&
      !real
        .slice(root.length + 1)
        .split("/")
        .includes("node_modules") &&
      state.ctx.fs.stat(real)?.isFile()
      ? TRUSTED
      : unresolved;
  }
  const file = resolveModuleFile(state, from, source);
  if (!file) return unresolved;
  const binding = `${file}:${imported}`;
  if (seen.has(binding)) return unresolved;
  seen.add(binding);
  const target = loadUnit(state, file);
  const exported = target && exportedBinding(target, imported);
  if (exported && "variable" in exported)
    return classifyVariable(state, exported.variable, path, { unit: target });
  if (exported && "node" in exported && !isFunctionNode(exported.node))
    return classify(state, exported.node, path, { unit: target });
  if (exported && "source" in exported) {
    const value = moduleValue(state, exported.source, exported.imported, path, target.file, seen);
    return value.trust === "unknown" ? unresolved : value;
  }
  return unresolved;
}

export function autoImport(
  state: TracerState,
  name: string,
): { source: string; imported: string; from: string } | null {
  const nuxt = state.ctx.project.nuxt;
  if (!nuxt?.autoImportEnabled) return null;
  const entry = nuxt.autoImports.get(name);
  if (entry && !entry.type)
    return { source: entry.from, imported: entry.name, from: state.ctx.file.path };
  if (nuxt.autoImportsAuthoritative) return null;
  const dirs = nuxtSourceDirs(state.ctx, nuxt).flatMap((dir) =>
    ["utils", "composables"].map((kind) => join(dir, kind)),
  );
  const shared = nuxtSharedDir(state.ctx);
  if (shared) dirs.push(join(shared, "utils"), join(shared, "types"));
  let target: { source: string; imported: string; from: string } | null = null;
  const seen = new Set<string>();
  for (const dir of new Set(dirs)) {
    for (const file of scannedModules(state, dir)) {
      if (seen.has(file)) continue;
      seen.add(file);
      const unit = loadUnit(state, file);
      if (!unit) continue;
      const stem = basename(file, extname(file));
      const defaultName = (stem === "index" ? basename(dirname(file)) : stem).replace(
        /[-_]+(\w)/g,
        (_, letter: string) => letter.toUpperCase(),
      );
      const imports = [
        ...(exportedBinding(unit, name) ? [name] : []),
        ...(defaultName === name && exportedBinding(unit, "default") ? ["default"] : []),
      ];
      for (const imported of imports) {
        if (target) return null;
        target = { source: file, imported, from: state.ctx.file.path };
      }
    }
  }
  return target;
}

function scannedModules(state: TracerState, dir: string): string[] {
  const files: string[] = [];
  for (const entry of state.ctx.fs.readDir(dir) ?? []) {
    const path = join(dir, entry.name);
    if (entry.isFile() && SCRIPT_EXTENSIONS.some((extension) => entry.name.endsWith(extension)))
      files.push(path);
    else if (entry.isDirectory()) {
      const index = resolveModuleFile(state, join(path, "index.ts"), "./index");
      if (index) files.push(index);
    }
  }
  return files;
}

function moduleBase(state: TracerState, from: string, source: string): string | undefined {
  const alias = viteAlias(state, source);
  if (alias) return alias.path;
  if (source.startsWith(".")) return resolve(dirname(from), source);
  if (isAbsolute(source)) return source;
  const { root, nuxt } = state.ctx.project;
  if (nuxt) return sourcePath(source, [...appAliases(nuxt), ["~~", root], ["@@", root]], root);
}

export function viteAlias(state: TracerState, source: string): ReturnType<typeof matchViteAlias> {
  const { root, nuxt } = state.ctx.project;
  if (nuxt) return;
  const key = `vue:vite-aliases:${root}`;
  let aliases = state.ctx.cache.get<StaticViteAlias[]>(key);
  if (!aliases) {
    aliases = readStaticViteAliases(state.ctx.fs, root);
    state.ctx.cache.set(key, aliases);
  }
  return matchViteAlias(aliases, source);
}

export function resolveModuleFile(state: TracerState, from: string, source: string): string | null {
  const base = moduleBase(state, from, source);
  if (!base || base.endsWith(".vue")) return null;
  const stem = base.replace(/\.[cm]?js$/, "");
  const candidates = [
    base,
    ...SCRIPT_EXTENSIONS.map((extension) => stem + extension),
    ...SCRIPT_EXTENSIONS.map((extension) => join(base, `index${extension}`)),
  ];
  return candidates.find((candidate) => state.ctx.fs.stat(candidate)?.isFile()) ?? null;
}

export function loadUnit(state: TracerState, file: string): Unit | null {
  const cached = state.units.get(file);
  if (cached !== undefined) return cached;
  const text = state.ctx.fs.readText(file);
  const scope = text === undefined ? null : analyzeScript(text, scopeDialect(file));
  const unit = scope ? { file, script: indexScriptScope(scope) } : null;
  state.units.set(file, unit);
  return unit;
}

/** What a module exports as `name`: a local binding, a default export, or a re-export. */
export function exportedBinding(
  unit: Unit,
  name: string,
):
  | { variable: ScopeVariable }
  | { node: ExportDefaultDeclarationKind }
  | { source: string; imported: string }
  | null {
  const bound = (local: string | undefined) => {
    const variable = local === undefined ? undefined : moduleVariable(unit, local);
    return variable ? { variable } : null;
  };
  for (const statement of unit.script.ast.body) {
    if (statement.type === "ExportDefaultDeclaration" && name === "default") {
      const declaration = statement.declaration;
      const local =
        "id" in declaration
          ? declaration.id?.name
          : declaration.type === "Identifier"
            ? declaration.name
            : undefined;
      return bound(local) ?? { node: declaration };
    }
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    const declaration = statement.declaration;
    if (declaration?.type === "FunctionDeclaration" && declaration.id?.name === name)
      return bound(name);
    if (declaration?.type === "VariableDeclaration")
      for (const declarator of declaration.declarations)
        if (declarator.id.type === "Identifier" && declarator.id.name === name) return bound(name);
    for (const specifier of statement.specifiers) {
      if (exportName(specifier.exported) !== name) continue;
      const local = exportName(specifier.local);
      if (statement.source) return { source: statement.source.value, imported: local };
      return bound(local);
    }
  }
  return null;
}

/** Kept local: core/ast.ts has no export-name helper yet. */
function exportName(name: ModuleExportName): string {
  return name.type === "Literal" ? name.value : name.name;
}

function nuxtSourceDirs(ctx: RuleContext, nuxt: NuxtProjectInfo): string[] {
  const roots = [
    nuxt.appDir,
    ...nuxt.layers.map((layer) => layer.srcDir ?? layer.root),
    ...nuxt.appRoots.flatMap((root) => [join(root, "app"), root]),
  ];
  return [...new Set(roots)].filter(
    (dir) => ctx.file.path.startsWith(`${dir}/`) && ctx.fs.stat(dir)?.isDirectory(),
  );
}

function nuxtSharedDir({ fs, project, cache }: RuleContext): string | null {
  const key = `vue:nuxt-shared-scan:${project.root}`;
  const cached = cache.get<string | null>(key);
  if (cached !== undefined) return cached;
  const { root, runtimeGraph, nuxtCompatibility } = project;
  const config = readNuxtConfigObject(fs, root);
  const imports = config?.imports;
  const dir = config?.dir;
  const shared = dir && typeof dir === "object" && "shared" in dir ? dir.shared : "shared";
  const disabled =
    imports &&
    typeof imports === "object" &&
    (("scan" in imports && imports.scan === false) ||
      ("autoImport" in imports && imports.autoImport === false));
  const nuxt = runtimeGraph?.packages.nuxt;
  const version = nuxtMinMajor(fs, nuxt?.version ?? nuxt?.declaration);
  const compatibility =
    nuxtCompatibility?.provenance === "default" ? 0 : (nuxtCompatibility?.version ?? 0);
  const path =
    !disabled && typeof shared === "string" && (version >= 4 || compatibility >= 4)
      ? resolve(root, shared)
      : null;
  cache.set(key, path);
  return path;
}

function nuxtMinMajor(fs: RuleContext["fs"], specifier: string | undefined): number {
  let version: unknown = specifier;
  if (specifier?.startsWith("catalog:")) {
    const workspace = fs.readText("pnpm-workspace.yaml");
    const name = specifier.slice("catalog:".length);
    version =
      workspace &&
      parseDocument(workspace).getIn(name ? ["catalogs", name, "nuxt"] : ["catalog", "nuxt"]);
  }
  const range = typeof version === "string" ? validRange(version) : null;
  return range ? (minVersion(range)?.major ?? 0) : 0;
}
