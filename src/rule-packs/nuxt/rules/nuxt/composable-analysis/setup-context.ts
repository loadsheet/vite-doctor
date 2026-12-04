import type { AutoImportEntry, NuxtProjectInfo, RuleContext } from "../../../../../core/index.js";
import { appAliases, sourcePath } from "../../../../../core/internal/nuxt-import-paths.js";
import {
  isFunctionNode,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import type { BindingProperty, Program } from "oxc-parser";
import {
  calleeName,
  exportedFunctions,
  importSources,
  isConstVariable,
  lexicalBindings,
  moduleExportName,
  readProjectModule,
  stripTypeSyntax,
  walk,
  type Lexical,
} from "./syntax.js";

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

export const VUE_API_SOURCES =
  /^(vue|vue-demi|vue-router|@vue\/(runtime-core|runtime-dom|composition-api)|#imports|#app(\/.*)?|nuxt\/app)$/;
const NON_COMPOSABLE_SOURCES = /^(@nuxt\/kit|nuxt\/kit|h3|nitropack|nitro|unstorage)(\/|$)/;
const HEAD_SOURCES = [
  "nuxt/app/composables/head",
  "nuxt/dist/head/runtime/composables",
  "#unhead/composables",
];

type SetupModule = ReturnType<typeof setupModule>;

interface SetupOptions {
  nuxt: NuxtProjectInfo;
  autoImports: ReadonlyMap<string, AutoImportEntry>;
  localExportRequiresContext: (source: string, name: string) => boolean;
}

/** One scan of a function's own body for the API that binds it to a Vue or Nuxt context. */
interface SetupScan {
  fn: FunctionNode;
  imports: Map<string, string>;
  lexical: Lexical;
  options: SetupOptions;
  /** Set while scanning an imported project export: an unknown `use*` call proves nothing. */
  strict: boolean;
}

/**
 * Returns the API that binds the function to a Vue or Nuxt context, considering only calls in
 * the function's own body; nested callbacks run later and are not part of the contract.
 */
export function createSetupContextAnalyzer(ctx: RuleContext, nuxt: NuxtProjectInfo) {
  const autoImports: ReadonlyMap<string, AutoImportEntry> =
    nuxt.autoImportsAuthoritative && nuxt.runtimeAutoImportEntries
      ? new Map(nuxt.runtimeAutoImportEntries.map((entry) => [entry.as ?? entry.name, entry]))
      : nuxt.autoImports;
  const modules = new WeakMap<Program, SetupModule>();
  const active = new Set<FunctionNode>();
  const aliases = appAliases(nuxt);

  function moduleScope(program: Program) {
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
  return (fn: FunctionNode, program: Program) =>
    scanSetupContext(fn, moduleScope(program), options);
}

function scanSetupContext(
  fn: FunctionNode,
  { imports, lexical }: SetupModule,
  options: SetupOptions,
  strict = false,
): string | null {
  const scan: SetupScan = { fn, imports, lexical, options, strict };
  let signal: string | null = null;
  walk(
    fn.body,
    { nested: false },
    (node) => {
      if (signal === null && !protectedCall(scan, node)) signal = contextSignal(scan, node);
    },
    fn,
    "body",
  );
  return signal;
}

/** The name of the call or read at `node` that needs a Vue or Nuxt context, if it is one. */
function contextSignal(scan: SetupScan, node: Node): string | null {
  if (
    node.type === "MemberExpression" &&
    !node.optional &&
    guardName(scan, node.object) === "getCurrentInstance"
  )
    return "getCurrentInstance";
  if (node.type !== "CallExpression") return null;
  const call = resolveCall(scan, node);
  if (!call) return null;
  const { name, exportName, source, entry, autoImported } = call;
  const packageSource = packageImportSource(source);
  if (
    (LIFECYCLE_HOOKS.has(exportName) || exportName === "inject" || exportName === "provide") &&
    VUE_API_SOURCES.test(packageSource)
  )
    return name;
  if (APP_CONTEXT_ACCESSORS.has(exportName) || /^use\w*Store$/.test(exportName)) return null;
  if (exportName === "useQuery" && /^@tanstack\/vue-query(?:$|\/)/.test(packageSource)) return name;
  const nuxtModule = NUXT_CONTEXT_APIS.get(exportName);
  const headApi = nuxtModule === "composables/head";
  if (
    nuxtModule &&
    (packageSource === "#imports" ||
      packageSource === "#app" ||
      packageSource === "nuxt/app" ||
      packageSource === `#app/${nuxtModule}` ||
      packageSource === `nuxt/dist/app/${nuxtModule}` ||
      (headApi && HEAD_SOURCES.includes(packageSource)) ||
      (exportName === "useRoute" && packageSource === "vue-router"))
  )
    return !headApi || headCanUseAmbientContext(node, scan.lexical) ? name : null;
  if (entry) return scan.options.localExportRequiresContext(source, exportName) ? name : null;
  return !scan.strict &&
    !autoImported &&
    /^use[A-Z0-9]/.test(name) &&
    !NON_COMPOSABLE_SOURCES.test(packageSource)
    ? name
    : null;
}

/** The import or auto-import a call resolves to, or null for locals and unproven globals. */
function resolveCall({ imports, lexical, options }: SetupScan, call: NodeOf<"CallExpression">) {
  const { nuxt, autoImports } = options;
  const name = calleeName(call);
  if (!name) return null;
  const binding = lexical.resolve(call, name);
  const importedSource = imports.get(name);
  if (binding ? !binding.type.startsWith("Import") || !importedSource : !nuxt.autoImportEnabled)
    return null;
  if (importedSource === "#imports" && binding?.type !== "ImportSpecifier") return null;
  const exportName =
    binding?.type === "ImportSpecifier" ? moduleExportName(binding.imported) : name;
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
}

function contextGuard(scan: SetupScan, call: NodeOf<"CallExpression">): string | null {
  const resolved = resolveCall(scan, call);
  return resolved &&
    CONTEXT_GUARDS.has(resolved.exportName) &&
    VUE_API_SOURCES.test(packageImportSource(resolved.source))
    ? resolved.exportName
    : null;
}

/** The context guard, such as `getCurrentInstance`, whose result `expression` is. */
function guardName(scan: SetupScan, expression: Node | null | undefined): string | null {
  const value = stripTypeSyntax(expression);
  if (value?.type === "CallExpression") return contextGuard(scan, value);
  if (value?.type === "Identifier") {
    const binding = scan.lexical.resolve(value, value.name);
    if (isConstVariable(scan.lexical, binding)) {
      const init = stripTypeSyntax(binding.init);
      if (init?.type === "CallExpression") return contextGuard(scan, init);
    }
  }
  return null;
}

/** Whether `expression` being `truthy` proves that a Vue or Nuxt context is active. */
function provesContext(
  scan: SetupScan,
  expression: Node | null | undefined,
  truthy: boolean,
): boolean {
  const value = stripTypeSyntax(expression);
  if (!value) return false;
  if (value.type === "UnaryExpression" && value.operator === "!")
    return provesContext(scan, value.argument, !truthy);
  if (value.type === "LogicalExpression" && value.operator !== "??") {
    const left = provesContext(scan, value.left, truthy);
    const right = provesContext(scan, value.right, truthy);
    return (value.operator === "&&") === truthy ? left || right : left && right;
  }
  return truthy && guardName(scan, value) !== null;
}

/** Whether `node` only runs after a context guard, such as `if (getCurrentInstance())`. */
function protectedCall(scan: SetupScan, node: Node) {
  const { parents } = scan.lexical;
  for (
    let child = node, parent = parents.get(child);
    parent && child !== scan.fn;
    child = parent, parent = parents.get(child)
  ) {
    if (
      (parent.type === "IfStatement" || parent.type === "ConditionalExpression") &&
      ((child === parent.consequent && provesContext(scan, parent.test, true)) ||
        (child === parent.alternate && provesContext(scan, parent.test, false)))
    )
      return true;
    if (
      parent.type === "LogicalExpression" &&
      child === parent.right &&
      ((parent.operator === "&&" && provesContext(scan, parent.left, true)) ||
        (parent.operator === "||" && provesContext(scan, parent.left, false)))
    )
      return true;
    if (parent.type === "BlockStatement") {
      const index = parent.body.findIndex((statement) => statement === child);
      for (const previous of parent.body.slice(0, index)) {
        if (previous.type !== "IfStatement") continue;
        if (alwaysExits(previous.consequent) && provesContext(scan, previous.test, false))
          return true;
        if (alwaysExits(previous.alternate) && provesContext(scan, previous.test, true))
          return true;
      }
    }
  }
  return false;
}

function setupModule(program: Program) {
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

function headCanUseAmbientContext(call: NodeOf<"CallExpression">, lexical: Lexical) {
  if (call.arguments.at(0)?.type === "SpreadElement") return false;
  let remainingVisits = 256;
  const visit = () => remainingVisits-- > 0;
  const resolveValue = (
    node: Node | null | undefined,
    seen: Set<Node>,
  ): Node | null | undefined => {
    if (!visit()) return undefined;
    const value = stripTypeSyntax(node, false);
    if (value?.type !== "Identifier") return value;
    const binding = lexical.resolve(value, value.name);
    if (!isConstVariable(lexical, binding) || binding.id.type !== "Identifier" || !binding.init)
      return value;
    if (seen.has(binding)) return value;
    seen.add(binding);
    return resolveValue(binding.init, seen);
  };
  const propertyName = (property: NodeOf<"Property">): string | undefined =>
    property.key.type === "Literal"
      ? String(property.key.value)
      : !property.computed && property.key.type === "Identifier"
        ? property.key.name
        : undefined;
  const readProperty = (
    node: Node | null | undefined,
    key: string,
    seen: Set<Node>,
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
  const valuePresence = (node: Node | null | undefined, seen: Set<Node>): ContextPresence => {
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
        const parent = binding && lexical.parents.get(binding);
        if (!binding && value.name === "undefined") return "absent";
        if (
          binding &&
          isOptionalParameter(binding) &&
          isFunctionNode(parent) &&
          parent.params.some((param) => param === binding)
        )
          return "maybe-absent";
        if (
          isConstVariable(lexical, binding) &&
          binding.id.type === "ObjectPattern" &&
          !seen.has(binding)
        ) {
          const property = binding.id.properties.find(
            (entry): entry is BindingProperty =>
              entry.type === "Property" &&
              entry.value.type === "Identifier" &&
              entry.value.name === value.name,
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
  const readsAmbientContext = (node: Node | null | undefined, seen: Set<Node>): boolean => {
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
  return readsAmbientContext(call.arguments.at(1), new Set()) && remainingVisits >= 0;
}

/** Whether a parameter is declared optional, as `x?: T`. */
function isOptionalParameter(node: Node): boolean {
  // oxc types `optional` as `false` on binding patterns, but the parser sets it on `x?: T` params.
  return Reflect.get(node, "optional") === true;
}

function alwaysExits(node: Node | null): boolean {
  if (!node) return false;
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "BlockStatement") return node.body.some(alwaysExits);
  if (node.type === "IfStatement")
    return alwaysExits(node.consequent) && alwaysExits(node.alternate);
  return false;
}
