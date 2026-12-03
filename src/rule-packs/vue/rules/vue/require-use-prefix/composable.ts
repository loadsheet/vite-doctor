import type { Argument, CallExpression, Program } from "oxc-parser";
import { dirname, isAbsolute, resolve } from "pathe";
import type { RuleContext } from "../../../../../core/index.js";
import { appAliases, sourcePath } from "../../../../../core/internal/nuxt-import-paths.js";
import { analyzeScript } from "../../../../../core/internal/script-scope.js";
import {
  patternNames,
  scopeProgram,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type Node,
} from "../../../../../core/ast.js";
import type { NuxtProjectInfo } from "../../../../../core/primitives.js";
import { walkScriptLocal } from "../shared.js";
import {
  isContextAccessor,
  isUseName,
  NON_COMPOSABLE_SOURCES,
  NUXT_VUE_SETUP_PRESETS,
  SCRIPT_FILE,
  SETUP_BOUND_APIS,
  VUE_API_SOURCES,
  VUE_COMPOSABLE_SOURCES,
  VUEUSE_SETUP_APIS,
} from "./apis.js";
import {
  callIdentity,
  localFunction,
  moduleExportName,
  offset,
  scopeBindings,
  type ApiIdentity,
  type Bindings,
} from "./bindings.js";

export interface ModuleAnalysis {
  file: string;
  program: Program;
  bindings: Bindings;
}

/** Whether a `use*` call needs Vue's setup context. */
export type ComposableCheck = (api: ApiIdentity, call: CallExpression) => boolean;

interface ImportBinding {
  type: "ImportBinding";
  source: string;
  imported: string;
}

interface ReExport {
  source: string;
  name: string;
  /** Whether this export decides the answer; an `export *` only adds a candidate. */
  final: boolean;
}

// The runtime auto-imports that name a value, keyed by the name code uses to call them.
function runtimeAutoImports(nuxt: NuxtProjectInfo | undefined) {
  return nuxt?.autoImportsAuthoritative && nuxt.runtimeAutoImportEntries
    ? new Map(
        nuxt.runtimeAutoImportEntries
          .filter((entry) => !entry.type)
          .map((entry) => [entry.as ?? entry.name, entry] as const),
      )
    : nuxt?.autoImports;
}

// Cycles resolve to false while their first visit is still in progress.
function createMemo() {
  const results = new Map<unknown, boolean>();
  return (key: unknown, compute: () => boolean): boolean => {
    const cached = results.get(key);
    if (cached !== undefined) return cached;
    results.set(key, false);
    const result = compute();
    results.set(key, result);
    return result;
  };
}

// A use* name is only a convention; the callee has to be a Vue composable for the caller to
// inherit setup-only semantics. Local definitions and local modules are traced for Vue calls,
// so a server-side API that happens to be named useX() is not one. Bare packages are not read.
export function composableEvidence(ctx: RuleContext, current: ModuleAnalysis): ComposableCheck {
  const nuxt = ctx.project.nuxt;
  const aliases = nuxt ? appAliases(nuxt) : [];
  const autoImports = runtimeAutoImports(nuxt);
  const modules = new Map<string, ModuleAnalysis | null>();
  const memo = createMemo();

  function apiUsesVue(api: ApiIdentity, call: CallExpression, module: ModuleAnalysis): boolean {
    if (isContextAccessor(api.name, api.source, Boolean(nuxt))) return false;
    if (api.fn) return usesVue(api.fn, module);
    const name = api.exportName ?? api.name;
    const routerDefaults = routerDefaultOptions(call.arguments, module.bindings);
    if (api.source) return sourceUsesVue(api.source, name, module, routerDefaults);
    if (nuxt?.autoImportEnabled) return autoImportUsesVue(name, module, routerDefaults);
    return SETUP_BOUND_APIS.has(name);
  }

  function autoImportUsesVue(name: string, module: ModuleAnalysis, routerDefaults: number) {
    if (!nuxt || isContextAccessor(name, "#imports", true)) return false;
    const entry = autoImports?.get(name);
    if (!entry)
      return (
        !nuxt.autoImportsAuthoritative &&
        (SETUP_BOUND_APIS.has(name) || NUXT_VUE_SETUP_PRESETS.has(name))
      );
    if (entry.type || isContextAccessor(entry.name, entry.from, true)) return false;
    if (entry.from === "#imports") return !nuxt.autoImportsAuthoritative && isUseName(entry.name);
    const from = ctx.project.root;
    const path =
      sourcePath(entry.from, aliases, from) ??
      (entry.from.includes("/") ? resolve(from, entry.from) : undefined);
    const file =
      path && !path.split("/").includes("node_modules")
        ? resolveLocalModule(ctx, from, path)
        : undefined;
    if (file) return exportsComposable(file, entry.name, routerDefaults);
    return sourceUsesVue(entry.from, entry.name, module, routerDefaults);
  }

  function usesVue(node: Node, module: ModuleAnalysis): boolean {
    return memo(node, () => {
      let found = false;
      walkScriptLocal(node, (child) => {
        if (!found && child.type === "CallExpression") found = callUsesVue(child, module);
      });
      return found;
    });
  }

  function callUsesVue(call: CallExpression, module: ModuleAnalysis): boolean {
    const api = callIdentity(call, module.bindings);
    if (api) return apiUsesVue(api, call, module);
    const callee = unwrapExpression(call.callee, TYPE_PARENS_CHAIN);
    const fn = callee.type === "Identifier" ? localFunction(callee, module.bindings) : undefined;
    return fn !== undefined && usesVue(fn, module);
  }

  function sourceUsesVue(
    source: string,
    name: string,
    module: ModuleAnalysis,
    routerDefaults: number,
  ): boolean {
    const provider = source.replace(/^(?:.*\/)?node_modules\//, "").replace(/\.[cm]?[jt]s$/, "");
    if (provider === "#imports") return autoImportUsesVue(name, module, routerDefaults);
    if (NON_COMPOSABLE_SOURCES.test(provider)) return false;
    if (provider === "@vueuse/router") {
      if (name === "useRouteHash") return Boolean(routerDefaults & (1 << 1));
      if (name === "useRouteParams" || name === "useRouteQuery")
        return Boolean(routerDefaults & (1 << 2));
      return false;
    }
    if (provider.startsWith("@vueuse/")) return VUEUSE_SETUP_APIS.has(name);
    if (
      VUE_API_SOURCES.test(provider) ||
      VUE_COMPOSABLE_SOURCES.test(provider) ||
      /^nuxt\/dist\/app(?:\/|$)/.test(provider)
    )
      return SETUP_BOUND_APIS.has(name) || isUseName(name);
    const file = resolveLocalModule(ctx, dirname(module.file), source);
    return file !== undefined && exportsComposable(file, name, routerDefaults);
  }

  function exportsComposable(file: string, name: string, routerDefaults: number): boolean {
    return memo(`${file}\0${name}\0${routerDefaults}`, () =>
      moduleExportsComposable(file, name, routerDefaults),
    );
  }

  function moduleExportsComposable(file: string, name: string, routerDefaults: number): boolean {
    const module = analyzeModule(file);
    if (!module) return false;
    const definition = exportedDefinition(module.program, name);
    if (definition?.type === "ImportBinding")
      return sourceUsesVue(definition.source, definition.imported, module, routerDefaults);
    if (definition) return usesVue(definition, module);
    for (const target of reExportTargets(module.program, name)) {
      const result = sourceUsesVue(target.source, target.name, module, routerDefaults);
      if (result || target.final) return result;
    }
    return false;
  }

  function analyzeModule(file: string): ModuleAnalysis | null {
    const cached = modules.get(file);
    if (cached !== undefined) return cached;
    const text = ctx.fs.readText(file);
    const scope =
      text === undefined ? null : analyzeScript(text, /\.[jt]sx$/.test(file) ? "tsx" : "ts");
    const analysis = scope
      ? { file, program: scopeProgram(scope), bindings: scopeBindings(scope) }
      : null;
    modules.set(file, analysis);
    return analysis;
  }

  return (api, call) => apiUsesVue(api, call, current);
}

// The `@vueuse/router` options argument that fall back to the default router, which needs
// setup, as a bit set: 1 << 1 for the second argument, 1 << 2 for the third.
function routerDefaultOptions(args: Argument[], bindings: Bindings): number {
  const isUndefined = (node: Node) =>
    (node.type === "UnaryExpression" && node.operator === "void") ||
    (node.type === "Identifier" &&
      node.name === "undefined" &&
      !bindings.get(offset(node))?.defs.length);
  const usesDefault = (index: number) => {
    if (args.slice(0, index + 1).some((arg) => arg.type === "SpreadElement")) return false;
    const options = unwrapExpression(args.at(index), TYPE_PARENS_CHAIN);
    if (!options || isUndefined(options)) return true;
    if (options.type !== "ObjectExpression") return false;
    const properties = new Map<string, Node>();
    for (const property of options.properties) {
      if (property.type === "SpreadElement") return false;
      const { key } = property;
      const name =
        key.type === "Identifier" && !property.computed
          ? key.name
          : key.type === "Literal"
            ? key.value
            : undefined;
      if (typeof name !== "string" && typeof name !== "number") return false;
      properties.set(String(name), property.value);
    }
    return ["route", "router"].some((key) => {
      const value = properties.get(key);
      return value === undefined || isUndefined(unwrapExpression(value, TYPE_PARENS_CHAIN));
    });
  };
  return (usesDefault(1) ? 1 << 1 : 0) | (usesDefault(2) ? 1 << 2 : 0);
}

function exportedDefinition(program: Program, name: string): Node | ImportBinding | undefined {
  const declarations = new Map<string, Node | ImportBinding>();
  let found: Node | ImportBinding | undefined;
  // A named export of a local binding, which `declarations` resolves once every statement is read.
  let alias: string | undefined;
  for (const statement of program.body) {
    if (statement.type === "ExportDefaultDeclaration") {
      if (name === "default") {
        found = statement.declaration;
        alias = undefined;
      }
      continue;
    }
    if (statement.type === "ImportDeclaration" && statement.importKind !== "type")
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier") continue;
        if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
        const imported =
          specifier.type === "ImportDefaultSpecifier"
            ? "default"
            : moduleExportName(specifier.imported);
        declarations.set(specifier.local.name, {
          type: "ImportBinding",
          source: statement.source.value,
          imported,
        });
      }
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id)
      declarations.set(declaration.id.name, declaration);
    if (declaration?.type === "VariableDeclaration")
      for (const declarator of declaration.declarations)
        for (const declared of patternNames(declarator.id))
          if (declarator.init) declarations.set(declared, declarator.init);
    if (statement.type === "ExportNamedDeclaration" && !statement.source) {
      if (declaredNames(statement.declaration).includes(name)) {
        found = undefined;
        alias = name;
      }
      for (const specifier of statement.specifiers)
        if (moduleExportName(specifier.exported) === name) {
          found = undefined;
          alias = moduleExportName(specifier.local);
        }
    }
  }
  // `export default useWorkspace` and `export const { useWorkspace } = composables` name a
  // local binding, so follow it to the code that defines it.
  const followed = new Set<string>();
  if (alias !== undefined) {
    followed.add(alias);
    found = declarations.get(alias);
  }
  while (found?.type === "Identifier" && !followed.has(found.name)) {
    followed.add(found.name);
    found = declarations.get(found.name);
  }
  return found;
}

function declaredNames(declaration: Node | null): string[] {
  if (declaration?.type === "FunctionDeclaration")
    return declaration.id ? [declaration.id.name] : [];
  if (declaration?.type !== "VariableDeclaration") return [];
  return declaration.declarations.flatMap((declarator) => patternNames(declarator.id));
}

// The modules a file re-exports `name` from, in source order.
function reExportTargets(program: Program, name: string): ReExport[] {
  const targets: ReExport[] = [];
  for (const statement of program.body) {
    if (statement.type === "ExportAllDeclaration") {
      if (statement.exportKind !== "type" && !statement.exported)
        targets.push({ source: statement.source.value, name, final: false });
    } else if (
      statement.type === "ExportNamedDeclaration" &&
      statement.source &&
      statement.exportKind !== "type"
    ) {
      const specifier = statement.specifiers.find(
        (candidate) =>
          candidate.exportKind !== "type" && moduleExportName(candidate.exported) === name,
      );
      if (specifier)
        targets.push({
          source: statement.source.value,
          name: moduleExportName(specifier.local),
          final: true,
        });
    }
  }
  return targets;
}

function resolveLocalModule(ctx: RuleContext, from: string, source: string): string | undefined {
  const nuxt = ctx.project.nuxt;
  const base = isAbsolute(source)
    ? source
    : source.startsWith(".")
      ? resolve(from, source)
      : nuxt && /^(~~|@@)\//.test(source)
        ? resolve(ctx.project.root, source.slice(3))
        : nuxt && /^[~@]\//.test(source)
          ? resolve(ctx.project.root, nuxt.appDir, source.slice(2))
          : undefined;
  if (!base) return;
  // Keep an explicit script extension as-is. Stripping only JavaScript
  // extensions here used to turn `./use.ts` into `./use.ts.ts` for the
  // generated candidates, so the existing module was treated as unresolved.
  const stem = base.replace(/\.[cm]?[jt]sx?$/, "");
  const candidates = [
    ...(SCRIPT_FILE.test(base) ? [base] : []),
    ...[".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"].map((extension) => `${stem}${extension}`),
    ...["/index.ts", "/index.js"].map((index) => `${base}${index}`),
  ];
  return candidates.find(
    (candidate) => SCRIPT_FILE.test(candidate) && ctx.fs.stat(candidate)?.isFile(),
  );
}
