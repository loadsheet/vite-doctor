import { dirname, resolve } from "pathe";
import type { RuleContext } from "../../../../../core/index.js";
import { appAliases, sourcePath } from "../../../../../core/internal/nuxt-import-paths.js";
import {
  patternNames,
  type FunctionNode,
  type Node,
  moduleExportName,
} from "../../../../../core/ast.js";
import type { Program } from "oxc-parser";
import { nuxtAliasBase } from "../app-source-directory.js";
import { VUE_API_SOURCES } from "./setup-context.js";
import {
  exportedFunctions,
  importSources,
  isReference,
  lexicalBindings,
  readProjectModule,
  walkKeyedValues,
} from "./syntax.js";

const FRAMEWORK_SOURCES =
  /^(#|nuxt(\/|$)|vue(-|\/|$)|@vue\/|@vueuse\/|@nuxt\/|@nuxtjs\/|pinia|@pinia\/|@unhead\/|unhead)/;
const PROJECT_SOURCES = /^(\.|~|@\/|@@\/|~~\/)/;

const PLAIN_GLOBALS = new Set([
  "Array",
  "BigInt",
  "Boolean",
  "Date",
  "Error",
  "Number",
  "Object",
  "Promise",
  "RangeError",
  "RegExp",
  "String",
  "Symbol",
  "TypeError",
  "URL",
  "URLSearchParams",
  "atob",
  "btoa",
  "clearInterval",
  "clearTimeout",
  "decodeURI",
  "decodeURIComponent",
  "encodeURI",
  "encodeURIComponent",
  "fetch",
  "isFinite",
  "isNaN",
  "parseFloat",
  "parseInt",
  "queueMicrotask",
  "setInterval",
  "setTimeout",
  "structuredClone",
]);

interface ModuleScope {
  imports: Map<string, string>;
  projectImports: Map<string, string | undefined>;
  namespaceImports: Set<string>;
  /** The declaration or initializer of each module-level binding; null for `let x;`. */
  bindings: Map<string, Node | null>;
  appAutoImports: Set<string>;
  exports: Map<string, FunctionNode>;
  /** Whether a project module's export may use Vue or Nuxt APIs, true when Doctor cannot read it. */
  importMayUseFrameworkApi(local: string, visited: Set<Node>): boolean;
}

export function createModuleScope(
  ctx: RuleContext,
  program: Program,
  file = ctx.file.path,
  modules = new Map<string, ModuleScope>(),
): ModuleScope {
  const bindings = new Map<string, Node | null>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;
    if (
      (declaration?.type === "FunctionDeclaration" || declaration?.type === "ClassDeclaration") &&
      declaration.id
    )
      bindings.set(declaration.id.name, declaration);
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations)
        for (const name of patternNames(declarator.id)) bindings.set(name, declarator.init);
    }
  }
  const appAutoImports = new Set<string>();
  for (const entry of ctx.project.nuxt?.autoImportEntries ?? [])
    if (entry.kind === "app" || entry.kind === "layer") appAutoImports.add(entry.as ?? entry.name);
  const imports = importSources(program);
  const projectImports = new Map<string, string | undefined>();
  const aliases = ctx.project.nuxt ? appAliases(ctx.project.nuxt) : [];
  for (const [local, source] of imports) {
    const builtin = /^(~~?|@@?)\/(.*)$/.exec(source);
    if (builtin) {
      const base = nuxtAliasBase(ctx, file, builtin[1], ctx.project.nuxt);
      projectImports.set(local, base === undefined ? undefined : resolve(base, builtin[2]));
    } else {
      const base = /^\.\.?\//.test(source)
        ? resolve(dirname(file), source)
        : sourcePath(source, aliases, ctx.project.root);
      if (base || PROJECT_SOURCES.test(source)) projectImports.set(local, base);
    }
  }
  const importedNames = new Map<string, string>();
  const namespaceImports = new Set<string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    for (const specifier of statement.specifiers) {
      const local = specifier.local.name;
      if (specifier.type === "ImportNamespaceSpecifier") namespaceImports.add(local);
      else if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type")
        importedNames.set(local, moduleExportName(specifier.imported));
    }
  }
  const importMayUseFrameworkApi = (local: string, visited: Set<Node>) => {
    const module = readProjectModule(ctx, projectImports.get(local));
    const name = importedNames.get(local);
    if (!module || !name) return true;
    const scope =
      modules.get(module.path) ?? createModuleScope(ctx, module.program, module.path, modules);
    const exported = scope.exports.get(name);
    return exported === undefined || mayUseFrameworkApi(exported, scope, visited, true);
  };
  const exports = new Map(
    exportedFunctions(program)
      .filter((entry) => !entry.isDefault)
      .map((entry) => [entry.name, entry.fn]),
  );
  const scope = {
    imports,
    projectImports,
    namespaceImports,
    bindings,
    appAutoImports,
    exports,
    importMayUseFrameworkApi,
  };
  modules.set(file, scope);
  return scope;
}

/**
 * True when the function, including nested callbacks and module-level helpers it reaches,
 * may touch Vue or Nuxt APIs. Unknown globals count as API usage so only provably plain
 * helpers are reported.
 */
export function mayUseFrameworkApi(
  node: Node | null | undefined,
  scope: ModuleScope,
  visited = new Set<Node>(),
  fromImport = false,
): boolean {
  if (!node || visited.has(node)) return false;
  visited.add(node);
  const locals = lexicalBindings(node);
  let found = false;
  walkKeyedValues(node, { nested: true }, (current, parent, key) => {
    if (found) return;
    if (current.type !== "Identifier" || !isReference(parent, key)) return;
    const name = current.name;
    if (locals.resolve(current, name)) return;
    const called = parent?.type === "CallExpression" && key === "callee";
    if (scope.bindings.has(name)) {
      const binding = scope.bindings.get(name);
      if (binding?.type === "ClassDeclaration") return;
      if (mayUseFrameworkApi(binding, scope, visited, fromImport)) found = true;
      return;
    }
    const source = scope.imports.get(name);
    if (source !== undefined) {
      if (/^use[A-Z0-9]/.test(name) || VUE_API_SOURCES.test(source)) found = true;
      else if (scope.projectImports.has(name))
        found = called
          ? scope.importMayUseFrameworkApi(name, visited)
          : scope.namespaceImports.has(name) || !/^[A-Z0-9_]+$/.test(name);
      else if (FRAMEWORK_SOURCES.test(source)) found = true;
      return;
    }
    if (name === "$fetch") {
      found = true;
      return;
    }
    if (!called) return;
    if (/^use[A-Z0-9]/.test(name)) found = true;
    else if (scope.appAutoImports.has(name) ? fromImport : !PLAIN_GLOBALS.has(name)) found = true;
  });
  return found;
}
