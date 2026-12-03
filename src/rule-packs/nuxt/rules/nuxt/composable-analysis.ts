import { dirname, relative, resolve } from "pathe";
import type { AutoImportEntry, RuleContext } from "../../../../core/index.js";
import { appAliases, sourcePath } from "../../../../core/internal/nuxt-import-paths.js";
import { parseScriptResult } from "../../../../core/internal/script.js";
import { nuxtAliasBase } from "./app-source-directory.js";
import type { AnyNode } from "./shared.js";
import { parentOf } from "../../../../core/ast.js";

export interface ExportedFunction {
  name: string;
  nameNode: AnyNode;
  fn: AnyNode;
  isDefault: boolean;
}

const LIFECYCLE_HOOKS = new Set([
  "onBeforeMount",
  "onMounted",
  "onBeforeUpdate",
  "onUpdated",
  "onBeforeUnmount",
  "onUnmounted",
  "onActivated",
  "onDeactivated",
  "onErrorCaptured",
  "onRenderTracked",
  "onRenderTriggered",
  "onServerPrefetch",
  "onBeforeRouteLeave",
  "onBeforeRouteUpdate",
]);

const CONTEXT_GUARDS = new Set([
  "getCurrentInstance",
  "getCurrentScope",
  "hasInjectionContext",
  "tryUseNuxtApp",
]);

const NUXT_CONTEXT_APIS = new Map([
  ["useAsyncData", "composables/asyncData"],
  ["useLazyAsyncData", "composables/asyncData"],
  ["useFetch", "composables/fetch"],
  ["useLazyFetch", "composables/fetch"],
  ["useHead", "composables/head"],
  ["useHeadSafe", "composables/head"],
  ["useSeoMeta", "composables/head"],
  ["useServerHead", "composables/head"],
  ["useServerHeadSafe", "composables/head"],
  ["useServerSeoMeta", "composables/head"],
  ["useRoute", "composables/router"],
]);

// Nuxt resolves these through useNuxtApp(), so plugins, middleware and Nuxt's own
// non-composable utilities such as navigateTo() can call them outside component setup.
const APP_CONTEXT_ACCESSORS = new Set([
  "useNuxtApp",
  "useRuntimeConfig",
  "useAppConfig",
  "useRequestEvent",
  "useRequestURL",
  "useRequestHeaders",
  "useRequestHeader",
  "useRequestFetch",
  "useError",
  "useRouter",
  "useState",
  "useNuxtData",
  "useCookie",
]);

const VUE_API_SOURCES =
  /^(vue|vue-demi|vue-router|@vue\/(runtime-core|runtime-dom|composition-api)|#imports|#app(\/.*)?|nuxt\/app)$/;
const FRAMEWORK_SOURCES =
  /^(#|nuxt(\/|$)|vue(-|\/|$)|@vue\/|@vueuse\/|@nuxt\/|@nuxtjs\/|pinia|@pinia\/|@unhead\/|unhead)/;
const NON_COMPOSABLE_SOURCES = /^(@nuxt\/kit|nuxt\/kit|h3|nitropack|nitro|unstorage)(\/|$)/;
const PROJECT_SOURCES = /^(\.|~|@\/|@@\/|~~\/)/;
const SCRIPT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cjs", ".cts"];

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

const TYPE_EXPRESSION_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);

export function nuxtSourceDirectory(ctx: RuleContext): "composables" | "utils" | null {
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return null;
  const roots = new Set<string>([nuxt.appDir]);
  for (const layer of nuxt.layers ?? []) if (layer.srcDir) roots.add(layer.srcDir);
  for (const root of nuxt.appRoots ?? []) {
    roots.add(root);
    roots.add(resolve(root, "app"));
  }
  for (const root of roots) {
    const path = relative(resolve(ctx.project.root, root), ctx.file.path);
    if (path.startsWith("utils/")) return "utils";
    if (path.startsWith("composables/")) return "composables";
  }
  return null;
}

export function isAnalyzableScript(ctx: RuleContext) {
  return (
    !ctx.file.isVueSfc &&
    /\.(?:[cm]?[jt]s|[jt]sx)$/.test(ctx.file.path) &&
    !/\.d\.[cm]?ts$/.test(ctx.file.path)
  );
}

export function exportedFunctions(program: AnyNode): ExportedFunction[] {
  const locals = new Map<string, AnyNode>();
  for (const statement of program.body ?? []) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id && declaration.body)
      locals.set(declaration.id.name, declaration);
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations ?? []) {
        const init = unwrapExpression(declarator.init);
        if (declarator.id?.type === "Identifier" && isFunctionNode(init))
          locals.set(declarator.id.name, init);
      }
    }
  }

  const exported: ExportedFunction[] = [];
  for (const statement of program.body ?? []) {
    if (statement.type === "ExportDefaultDeclaration") {
      const declaration = unwrapExpression(statement.declaration);
      const fn = isFunctionNode(declaration)
        ? declaration
        : declaration?.type === "Identifier"
          ? locals.get(declaration.name)
          : undefined;
      if (fn?.body)
        exported.push({
          name: fn.id?.name ?? "default",
          nameNode: fn.id ?? statement,
          fn,
          isDefault: true,
        });
      continue;
    }
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    const declaration = statement.declaration;
    if (declaration?.type === "FunctionDeclaration" && declaration.id && declaration.body) {
      exported.push({
        name: declaration.id.name,
        nameNode: declaration.id,
        fn: declaration,
        isDefault: false,
      });
    } else if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations ?? []) {
        const init = unwrapExpression(declarator.init);
        if (declarator.id?.type === "Identifier" && isFunctionNode(init))
          exported.push({
            name: declarator.id.name,
            nameNode: declarator.id,
            fn: init,
            isDefault: false,
          });
      }
    } else if (!declaration && !statement.source) {
      for (const specifier of statement.specifiers ?? []) {
        if (specifier.exportKind === "type") continue;
        const local = specifier.local?.name;
        const name = specifier.exported?.name ?? specifier.exported?.value;
        const fn = local ? locals.get(local) : undefined;
        if (!fn || !name) continue;
        exported.push({
          name,
          nameNode: localNameNode(fn) ?? specifier.exported,
          fn,
          isDefault: name === "default",
        });
      }
    }
  }
  return exported;
}

export function importSources(program: AnyNode): Map<string, string> {
  const sources = new Map<string, string>();
  for (const statement of program.body ?? []) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    for (const specifier of statement.specifiers ?? []) {
      if (specifier.importKind === "type") continue;
      if (specifier.local?.name) sources.set(specifier.local.name, statement.source.value);
    }
  }
  return sources;
}

/** The parsed program of a project script at `base`, which may omit its extension or name a directory. */
function readProjectModule(
  ctx: RuleContext,
  base: string | undefined,
): { path: string; program: AnyNode } | null {
  if (!base || base.split("/").includes("node_modules")) return null;
  const resolutionKey = `nuxt/setup-context-path:${base}`;
  let path = ctx.cache.get<string | null>(resolutionKey);
  if (path === undefined) {
    if (ctx.fs.stat(base)?.isFile()) {
      path = SCRIPT_EXTENSIONS.some((ext) => base.endsWith(ext)) ? base : null;
    } else {
      const candidates = [...SCRIPT_EXTENSIONS, ".json", ".vue"].flatMap((ext) => [
        `${base}${ext}`,
        `${base}/index${ext}`,
      ]);
      const matches = candidates.filter((candidate) => ctx.fs.stat(candidate)?.isFile());
      path =
        matches.length === 1 && SCRIPT_EXTENSIONS.some((ext) => matches[0]!.endsWith(ext))
          ? matches[0]!
          : null;
    }
    ctx.cache.set(resolutionKey, path);
  }
  if (!path) return null;
  const key = `nuxt/setup-context-ast:${path}`;
  let program = ctx.cache.get<Record<string, unknown> | null>(key);
  if (program === undefined) {
    const text = ctx.fs.readText(path);
    const parsed = text === undefined ? null : parseScriptResult(path, text);
    program = parsed && !parsed.errors.length ? parsed.ast : null;
    ctx.cache.set(key, program);
  }
  return program ? { path, program } : null;
}

/**
 * Returns the API that binds the function to a Vue or Nuxt context, considering only calls in
 * the function's own body; nested callbacks run later and are not part of the contract.
 */
export function createSetupContextAnalyzer(ctx: RuleContext) {
  const nuxt = ctx.project.nuxt!;
  const autoImports: ReadonlyMap<string, AutoImportEntry> =
    nuxt.autoImportsAuthoritative && nuxt.runtimeAutoImportEntries
      ? new Map(nuxt.runtimeAutoImportEntries.map((entry) => [entry.as ?? entry.name, entry]))
      : nuxt.autoImports;
  const modules = new WeakMap<object, ReturnType<typeof setupModule>>();
  const active = new Set<AnyNode>();
  const aliases = appAliases(nuxt);

  function moduleScope(program: AnyNode) {
    let scope = modules.get(program);
    if (!scope) {
      scope = setupModule(program);
      modules.set(program, scope);
    }
    return scope;
  }

  function localExportRequiresContext(source: string, name: string) {
    if (active.size >= 8) return false;
    const program = readProjectModule(ctx, sourcePath(source, aliases, ctx.project.root))?.program;
    if (!program) return false;
    const scope = moduleScope(program);
    const exported = scope.exports.get(name);
    if (!exported || active.has(exported)) return false;
    active.add(exported);
    try {
      return scanSetupContext(exported, scope, options, true) !== null;
    } finally {
      active.delete(exported);
    }
  }

  const options = { nuxt, autoImports, localExportRequiresContext };
  return (fn: AnyNode, program: AnyNode) => scanSetupContext(fn, moduleScope(program), options);
}

function scanSetupContext(
  fn: AnyNode,
  { imports, lexical }: ReturnType<typeof setupModule>,
  {
    nuxt,
    autoImports,
    localExportRequiresContext,
  }: {
    nuxt: NonNullable<RuleContext["project"]["nuxt"]>;
    autoImports: ReadonlyMap<string, AutoImportEntry>;
    localExportRequiresContext: (source: string, name: string) => boolean;
  },
  strict = false,
): string | null {
  const resolveCall = (call: AnyNode) => {
    const name = calleeName(call);
    if (!name) return null;
    const binding = lexical.resolve(call, name);
    const importedSource = imports.get(name);
    if (binding ? !binding.type.startsWith("Import") || !importedSource : !nuxt.autoImportEnabled)
      return null;
    if (importedSource === "#imports" && binding?.type !== "ImportSpecifier") return null;
    const exportName =
      binding?.type === "ImportSpecifier"
        ? (binding.imported.name ?? binding.imported.value)
        : name;
    const autoImported = !importedSource || importedSource === "#imports";
    const entry = autoImported ? autoImports.get(exportName) : undefined;
    if (entry?.type) return null;
    if (autoImported && !entry) {
      if (nuxt.autoImportsAuthoritative) return null;
      if (
        !LIFECYCLE_HOOKS.has(exportName) &&
        !CONTEXT_GUARDS.has(exportName) &&
        exportName !== "inject" &&
        exportName !== "provide"
      )
        return null;
    }
    return {
      name,
      exportName: entry?.name ?? exportName,
      source: entry?.from ?? importedSource ?? "vue",
      entry,
      autoImported,
    };
  };
  const contextGuard = (call: AnyNode): string | null => {
    const resolved = resolveCall(call);
    return resolved &&
      CONTEXT_GUARDS.has(resolved.exportName) &&
      VUE_API_SOURCES.test(packageImportSource(resolved.source))
      ? resolved.exportName
      : null;
  };
  const guardName = (expression: AnyNode): string | null => {
    const value = unwrapExpression(expression);
    if (value?.type === "CallExpression") return contextGuard(value);
    if (value?.type === "Identifier") {
      const binding = lexical.resolve(value, value.name);
      if (
        binding?.type === "VariableDeclarator" &&
        lexical.parents.get(binding)?.kind === "const"
      ) {
        const init = unwrapExpression(binding.init);
        if (init?.type === "CallExpression") return contextGuard(init);
      }
    }
    return null;
  };
  const provesContext = (expression: AnyNode, truthy: boolean): boolean => {
    const value = unwrapExpression(expression);
    if (!value) return false;
    if (value.type === "UnaryExpression" && value.operator === "!")
      return provesContext(value.argument, !truthy);
    if (value.type === "LogicalExpression" && ["&&", "||"].includes(value.operator)) {
      const left = provesContext(value.left, truthy);
      const right = provesContext(value.right, truthy);
      return (value.operator === "&&") === truthy ? left || right : left && right;
    }
    return truthy && guardName(value) !== null;
  };
  const protectedCall = (node: AnyNode) => {
    for (
      let child = node, parent = lexical.parents.get(child);
      parent && child !== fn;
      child = parent, parent = lexical.parents.get(child)
    ) {
      if (
        (parent.type === "IfStatement" || parent.type === "ConditionalExpression") &&
        ((child === parent.consequent && provesContext(parent.test, true)) ||
          (child === parent.alternate && provesContext(parent.test, false)))
      )
        return true;
      if (
        parent.type === "LogicalExpression" &&
        child === parent.right &&
        ((parent.operator === "&&" && provesContext(parent.left, true)) ||
          (parent.operator === "||" && provesContext(parent.left, false)))
      )
        return true;
      if (parent.type === "BlockStatement") {
        for (const previous of parent.body.slice(0, parent.body.indexOf(child))) {
          if (previous.type !== "IfStatement") continue;
          if (alwaysExits(previous.consequent) && provesContext(previous.test, false)) return true;
          if (alwaysExits(previous.alternate) && provesContext(previous.test, true)) return true;
        }
      }
    }
    return false;
  };
  let signal: string | null = null;
  walk(
    fn.body,
    { nested: false },
    (node) => {
      if (signal || protectedCall(node)) return;
      if (
        node.type === "MemberExpression" &&
        !node.optional &&
        guardName(node.object) === "getCurrentInstance"
      ) {
        signal = "getCurrentInstance";
        return;
      }
      if (node.type !== "CallExpression") return;
      const call = resolveCall(node);
      if (!call) return;
      const { name, exportName, source, entry, autoImported } = call;
      const packageSource = packageImportSource(source);
      if (LIFECYCLE_HOOKS.has(exportName) || exportName === "inject" || exportName === "provide") {
        if (VUE_API_SOURCES.test(packageSource)) {
          signal = name;
          return;
        }
      }
      if (APP_CONTEXT_ACCESSORS.has(exportName) || /^use\w*Store$/.test(exportName)) return;
      if (exportName === "useQuery" && /^@tanstack\/vue-query(?:$|\/)/.test(packageSource)) {
        signal = name;
        return;
      }
      const nuxtModule = NUXT_CONTEXT_APIS.get(exportName);
      const headApi = nuxtModule === "composables/head";
      if (
        nuxtModule &&
        (packageSource === "#imports" ||
          packageSource === "#app" ||
          packageSource === "nuxt/app" ||
          packageSource === `#app/${nuxtModule}` ||
          packageSource === `nuxt/dist/app/${nuxtModule}` ||
          (headApi &&
            [
              "nuxt/app/composables/head",
              "nuxt/dist/head/runtime/composables",
              "#unhead/composables",
            ].includes(packageSource)) ||
          (exportName === "useRoute" && packageSource === "vue-router"))
      ) {
        if (!headApi || headCanUseAmbientContext(node, lexical)) signal = name;
        return;
      }
      if (entry) {
        if (localExportRequiresContext(source, exportName)) signal = name;
        return;
      }
      if (
        !strict &&
        !autoImported &&
        /^use[A-Z0-9]/.test(name) &&
        !NON_COMPOSABLE_SOURCES.test(packageSource)
      )
        signal = name;
    },
    fn,
    "body",
  );
  return signal;
}

function setupModule(program: AnyNode) {
  return {
    imports: importSources(program),
    lexical: lexicalBindings(program),
    exports: new Map(
      exportedFunctions(program).map(({ fn, name, isDefault }) => [
        isDefault ? "default" : name,
        fn,
      ]),
    ),
  };
}

function packageImportSource(source: string) {
  return source.replace(/^(?:.*\/)?node_modules\//, "").replace(/\.[cm]?[jt]s$/, "");
}

type ContextPresence = "absent" | "maybe-absent" | "present" | "unknown";

function headCanUseAmbientContext(
  call: AnyNode,
  lexical: ReturnType<typeof setupModule>["lexical"],
) {
  if (call.arguments[0]?.type === "SpreadElement") return false;
  let remainingVisits = 256;
  const visit = () => remainingVisits-- > 0;
  const resolveValue = (node: AnyNode, seen: Set<AnyNode>): AnyNode => {
    if (!visit()) return undefined;
    const value = unwrapExpression(node, false);
    if (value?.type !== "Identifier") return value;
    const binding = lexical.resolve(value, value.name);
    if (
      binding?.type !== "VariableDeclarator" ||
      binding.id.type !== "Identifier" ||
      !binding.init ||
      lexical.parents.get(binding)?.kind !== "const"
    )
      return value;
    if (seen.has(binding)) return value;
    seen.add(binding);
    return resolveValue(binding.init, seen);
  };
  const propertyName = (property: AnyNode): string | undefined =>
    property.key.type === "Literal"
      ? String(property.key.value)
      : !property.computed
        ? property.key.name
        : undefined;
  const readProperty = (
    node: AnyNode,
    key: string,
    seen: Set<AnyNode>,
  ): ContextPresence | undefined => {
    const object = resolveValue(node, seen);
    if (object?.type !== "ObjectExpression") return "unknown";
    for (let index = object.properties.length - 1; index >= 0; index--) {
      if (!visit()) return "unknown";
      const property = object.properties[index];
      if (property.type === "SpreadElement") {
        const spread = readProperty(property.argument, key, new Set(seen));
        if (spread !== undefined) return spread;
        continue;
      }
      const name = propertyName(property);
      if (name === undefined) return "unknown";
      if (name === key)
        return property.kind === "init" ? valuePresence(property.value, seen) : "unknown";
    }
    return undefined;
  };
  const canBeAbsent = (presence: ContextPresence) =>
    presence === "absent" || presence === "maybe-absent";
  const valuePresence = (node: AnyNode, seen: Set<AnyNode>): ContextPresence => {
    const value = resolveValue(node, seen);
    switch (value?.type) {
      case "ConditionalExpression": {
        const test = valuePresence(value.test, new Set(seen));
        if (test === "present") return valuePresence(value.consequent, seen);
        if (test === "absent") return valuePresence(value.alternate, seen);
        const consequent = valuePresence(value.consequent, new Set(seen));
        const alternate = valuePresence(value.alternate, seen);
        if (consequent === alternate) return consequent;
        return canBeAbsent(consequent) || canBeAbsent(alternate) ? "maybe-absent" : "unknown";
      }
      case "ObjectExpression":
      case "NewExpression":
        return "present";
      case "Literal":
        return value.value ? "present" : "absent";
      case "UnaryExpression":
        return value.operator === "void" ? "absent" : "unknown";
      case "Identifier": {
        const binding = lexical.resolve(value, value.name);
        const parent = lexical.parents.get(binding);
        if (!binding && value.name === "undefined") return "absent";
        if (binding?.optional && isFunctionNode(parent) && parent.params.includes(binding))
          return "maybe-absent";
        if (
          binding?.type === "VariableDeclarator" &&
          parent?.kind === "const" &&
          binding.id.type === "ObjectPattern" &&
          !seen.has(binding)
        ) {
          const property = binding.id.properties.find(
            (entry: AnyNode) => entry.type === "Property" && entry.value.name === value.name,
          );
          const key = property && propertyName(property);
          if (key === undefined) return "unknown";
          seen.add(binding);
          const source = resolveValue(binding.init, seen);
          const parameter =
            source?.type === "Identifier" ? lexical.resolve(source, source.name) : undefined;
          if (parameter?.type === "AssignmentPattern") {
            const fallback = readProperty(parameter.right, key, seen) ?? "absent";
            return canBeAbsent(fallback) ? "maybe-absent" : "unknown";
          }
          return readProperty(source, key, seen) ?? "absent";
        }
        return "unknown";
      }
      default:
        return "unknown";
    }
  };
  const readsAmbientContext = (node: AnyNode, seen: Set<AnyNode>): boolean => {
    const options = resolveValue(node, seen);
    if (options?.type === "ConditionalExpression") {
      const test = valuePresence(options.test, new Set(seen));
      return (
        (test !== "absent" && readsAmbientContext(options.consequent, new Set(seen))) ||
        (test !== "present" && readsAmbientContext(options.alternate, seen))
      );
    }
    if (!options || (options.type === "UnaryExpression" && options.operator === "void"))
      return true;
    if (options.type === "Identifier" && options.name === "undefined")
      return !lexical.resolve(options, options.name);
    const head = readProperty(options, "head", new Set(seen)) ?? "absent";
    const nuxt = readProperty(options, "nuxt", seen) ?? "absent";
    return (head === "absent" && canBeAbsent(nuxt)) || (nuxt === "absent" && canBeAbsent(head));
  };
  return readsAmbientContext(call.arguments[1], new Set()) && remainingVisits >= 0;
}

function alwaysExits(node: AnyNode): boolean {
  if (!node) return false;
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "BlockStatement") return node.body.some(alwaysExits);
  if (node.type === "IfStatement")
    return alwaysExits(node.consequent) && alwaysExits(node.alternate);
  return false;
}

interface ModuleScope {
  imports: Map<string, string>;
  projectImports: Map<string, string | undefined>;
  namespaceImports: Set<string>;
  bindings: Map<string, AnyNode>;
  appAutoImports: Set<string>;
  exports: Map<string, AnyNode>;
  /** Whether a project module's export may use Vue or Nuxt APIs, true when Doctor cannot read it. */
  importMayUseFrameworkApi(local: string, visited: Set<AnyNode>): boolean;
}

export function createModuleScope(
  ctx: RuleContext,
  program: AnyNode,
  file = ctx.file.path,
  modules = new Map<string, ModuleScope>(),
): ModuleScope {
  const bindings = new Map<string, AnyNode>();
  for (const statement of program.body ?? []) {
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
      for (const declarator of declaration.declarations ?? [])
        for (const name of patternNames(declarator.id)) bindings.set(name, declarator.init ?? null);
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
      const base = nuxtAliasBase(ctx, file, builtin[1]!, ctx.project.nuxt);
      projectImports.set(local, base === undefined ? undefined : resolve(base, builtin[2]!));
    } else {
      const base = /^\.\.?\//.test(source)
        ? resolve(dirname(file), source)
        : sourcePath(source, aliases, ctx.project.root);
      if (base || PROJECT_SOURCES.test(source)) projectImports.set(local, base);
    }
  }
  const importedNames = new Map<string, string>();
  const namespaceImports = new Set<string>();
  for (const statement of program.body ?? []) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    for (const specifier of statement.specifiers ?? []) {
      const local = specifier.local?.name;
      if (!local || specifier.importKind === "type") continue;
      if (specifier.type === "ImportNamespaceSpecifier") namespaceImports.add(local);
      else if (specifier.type === "ImportSpecifier")
        importedNames.set(local, specifier.imported?.name ?? specifier.imported?.value ?? local);
    }
  }
  const importMayUseFrameworkApi = (local: string, visited: Set<AnyNode>) => {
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
  node: AnyNode,
  scope: ModuleScope,
  visited = new Set<AnyNode>(),
  fromImport = false,
): boolean {
  if (!node || visited.has(node)) return false;
  visited.add(node);
  const locals = lexicalBindings(node);
  let found = false;
  walk(node, { nested: true }, (current, parent, key) => {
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

interface LexicalScope {
  parent?: LexicalScope;
  bindings: Map<string, AnyNode>;
  functionScope: boolean;
}

function lexicalBindings(root: AnyNode) {
  const scopes = new Map<AnyNode, LexicalScope>();
  const parents = new Map<AnyNode, AnyNode>();
  const outer: LexicalScope = { bindings: new Map(), functionScope: true };
  walk(root, { nested: true }, (node, parent) => {
    if (parent) parents.set(node, parent);
    const enclosing = scopes.get(parent) ?? outer;
    const functionScope = isFunctionNode(node) || node.type === "Program";
    const createsScope =
      functionScope ||
      [
        "BlockStatement",
        "CatchClause",
        "ForStatement",
        "ForInStatement",
        "ForOfStatement",
        "SwitchStatement",
        "ClassBody",
      ].includes(node.type);
    const scope = createsScope
      ? { parent: enclosing, bindings: new Map<string, AnyNode>(), functionScope }
      : enclosing;
    scopes.set(node, scope);
    const bind = (pattern: AnyNode, target: LexicalScope, declaration: AnyNode) => {
      for (const name of patternNames(pattern)) target.bindings.set(name, declaration);
    };
    if (isFunctionNode(node)) {
      if (node.id) bind(node.id, node.type === "FunctionDeclaration" ? enclosing : scope, node);
      for (const param of node.params ?? []) bind(param, scope, param);
    }
    if (node.type === "VariableDeclarator") {
      let target = scope;
      if (parent?.kind === "var")
        while (!target.functionScope && target.parent) target = target.parent;
      bind(node.id, target, node);
    }
    if (node.type === "CatchClause") bind(node.param, scope, node);
    if (node.type === "ClassDeclaration") bind(node.id, enclosing, node);
    if (node.type.startsWith("Import") && node.local) bind(node.local, scope, node);
  });
  return {
    parents,
    resolve(node: AnyNode, name: string): AnyNode {
      for (let scope = scopes.get(node); scope; scope = scope.parent)
        if (scope.bindings.has(name)) return scope.bindings.get(name);
      return undefined;
    },
  };
}

function patternNames(pattern: AnyNode): string[] {
  if (!pattern) return [];
  if (pattern.type === "Identifier") return [pattern.name];
  if (pattern.type === "AssignmentPattern") return patternNames(pattern.left);
  if (pattern.type === "RestElement") return patternNames(pattern.argument);
  if (pattern.type === "TSParameterProperty") return patternNames(pattern.parameter);
  if (pattern.type === "ObjectPattern")
    return (pattern.properties ?? []).flatMap((property: AnyNode) =>
      patternNames(property.value ?? property.argument),
    );
  if (pattern.type === "ArrayPattern")
    return (pattern.elements ?? []).flatMap((element: AnyNode) => patternNames(element));
  return [];
}

function isReference(parent: AnyNode, key: string | undefined) {
  if (!parent) return true;
  if (parent.type === "MemberExpression" && key === "property" && !parent.computed) return false;
  if (
    (parent.type === "Property" || parent.type === "PropertyDefinition") &&
    key === "key" &&
    !parent.computed
  )
    return false;
  if (parent.type === "MethodDefinition" && key === "key" && !parent.computed) return false;
  if (key === "id" || key === "params" || key === "label") return false;
  if (parent.type === "VariableDeclarator" && key === "id") return false;
  return true;
}

export function calleeName(call: AnyNode): string | null {
  const callee = unwrapExpression(call.callee);
  return callee?.type === "Identifier" ? callee.name : null;
}

function walk(
  node: AnyNode,
  options: { nested: boolean },
  visit: (node: AnyNode, parent: AnyNode, key: string | undefined) => void,
  parent?: AnyNode,
  key?: string,
) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, options, visit, parent, key);
    return;
  }
  if (typeof node.type === "string") {
    if (node.type.startsWith("TS") && !TYPE_EXPRESSION_WRAPPERS.has(node.type)) return;
    visit(node, parent, key);
    if (!options.nested && parent && (isFunctionNode(node) || node.type === "ClassBody")) return;
  }
  for (const [childKey, value] of Object.entries(node)) {
    if (childKey === "__doctorParent" || childKey === "typeAnnotation") continue;
    if (childKey === "returnType" || childKey === "typeArguments" || childKey === "typeParameters")
      continue;
    if (value && typeof value === "object")
      walk(value, options, visit, typeof node.type === "string" ? node : parent, childKey);
  }
}

function localNameNode(fn: AnyNode): AnyNode {
  if (fn.id) return fn.id;
  const parent = parentOf(fn);
  return parent?.type === "VariableDeclarator" ? parent.id : null;
}

function isFunctionNode(node: AnyNode) {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

function unwrapExpression(node: AnyNode, unwrapChain = true): AnyNode {
  let current = node;
  while (
    current &&
    (TYPE_EXPRESSION_WRAPPERS.has(current.type) ||
      current.type === "ParenthesizedExpression" ||
      (unwrapChain && current.type === "ChainExpression"))
  )
    current = current.expression;
  return current;
}
