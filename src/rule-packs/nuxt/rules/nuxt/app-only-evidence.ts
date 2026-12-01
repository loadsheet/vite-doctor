import { relative } from "pathe";
import type { AutoImportEntry, RuleContext } from "../../../../core/index.js";
import { parseScript } from "../../../../core/internal/script.js";
import { BROWSER_GLOBALS, toPosixPath, type AnyNode } from "./shared.js";
import {
  layerFor,
  resolveSpecifier,
  sideOf,
  staticString,
  type BoundaryFile,
  type LayerDirs,
} from "./import-boundaries.js";

/** What makes an app module unusable in the server bundle, and the import chain that reaches it. */
export interface AppOnlyUse {
  /** Project-relative path of the module that uses the app-only API. */
  file: string;
  /** Such as "calls useState()" or "imports vue". */
  reason: string;
  /** Project-relative modules from the imported module up to `file`, in import order. Empty when the imported module is `file`. */
  via: string[];
}

const APP_ONLY_PACKAGE =
  /^(?:vue|vue-router|pinia|nuxt\/app|#app|#components|@vueuse\/(?:core|nuxt)|@nuxt\/ui)(?:\/|$)/;
// Vue and Nuxt app APIs. Nitro auto-imports none of them.
const APP_ONLY_CALLS = new Set([
  "ref",
  "shallowRef",
  "reactive",
  "shallowReactive",
  "computed",
  "watch",
  "watchEffect",
  "onMounted",
  "onBeforeMount",
  "onUnmounted",
  "onBeforeUnmount",
  "nextTick",
  "provide",
  "inject",
  "defineComponent",
  "useSlots",
  "useAttrs",
  "useTemplateRef",
  "getCurrentInstance",
  "useNuxtApp",
  "useState",
  "useFetch",
  "useLazyFetch",
  "useAsyncData",
  "useLazyAsyncData",
  "useNuxtData",
  "refreshNuxtData",
  "clearNuxtData",
  "useRoute",
  "useRouter",
  "navigateTo",
  "abortNavigation",
  "useCookie",
  "useHead",
  "useSeoMeta",
  "useRequestEvent",
  "useRequestHeaders",
  "useRequestURL",
  "useError",
  "showError",
  "clearError",
  "definePageMeta",
  "defineNuxtPlugin",
  "defineNuxtRouteMiddleware",
  "callOnce",
  "onNuxtReady",
  "useColorMode",
  "useToast",
  "useI18n",
  "useLocalePath",
]);
// Nuxt auto-imports these in the app, and Nitro auto-imports its own versions on the server.
const BOTH_SIDES = new Set(["useRuntimeConfig", "useAppConfig"]);
const EXTENSIONS = [".ts", ".js", ".mts", ".mjs", ".tsx", ".jsx", ".vue"];
const SKIPPED_KEYS = new Set([
  "__doctorParent",
  "typeAnnotation",
  "typeArguments",
  "typeParameters",
  "returnType",
]);
const TYPE_DECLARATIONS = new Set([
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSModuleDeclaration",
  "TSDeclareFunction",
]);
const MAX_MODULES = 40;

/**
 * The first app-only API that `file`, an app module, or the app modules it imports use. Nothing
 * when none does or when Doctor cannot read the module.
 */
export function appOnlyUse(
  ctx: RuleContext,
  file: string,
  layers: LayerDirs[],
): AppOnlyUse | undefined {
  const key = `nuxt:app-only-use:${file}`;
  const cached = ctx.cache.get<{ use?: AppOnlyUse }>(key);
  if (cached) return cached.use;
  const use = search(ctx, file, layers);
  ctx.cache.set(key, { use });
  return use;
}

function search(ctx: RuleContext, start: string, layers: LayerDirs[]): AppOnlyUse | undefined {
  const queue: Array<{ file: string; via: string[] }> = [{ file: start, via: [] }];
  const seen = new Set<string>();
  const nitroNames = new Set(
    ctx.project.nuxt?.nitroAutoImports?.entries?.map((entry) => entry.as ?? entry.name),
  );
  while (queue.length && seen.size < MAX_MODULES) {
    const { file: candidate, via } = queue.shift()!;
    const file = existingModule(ctx, candidate);
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const path = toPosixPath(relative(ctx.project.root, file));
    if (file.endsWith(".vue")) return { file: path, reason: "is a Vue component", via };
    const text = ctx.fs.readText(file);
    if (text === undefined) continue;
    const ast = parseScript(file, text);
    if (!ast) continue;
    const scan = scanModule(ast, nitroNames, ctx);
    if (scan.reason) return { file: path, reason: scan.reason, via };
    const importer: BoundaryFile = {
      file,
      layer: layerFor(ctx, file, layers),
      layers,
      side: "app",
    };
    for (const specifier of scan.imports) {
      const resolved = resolveSpecifier(ctx, specifier, importer);
      if (!resolved || sideOf(resolved, layerFor(ctx, resolved, layers)) !== "app") continue;
      queue.push({ file: resolved, via: [...via, path] });
    }
  }
}

function existingModule(ctx: RuleContext, path: string) {
  if (/\.[cm]?[jt]sx?$|\.vue$/.test(path) && ctx.fs.stat(path)?.isFile()) return path;
  for (const candidate of [
    ...EXTENSIONS.map((extension) => `${path}${extension}`),
    ...EXTENSIONS.map((extension) => `${path}/index${extension}`),
  ])
    if (ctx.fs.stat(candidate)?.isFile()) return candidate;
}

function scanModule(ast: AnyNode, nitroNames: Set<string>, ctx: RuleContext) {
  const declared = new Set<string>();
  const imports: string[] = [];
  const references: Array<{ node: AnyNode; parent: AnyNode }> = [];
  const calls: string[] = [];
  let reason: string | undefined;
  walk(ast, undefined, (node, parent) => {
    if (reason) return;
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportAllDeclaration":
      case "ExportNamedDeclaration": {
        const specifier = node.source && staticString(node.source);
        if (!specifier || (node.importKind ?? node.exportKind) === "type") return;
        const values = (node.specifiers ?? []).filter(
          (item: AnyNode) => (item.importKind ?? item.exportKind) !== "type",
        );
        if (node.specifiers?.length && !values.length) return;
        if (APP_ONLY_PACKAGE.test(specifier)) reason = `imports ${specifier}`;
        else imports.push(specifier);
        for (const item of values) if (item.local?.name) declared.add(item.local.name);
        return;
      }
      case "ImportExpression": {
        const specifier = staticString(node.source);
        if (specifier && APP_ONLY_PACKAGE.test(specifier)) reason = `imports ${specifier}`;
        else if (specifier) imports.push(specifier);
        return;
      }
      case "VariableDeclarator":
        collectNames(node.id, declared);
        return;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        if (node.id?.name) declared.add(node.id.name);
        for (const param of node.params ?? []) collectNames(param, declared);
        return;
      case "ClassDeclaration":
        if (node.id?.name) declared.add(node.id.name);
        return;
      case "CatchClause":
        collectNames(node.param, declared);
        return;
      case "CallExpression":
        if (node.callee?.type === "Identifier") calls.push(node.callee.name);
        return;
      case "Identifier":
        if (BROWSER_GLOBALS.has(node.name)) references.push({ node, parent });
    }
  });
  if (reason) return { reason, imports };
  const appNames = ctx.project.nuxt?.autoImports;
  const call = calls.find(
    (name) =>
      !declared.has(name) &&
      !nitroNames.has(name) &&
      !BOTH_SIDES.has(name) &&
      (APP_ONLY_CALLS.has(name) || isAppAutoImport(appNames?.get(name))),
  );
  if (call) return { reason: `calls ${call}()`, imports };
  const global = references.find(
    ({ node, parent }) => !declared.has(node.name) && isGlobalRead(node, parent),
  );
  if (global) return { reason: `reads the browser global ${global.node.name}`, imports };
  return { imports };
}

// Nitro does not auto-import the app's names, except shared/ code, which both sides scan.
function isAppAutoImport(entry: AutoImportEntry | undefined) {
  if (!entry || entry.type) return false;
  return !/(^|\/)shared\//.test(toPosixPath(entry.from));
}

function isGlobalRead(node: AnyNode, parent: AnyNode) {
  if (!parent) return true;
  if (parent.type === "UnaryExpression" && parent.operator === "typeof") return false;
  if (
    (parent.type === "MemberExpression" || parent.type === "StaticMemberExpression") &&
    parent.property === node &&
    !parent.computed
  )
    return false;
  if ((parent.type === "Property" || parent.type === "MethodDefinition") && parent.key === node)
    return parent.computed || parent.shorthand;
  if (parent.type === "PropertyDefinition" && parent.key === node) return parent.computed;
  return true;
}

function collectNames(pattern: AnyNode, names: Set<string>) {
  if (!pattern) return;
  if (pattern.type === "Identifier") names.add(pattern.name);
  else if (pattern.type === "ObjectPattern")
    for (const property of pattern.properties ?? [])
      collectNames(property.type === "RestElement" ? property.argument : property.value, names);
  else if (pattern.type === "ArrayPattern")
    for (const element of pattern.elements ?? []) collectNames(element, names);
  else if (pattern.type === "RestElement") collectNames(pattern.argument, names);
  else if (pattern.type === "AssignmentPattern") collectNames(pattern.left, names);
}

function walk(
  node: AnyNode,
  parent: AnyNode,
  visit: (node: AnyNode, parent: AnyNode) => void,
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, parent, visit);
    return;
  }
  if (TYPE_DECLARATIONS.has(node.type)) return;
  if (typeof node.type === "string") visit(node, parent);
  for (const [key, value] of Object.entries(node)) {
    if (SKIPPED_KEYS.has(key) || !value || typeof value !== "object") continue;
    walk(value, typeof node.type === "string" ? node : parent, visit);
  }
}
