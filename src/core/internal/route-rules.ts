import { defu } from "defu";
import { resolve } from "pathe";
import { createRouter, toRouteMatcher, type RouteMatcher } from "radix3";
import type { ProjectInfo } from "../primitives.js";

// Route rules as Nitro applies them: the rules the Nuxt module records from Nitro's resolved
// options, matched with Nitro's own matcher (radix3 `toRouteMatcher`) and merged with `defu`, most
// specific rule first, as `getRouteRulesForPath` does in nitropack's runtime.

export interface NitroRouteRules {
  cache?: false | ({ swr?: boolean; maxAge?: number; varies?: unknown } & Record<string, unknown>);
  swr?: boolean | number;
  isr?: unknown;
  prerender?: boolean;
  ssr?: boolean;
  redirect?: { to: string; statusCode?: number };
  proxy?: unknown;
  [key: string]: unknown;
}

export interface RouteRulesForRoute {
  /** The route as the framework resolved it, such as `/blog/:slug()`. */
  route: string;
  /** The matching rule keys, least specific first. */
  patterns: string[];
  /** The merged rules for those keys. */
  rules: NitroRouteRules;
}

export type RouteRulesFact =
  | { state: "resolved"; routes: RouteRulesForRoute[] }
  /** The resolved pages or server handlers do not serve this file. */
  | { state: "absent" }
  | { state: "unknown"; reason: string };

export type RouteRulesProject = Pick<ProjectInfo, "root" | "nuxt">;

export type SharedCacheKind = "cache" | "swr" | "isr" | "prerender";

interface Matcher {
  rules: Map<string, NitroRouteRules>;
  matcher: RouteMatcher;
}

const ROUTE_RULES_GAP = "vite-doctor/nuxt-route-rules";
const matchers = new WeakMap<object, Matcher>();

export function resolvedRouteRulesForPath(
  project: RouteRulesProject,
  path: string,
): NitroRouteRules | undefined {
  const manifest = project.nuxt?.manifest;
  if (!manifest?.isCurrent || manifest.routeRulePagesCurrent !== true) return;
  const matcher = routeRulesMatcher(project);
  return matcher ? match(matcher, path).rules : undefined;
}

/** Route rules for the page that `file` defines, from the pages Nuxt resolved. */
export function pageRouteRules(project: RouteRulesProject, file: string): RouteRulesFact {
  const manifest = project.nuxt?.manifest;
  if (!manifest?.hasManifest || !manifest.isCurrent || !manifest.pages?.length)
    return { state: "unknown", reason: "no current Doctor manifest records the resolved pages" };
  if (manifest.routeRulePagesCurrent === false) return stalePageRules();
  const target = samePath(project.root, file);
  const routes = manifest.pages.flatMap((page) =>
    page.file && page.path && samePath(project.root, page.file) === target ? [page.path] : [],
  );
  if (!routes.length) return { state: "absent" };
  const matcher = routeRulesMatcher(project);
  if (!matcher) return unknownRules();
  const resolved: RouteRulesForRoute[] = [];
  for (const route of new Set(routes)) {
    // Nuxt resolves nested pages relative to their parent, which the manifest does not record.
    if (!route.startsWith("/"))
      return { state: "unknown", reason: `the page route ${route} is nested under a parent page` };
    if (/[:*\\]/.test(route))
      return {
        state: "unknown",
        reason: `the cache coverage of dynamic page route ${route} is unproven`,
      };
    resolved.push({ route, ...match(matcher, route) });
  }
  return { state: "resolved", routes: resolved };
}

/**
 * Route rules for the server handlers that `file` registers, from the handlers Nitro scanned.
 * Nitro decides whether to wrap a handler in `cachedEventHandler` from the rules for its route with
 * every param and `**` replaced by `_`, so this answers with the same sample path.
 */
export function handlerRouteRules(project: RouteRulesProject, file: string): RouteRulesFact {
  const manifest = project.nuxt?.manifest;
  if (!manifest?.hasManifest || !manifest.isCurrent || !manifest.resolvedServerHandlers)
    return {
      state: "unknown",
      reason: "no current Doctor manifest records the server handlers Nitro resolved",
    };
  if (manifest.routeRulePagesCurrent === false) return stalePageRules();
  const target = samePath(project.root, file);
  const routes = manifest.resolvedServerHandlers.flatMap((handler) =>
    !handler.middleware && handler.route && samePath(project.root, handler.file) === target
      ? [handler.route]
      : [],
  );
  if (!routes.length) return { state: "absent" };
  const matcher = routeRulesMatcher(project);
  if (!matcher) return unknownRules();
  return {
    state: "resolved",
    routes: [...new Set(routes)].map((route) => ({
      route,
      ...match(matcher, nitroHandlerRulePath(route)),
    })),
  };
}

function nitroHandlerRulePath(route: string) {
  return route.replace(/\*\*(?::\w+)?|:\w+/g, "_");
}

/**
 * Records that `file` makes per-request reads whose caching Doctor cannot decide, once per file.
 */
export function recordRouteRulesGap(
  project: Pick<ProjectInfo, "evidenceGaps">,
  file: string,
  reason: string,
) {
  const gaps = project.evidenceGaps ?? [];
  if (gaps.some((gap) => gap.source === ROUTE_RULES_GAP && gap.files.includes(file))) return;
  project.evidenceGaps = [
    ...gaps,
    {
      source: ROUTE_RULES_GAP,
      message: `${file} reads per-request state, and Doctor cannot tell whether a route rule caches its route: ${reason}. Run Nuxt with the Doctor module to write a current .nuxt/doctor.manifest.json.`,
      files: [file],
    },
  ];
}

export function hasRouteRulesEvidence(project: RouteRulesProject) {
  const nuxt = project.nuxt;
  return (
    nuxt?.manifest?.routeRulePagesCurrent === false ||
    Object.keys(nuxt?.manifest?.resolvedRouteRules ?? {}).length > 0 ||
    Object.keys(nuxt?.routeRules ?? {}).length > 0
  );
}

/** The ways the merged rules serve one response to more than one request. */
export function sharedCacheKinds(rules: NitroRouteRules): SharedCacheKind[] {
  const kinds: SharedCacheKind[] = [];
  if (rules.cache) kinds.push(rules.cache.swr ? "swr" : "cache");
  if (rules.prerender === true) kinds.push("prerender");
  return kinds;
}

export function pageIsrState(route: RouteRulesForRoute, project: RouteRulesProject) {
  const preset = project.nuxt?.manifest?.nitroPreset;
  if (!route.rules.isr || preset === "node-server" || preset === "node-cluster") return "off";
  // Vercel generates ISR entries from individual rules, not from the runtime radix3 merge.
  const exact = routeRulesMatcher(project)?.rules.get(route.route);
  if (preset === "vercel" && exact?.isr) return "on";
  return "unknown";
}

function match(
  matcher: Matcher,
  path: string,
  include: (key: string) => boolean = () => true,
): Omit<RouteRulesForRoute, "route"> {
  // Boundary: radix3 types route data loosely; matcherFor inserts `{ key }` for every route.
  const patterns = (matcher.matcher.matchAll(path) as Array<{ key: string }>)
    .map((entry) => entry.key)
    .filter(include);
  // matcherFor stores rules under every key it inserts into the router.
  const mostSpecificFirst = patterns.toReversed().map((key) => matcher.rules.get(key)!);
  // defu types its result as the merge of its arguments, which are all NitroRouteRules.
  return { patterns, rules: defu({}, ...mostSpecificFirst) as NitroRouteRules };
}

function routeRulesMatcher(project: RouteRulesProject): Matcher | null {
  const source = project.nuxt?.manifest?.resolvedRouteRules;
  return source ? matcherFor(source) : null;
}

/** Coverage for cache advice needs more than Nitro's sample match for a registered handler. */
export function hasNitroRouteCoverage(
  source: Record<string, unknown>,
  route: string,
  prerenderSeeds: readonly string[] = [],
) {
  const matcher = matcherFor(source);
  if (!/[:*\\]/.test(route)) {
    const path = route.replace(/\/$/, "") || "/";
    const { rules } = match(matcher, path);
    return (
      Boolean(rules.cache) ||
      isrEnabled(rules) ||
      (rules.prerender !== false &&
        (prerenderSeeds.includes(path) ||
          (path !== "/" && prerenderSeeds.includes(`${path}/`)) ||
          matcher.rules.get(path)?.prerender === true ||
          (path !== "/" && matcher.rules.get(`${path}/`)?.prerender === true)))
    );
  }

  const segments = routeSegments(route);
  const foldedSegments = routeSegments(route.toLowerCase());
  const covering = new Set<string>();
  const possibleOptOuts: NitroRouteRules[] = [];
  for (const [pattern, rules] of matcher.rules) {
    const coverage = routeRuleCoverage(routeSegments(pattern), segments);
    if (coverage === "full") covering.add(pattern);
    else if (
      (rules.cache === false || rules.isr === false) &&
      (coverage === "partial" ||
        routeRuleCoverage(routeSegments(pattern.toLowerCase()), foldedSegments) !== "disjoint")
    )
      possibleOptOuts.push(rules);
  }
  const { rules } = match(matcher, nitroHandlerRulePath(route), (pattern) => covering.has(pattern));
  return (
    (Boolean(rules.cache) && !possibleOptOuts.some((rule) => rule.cache === false)) ||
    (isrEnabled(rules) && !possibleOptOuts.some((rule) => rule.isr === false))
  );
}

function isrEnabled(rules: NitroRouteRules) {
  return rules.isr !== undefined && rules.isr !== false;
}

function routeSegments(path: string) {
  return path
    .replace(/^\/|\/$/g, "")
    .split("/")
    .filter(Boolean);
}

function routeRuleCoverage(pattern: string[], route: string[]): "full" | "partial" | "disjoint" {
  let coverage: "full" | "partial" = "full";
  for (const [index, ruleSegment] of pattern.entries()) {
    const routeSegment = route.at(index);
    if (ruleSegment.startsWith("**")) return coverage;
    if (routeSegment?.startsWith("**")) return "partial";
    if (!routeSegment) return "disjoint";
    if (ruleSegment === "*" || ruleSegment.startsWith(":")) continue;
    if (routeSegment === "*" || routeSegment.startsWith(":")) coverage = "partial";
    else if (ruleSegment !== routeSegment) return "disjoint";
  }
  if (pattern.length === route.length) return coverage;
  return route.length === pattern.length + 1 && route.at(-1)?.startsWith("**")
    ? "partial"
    : "disjoint";
}

function matcherFor(source: Record<string, unknown>): Matcher {
  let cached = matchers.get(source);
  if (cached) return cached;
  const rules = new Map<string, NitroRouteRules>();
  for (const [key, value] of Object.entries(source)) {
    if (!value || typeof value !== "object") continue;
    const path = key.startsWith("/") ? key : `/${key}`;
    rules.set(path, normalizeRouteRules(value as NitroRouteRules)); // Boundary: config JSON
  }
  const router = createRouter<{ key: string }>({
    routes: Object.fromEntries([...rules.keys()].map((key) => [key, { key }])),
  });
  cached = { rules, matcher: toRouteMatcher(router) };
  matchers.set(source, cached);
  return cached;
}

// Nitro normalizes `swr` into `cache` when it loads its options; manifests store the normalized
// rules, but normalizing again keeps rules from other sources in the same shape.
function normalizeRouteRules(input: NitroRouteRules): NitroRouteRules {
  const rules: NitroRouteRules = { ...input };
  if (input.swr) {
    rules.cache = { ...rules.cache, swr: true };
    if (typeof input.swr === "number") rules.cache.maxAge = input.swr;
  }
  if (input.cache === false || (input.swr === false && !input.cache)) rules.cache = false;
  return rules;
}

function samePath(root: string, file: string) {
  return resolve(root, file).replace(/\\/g, "/");
}

export function pageNeverRendersOnServer(project: RouteRulesProject, file: string): boolean {
  const manifest = project.nuxt?.manifest;
  return (
    manifest?.isCurrent === true &&
    manifest.routeRulePagesCurrent === true &&
    manifest.resolvedAppCurrent?.pages === true &&
    manifest.clientOnlyRoutePages?.includes(samePath(project.root, file)) === true
  );
}

function stalePageRules(): RouteRulesFact {
  return { state: "unknown", reason: "Nuxt page inputs changed or were not recorded" };
}

function unknownRules(): RouteRulesFact {
  return {
    state: "unknown",
    reason: "the Doctor manifest predates resolved route rules; regenerate it",
  };
}
