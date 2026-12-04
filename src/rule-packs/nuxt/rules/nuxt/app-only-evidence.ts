import type { ExportSpecifier, ImportDeclarationSpecifier } from "oxc-parser";
import { dirname, relative, resolve } from "pathe";
import type { AutoImportEntry, RuleContext } from "../../../../core/index.js";
import {
  analyzeScript,
  scopeDialect,
  type ScriptScope,
} from "../../../../core/internal/script-scope.js";
import { hasUnresolvedNitroConfig } from "../../../nitro/rules/server-layout.js";
import {
  readStaticConfigOptions,
  type StaticConfigOption,
} from "../../../nitro/rules/nitro-static-config.js";
import {
  moduleExportName,
  staticString,
  walk,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { BROWSER_GLOBALS, toPosixPath } from "./shared.js";
import {
  layerFor,
  resolveSpecifier,
  sideOf,
  type BoundaryFile,
  type LayerDirs,
} from "./import-boundaries.js";
import { isInside } from "../../../../core/project-paths.js";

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
  /^(?:vue-router|pinia|nuxt\/app|#app|#components|@vueuse\/(?:core|nuxt)|@nuxt\/ui)(?:\/|$)/;
const VUE_CONTEXT_APIS = new Set([
  "getCurrentInstance",
  "inject",
  "provide",
  "useAttrs",
  "useSlots",
  "useTemplateRef",
  "useCssModule",
  "useCssVars",
  "useId",
  "onBeforeMount",
  "onMounted",
  "onBeforeUpdate",
  "onUpdated",
  "onBeforeUnmount",
  "onUnmounted",
  "onActivated",
  "onDeactivated",
  "onErrorCaptured",
  "onServerPrefetch",
  "onRenderTracked",
  "onRenderTriggered",
]);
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
const TYPE_KEYS = ["typeAnnotation", "typeArguments", "typeParameters", "returnType"];
const TYPE_DECLARATIONS = new Set([
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSModuleDeclaration",
  "TSDeclareFunction",
]);
const MAX_MODULES = 40;
const BROWSER_EXCLUSIVE_GLOBALS = new Set([
  "window",
  "document",
  "ResizeObserver",
  "IntersectionObserver",
]);
const SHARED_NAVIGATOR_MEMBERS = new Set(["userAgent", "platform", "hardwareConcurrency"]);
const BROWSER_ONLY_NAVIGATOR_MEMBERS = new Set([
  "clipboard",
  "credentials",
  "geolocation",
  "getGamepads",
  "mediaDevices",
  "permissions",
  "serviceWorker",
]);
type Availability = "available" | "unavailable" | "unknown";
type NavigatorLocale = Availability | "no-navigator";

/**
 * The first app-only API that `file` or its local app or unclassified dependencies use. Nothing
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
  while (seen.size < MAX_MODULES) {
    const next = queue.shift();
    if (!next) break;
    const { file: candidate, via } = next;
    const file = existingModule(ctx, candidate);
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const path = toPosixPath(relative(ctx.project.root, file));
    if (file.endsWith(".vue")) return { file: path, reason: "is a Vue component", via };
    const text = ctx.fs.readText(file);
    if (text === undefined) continue;
    const scope = analyzeScript(text, scopeDialect(file));
    if (!scope) continue;
    const scan = scanModule(scope, nitroNames, ctx);
    if (scan.reason) return { file: path, reason: scan.reason, via };
    const importer: BoundaryFile = {
      file,
      layer: layerFor(ctx, file, layers),
      layers,
      side: "app",
    };
    for (const specifier of scan.imports) {
      const resolved = resolveSpecifier(ctx, specifier, importer);
      if (!resolved) continue;
      const layer = layerFor(ctx, resolved, layers);
      const side = sideOf(resolved, layer);
      if (!isInside(resolved, layer.root) || side === "shared" || side === "server") continue;
      queue.push({ file: resolved, via: [...via, path] });
    }
  }
}

export function existingModule(ctx: RuleContext, path: string) {
  if (/\.[cm]?[jt]sx?$|\.vue$/.test(path) && ctx.fs.stat(path)?.isFile()) return path;
  for (const candidate of [
    ...EXTENSIONS.map((extension) => `${path}${extension}`),
    ...EXTENSIONS.map((extension) => `${path}/index${extension}`),
  ])
    if (ctx.fs.stat(candidate)?.isFile()) return candidate;
}

function scanModule(scope: ScriptScope, nitroNames: Set<string>, ctx: RuleContext) {
  const imports: string[] = [];
  const appNames = ctx.project.nuxt?.autoImports;
  const appOnlyName = (name: string) =>
    !nitroNames.has(name) &&
    !BOTH_SIDES.has(name) &&
    (APP_ONLY_CALLS.has(name) || isAppAutoImport(appNames?.get(name)));
  const isUnboundValue = (node: Node) => {
    const reference = scope.references.get(node);
    return reference?.isValueReference && !reference.resolved && reference.isRead();
  };
  let reason: string | undefined;
  let use: string | undefined;
  walkValues(scope.ast, (node, ancestors) => {
    if (reason) return;
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportAllDeclaration":
      case "ExportNamedDeclaration": {
        const specifier = staticString(node.source);
        const kind = node.type === "ImportDeclaration" ? node.importKind : node.exportKind;
        if (!specifier || kind === "type") return;
        const specifiers: Array<ImportDeclarationSpecifier | ExportSpecifier> =
          node.type === "ExportAllDeclaration" ? [] : node.specifiers;
        const values = specifiers.filter((item) => specifierKind(item) !== "type");
        if (specifiers.length && !values.length) return;
        if (APP_ONLY_PACKAGE.test(specifier)) reason = `imports ${specifier}`;
        else if (specifier === "#imports" || specifier === "vue") {
          for (const item of values) {
            const name =
              item.type === "ImportSpecifier"
                ? moduleExportName(item.imported)
                : item.type === "ExportSpecifier"
                  ? moduleExportName(item.local)
                  : undefined;
            if (!name) continue;
            if (specifier === "#imports" && appOnlyName(name))
              reason = `imports ${name} from #imports`;
            if (specifier === "vue" && VUE_CONTEXT_APIS.has(name)) reason = `imports vue (${name})`;
            if (reason) break;
          }
        } else imports.push(specifier);
        return;
      }
      case "ImportExpression": {
        const specifier = staticString(node.source);
        if (specifier && APP_ONLY_PACKAGE.test(specifier)) reason = `imports ${specifier}`;
        else if (specifier) imports.push(specifier);
        return;
      }
      case "CallExpression":
        if (
          node.callee.type === "Identifier" &&
          appOnlyName(node.callee.name) &&
          isUnboundValue(node.callee)
        )
          use ??= `calls ${node.callee.name}()`;
        return;
      case "Identifier":
        if (
          BROWSER_GLOBALS.has(node.name) &&
          isUnboundValue(node) &&
          isGlobalRead(node, ancestors.at(-1)) &&
          !isGuardedGlobalRead(ctx, node, ancestors, isUnboundValue)
        )
          use ??= `reads the browser global ${node.name}`;
    }
  });
  return { reason: reason ?? use, imports };
}

function specifierKind(item: ImportDeclarationSpecifier | ExportSpecifier) {
  if (item.type === "ImportSpecifier") return item.importKind;
  return item.type === "ExportSpecifier" ? item.exportKind : undefined;
}

// Nitro does not auto-import the app's names, except shared/ code, which both sides scan.
function isAppAutoImport(entry: AutoImportEntry | undefined) {
  if (!entry || entry.type) return false;
  return !/(^|\/)shared\//.test(toPosixPath(entry.from));
}

function isGlobalRead(node: Node, parent: Node | undefined) {
  if (!parent) return true;
  if (parent.type === "UnaryExpression" && parent.operator === "typeof") return false;
  if (parent.type === "MemberExpression" && parent.property === node && !parent.computed)
    return false;
  if (parent.type === "Property" && parent.key === node) return parent.computed || parent.shorthand;
  if (parent.type === "MethodDefinition" && parent.key === node) return parent.computed;
  if (parent.type === "PropertyDefinition" && parent.key === node) return parent.computed;
  return true;
}

function isGuardedGlobalRead(
  ctx: RuleContext,
  node: NodeOf<"Identifier">,
  ancestors: Node[],
  isUnboundValue: (node: Node) => boolean | undefined,
) {
  if (!BROWSER_EXCLUSIVE_GLOBALS.has(node.name) && node.name !== "navigator") return false;
  if (
    node.name === "navigator" &&
    navigatorAvailability(ctx, navigatorMember(node, ancestors.at(-1))) === "unavailable"
  )
    return false;
  let child: Node = node;
  for (let index = ancestors.length - 1; index >= 0; index--) {
    const parent = ancestors[index];
    if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
      if (
        (child === parent.consequent || child === parent.alternate) &&
        testsGlobalPresence(parent.test, node.name, child === parent.consequent, isUnboundValue)
      )
        return true;
    } else if (
      parent.type === "LogicalExpression" &&
      child === parent.right &&
      (parent.operator === "&&" || parent.operator === "||") &&
      testsGlobalPresence(parent.left, node.name, parent.operator === "&&", isUnboundValue)
    )
      return true;
    child = parent;
  }
  return false;
}

function navigatorMember(node: NodeOf<"Identifier">, parent: Node | undefined): string | undefined {
  if (node.name !== "navigator" || parent?.type !== "MemberExpression" || parent.object !== node)
    return;
  return parent.computed ? staticString(parent.property) : parent.property.name;
}

function navigatorAvailability(ctx: RuleContext, member: string | undefined): Availability {
  const locale = navigatorLocale(ctx);
  if (locale === "no-navigator") return "available";
  if (member && BROWSER_ONLY_NAVIGATOR_MEMBERS.has(member)) return "unavailable";
  if (member === "language" || member === "languages") return locale;
  if (member && SHARED_NAVIGATOR_MEMBERS.has(member)) return "available";
  return "unknown";
}

function navigatorLocale(ctx: RuleContext): NavigatorLocale {
  const key = "nuxt:nitro-navigator-locale";
  const cached = ctx.cache.get<NavigatorLocale>(key);
  if (cached) return cached;
  const locale = configuredNavigatorLocale(ctx);
  ctx.cache.set(key, locale);
  return locale;
}

function configuredNavigatorLocale(ctx: RuleContext): NavigatorLocale {
  const options = readStaticConfigOptions(ctx, "nuxt");
  if (hasUnresolvedNitroConfig(ctx, options)) return "unknown";
  const option = configLookup(options);
  const standaloneOptions = readStaticConfigOptions(ctx, "nitro-file");
  if (hasUnresolvedNitroConfig(ctx, standaloneOptions)) return "unknown";
  const standalone = configLookup(standaloneOptions);
  const merged = (path: string) => option(path) ?? standalone(path);
  const preset = merged("nitro.preset")?.value;
  if (typeof preset !== "string") return "unknown";
  const name = preset.replaceAll("_", "-");
  if (name === "node-server") return "available";
  if (
    !["cloudflare-module", "cloudflare-workers", "cloudflare-durable", "cloudflare-pages"].includes(
      name,
    )
  )
    return "unknown";

  if (["nitro.rootDir", "nitro.cloudflare", "nitro.cloudflare.wrangler"].some(merged))
    return "unknown";
  if (hasExternalWorkersConfig(ctx)) return "unknown";
  const deploy = merged("nitro.cloudflare.deployConfig");
  if (deploy && deploy.value !== true) return "unknown";
  const dateOverride = merged("nitro.cloudflare.wrangler.compatibility_date");
  const date = dateOverride
    ? dateOverride.value
    : workersDate(
        option("nitro.compatibilityDate"),
        option("compatibilityDate"),
        standalone("nitro.compatibilityDate"),
      );
  const flagPath = "nitro.cloudflare.wrangler.compatibility_flags";
  const flagOptions = [option(flagPath), standalone(flagPath)];
  if (flagOptions.some((entry) => entry && !entry.strings)) return "unknown";
  const flags = flagOptions.flatMap((entry) => entry?.strings ?? []);
  const knownDate = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
  if (flags.includes("global_navigator") && flags.includes("no_global_navigator")) return "unknown";
  if (flags.includes("enable_navigator_language") && flags.includes("disable_navigator_language"))
    return "unknown";
  if (flags.includes("no_global_navigator")) return "no-navigator";
  if (!flags.includes("global_navigator") && knownDate && knownDate < "2022-03-21")
    return "no-navigator";
  if (flags.includes("enable_navigator_language")) return "available";
  if (!knownDate && !flags.includes("global_navigator")) return "unknown";
  if (flags.includes("disable_navigator_language")) return "unavailable";
  if (!knownDate) return "unknown";
  return knownDate >= "2025-05-19" ? "available" : "unavailable";
}

function configLookup(options: StaticConfigOption[]) {
  return (path: string) => options.findLast((entry) => entry.path.join(".") === path);
}

function workersDate(
  inline: StaticConfigOption | undefined,
  nuxt: StaticConfigOption | undefined,
  standalone: StaticConfigOption | undefined,
) {
  const toDates = (option: StaticConfigOption | undefined) =>
    !option
      ? {}
      : typeof option.value === "string" && option.value
        ? { default: option.value }
        : option.dates;
  const input = toDates(inline ?? nuxt ?? standalone);
  const defaults = toDates(standalone);
  if (!input || (!defaults && (!inline || inline.dates))) return;
  const dates = inline && !inline.dates ? input : { ...defaults, ...input };
  return Object.hasOwn(dates, "cloudflare") ? dates.cloudflare : dates.default;
}

function hasExternalWorkersConfig(ctx: RuleContext) {
  if (
    ["", ".json", ".jsonc", ".json5", ".yaml", ".yml", ".toml"].some((ext) =>
      ctx.fs.exists(resolve(ctx.project.root, `nitro.config${ext}`)),
    )
  )
    return true;
  const files = ["wrangler.toml", "wrangler.json", "wrangler.jsonc", ".nitrorc"];
  for (let dir = ctx.project.root; ; dir = dirname(dir)) {
    if (files.some((file) => ctx.fs.exists(resolve(dir, file)))) return true;
    if (dir === dirname(dir)) return false;
  }
}

function testsGlobalPresence(
  test: Node,
  name: string,
  outcome: boolean,
  isUnboundValue: (node: Node) => boolean | undefined,
) {
  if (test.type !== "BinaryExpression") return false;
  const operator = test.operator;
  if (outcome ? operator !== "!==" && operator !== "!=" : operator !== "===" && operator !== "==")
    return false;
  const isTypeofGlobal = (operand: Node) =>
    operand.type === "UnaryExpression" &&
    operand.operator === "typeof" &&
    operand.argument.type === "Identifier" &&
    operand.argument.name === name &&
    isUnboundValue(operand.argument);
  return (
    (isTypeofGlobal(test.left) && staticString(test.right) === "undefined") ||
    (isTypeofGlobal(test.right) && staticString(test.left) === "undefined")
  );
}

/** Visits `node` and every node below it except type declarations, with the nodes above it. */
/** `walk` over value code only, passing each node's ancestors, nearest last. */
function walkValues(root: Node, visit: (node: Node, ancestors: Node[]) => void) {
  const ancestors: Node[] = [];
  walk(root, (node, parent) => {
    while (ancestors.length && ancestors.at(-1) !== parent) ancestors.pop();
    if (TYPE_DECLARATIONS.has(node.type)) return false;
    if (parent && TYPE_KEYS.some((key) => Reflect.get(parent, key) === node)) return false;
    visit(node, ancestors);
    ancestors.push(node);
  });
}
