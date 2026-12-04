import { type Program } from "oxc-parser";
import { type RuleContext } from "../../../../../core/index.js";
import {
  type FunctionNode,
  type Node,
  type NodeOf,
  isFunctionNode,
} from "../../../../../core/ast.js";

export const RULE_ID = "nuxt/fetch/no-ssr-refetch-of-shared-key";
export const FETCH_CALLS = new Set(["useFetch", "useLazyFetch"]);
export const ASYNC_DATA_CALLS = new Set(["useAsyncData", "useLazyAsyncData"]);
export const FACTORY_CALLS = new Set(["createUseFetch", "createUseAsyncData"]);
export const NUXT_SOURCE_RE = /^(?:#imports|#app(?:\/.*)?|nuxt\/app|nuxt)$/;
export const SCRIPT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
// Options that feed useFetch's generated key when no explicit `key` is passed.
export const FETCH_KEY_OPTIONS = ["method", "baseURL", "query", "params", "body"];
export const CACHE_FIX =
  "(key, nuxtApp, ctx) => ctx.cause === 'initial' ? nuxtApp.payload.data[key] : undefined";
export const ALL = "*";
export const MAX_RELATED = 8;

export type CallNode = NodeOf<"CallExpression">;
export type ObjectNode = NodeOf<"ObjectExpression">;
export type Role = "app" | "page" | "layout" | "component" | "middleware" | "plugin";

export interface SourceFile {
  path: string;
  displayPath: string;
  text: string;
  program: Program;
  vue: boolean;
  setup?: { start: number; end: number };
  clientOnlyRanges: Array<[number, number]>;
  conditionalRanges: Array<[number, number]>;
  imports: Map<string, { source: string; imported: string }>;
  /** Module-level names with their initializer, null for destructured names and classes. */
  moduleBindings: Map<string, { init: Node | null; constant: boolean }>;
  shadowed: Set<string>;
}

export interface AppFile {
  role: Role;
  /** Layout or named middleware name; global middleware has none. */
  name?: string;
  global?: boolean;
}

export type Target = { nuxt: string } | { file: string; name: string } | { auto: string } | null;

export interface Factory {
  kind: "fetch" | "asyncData";
  text: string;
  options: Node | null | undefined;
  param?: string;
}

export interface OptionVerdict {
  fetches: boolean;
  defer: boolean;
  cached: boolean;
  cacheReference?: string;
  conditions: string[];
  enabled: boolean | string;
}

export interface FetchCall {
  groupKey: string;
  keyLabel: string;
  file: SourceFile;
  node: CallNode;
  callee: string;
  verdict: OptionVerdict | "unknown";
  factory?: Factory;
  composable?: string;
}

/** A call whose options could be read. */
export type KnownCall = FetchCall & { verdict: OptionVerdict };

/** Which side of each branching statement a call site sits on: an if side or switch entry labels. */
export type Branches = Map<Node, boolean | number[]>;

export interface CallSite {
  call: FetchCall;
  file: SourceFile;
  node: CallNode;
  app: AppFile;
  role: Role;
  branches: Branches;
  inlineMiddleware: boolean;
  label: string;
  reachability?: string;
}

export type KnownSite = CallSite & { call: KnownCall };

export interface Composable {
  fn: FunctionNode;
  calls: Map<Node, FetchCall>;
  written: Set<string>;
}

export interface PageMeta {
  layout: string | false | null | undefined;
  middleware: string[];
}

export const ROLE_ORDER: Role[] = ["plugin", "middleware", "app", "layout", "page", "component"];

export function isKnownCall(call: FetchCall): call is KnownCall {
  return call.verdict !== "unknown";
}

export function isKnownSite(site: CallSite): site is KnownSite {
  return isKnownCall(site.call);
}

export function fixFor(call: FetchCall, defer: boolean, cache = CACHE_FIX): string {
  const options = defer ? `getCachedData: ${cache}` : `dedupe: 'defer' and getCachedData: ${cache}`;
  const factory = call.factory;
  if (isFunctionNode(factory?.options)) {
    const param = factory.param ?? "defaults";
    return `Add ${defer ? "" : `dedupe: ${param}.dedupe ?? 'defer' and `}getCachedData: ${param}.getCachedData ?? (${cache}) to the server options this ${call.callee} factory returns${factory.param ? "" : ` (name its first parameter ${param})`}. Options a factory function returns override the caller's, so the ?? fallbacks keep caller overrides. Callers in one render then share the first request and its result; refresh() still fetches because its cause is not 'initial'.`;
  }
  return `Pass ${options} on the server only, for example \`...(import.meta.server && { ${defer ? "" : "dedupe: 'defer', "}getCachedData: ${cache} })\`. Callers in one render then share the first request and its result, and refresh() still fetches because its cause is not 'initial'. Keeping it off the client preserves Nuxt's default caching after hydration.`;
}

export function siteLabel(app: AppFile, inlineMiddleware: boolean) {
  if (inlineMiddleware) return "inline page middleware";
  if (app.role === "middleware") return app.global ? "global route middleware" : "route middleware";
  if (app.role === "app") return "app.vue";
  return app.role;
}

export function siteLocation(site: CallSite) {
  return `${site.file.path}:${site.node.start}`;
}

// Mirrors resolveComponentNameSegments in Nuxt's component scanner: a file name that repeats its
// directory prefix drops the duplicate, so components/viewer/ViewerFolder.vue is ViewerFolder.
export function componentNameSegments(fileName: string, prefixParts: string[]): string[] {
  const fileNameParts = splitByCase(fileName);
  const content = fileNameParts.join("/").toLowerCase();
  const nameParts = [...prefixParts];
  const matched: string[] = [];
  for (let index = prefixParts.length - 1; index >= 0; index--) {
    const part = prefixParts[index];
    matched.unshift(part.toLowerCase());
    const suffix = matched.join("/");
    if (
      content === suffix ||
      content.startsWith(`${suffix}/`) ||
      (part.toLowerCase() === content && prefixParts[index + 1] === part)
    )
      nameParts.length = index;
  }
  return [...nameParts, ...fileNameParts];
}

export function splitByCase(value: string): string[] {
  return value
    .split(/[-_/.]+/)
    .flatMap((part) => part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+/g) ?? []);
}

export function canInferComponentNames(ctx: RuleContext) {
  const nuxt = ctx.project.nuxt;
  return !nuxt?.manifest?.componentRegistrationStatus && !nuxt?.components.size;
}

export function upperFirst(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function tagComponentName(tag: string) {
  return tag
    .split("-")
    .map(upperFirst)
    .join("")
    .replace(/^Lazy(?=[A-Z])/, "");
}

export function mentions(names: string[]) {
  const escaped = [...new Set(names)].map((name) => name.replace(/[$]/g, "\\$&"));
  return new RegExp(`\\b(?:${escaped.join("|")})\\b`);
}

export function layoutName(path: string) {
  return path
    .split("/")
    .map((part) => part.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase())
    .join("-");
}
