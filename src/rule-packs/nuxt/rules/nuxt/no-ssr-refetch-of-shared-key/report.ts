import {
  type DiagnosticEvidence,
  type RuleContext,
  type SourceRange,
} from "../../../../../core/index.js";
import { diagnostics } from "../../../diagnostics.js";
import {
  CACHE_FIX,
  type CallSite,
  type Composable,
  type FetchCall,
  type KnownCall,
  type KnownSite,
  MAX_RELATED,
  ROLE_ORDER,
  RULE_ID,
  fixFor,
  isKnownCall,
  isKnownSite,
  siteLocation,
} from "./model.js";

export interface ReportState {
  composables: Map<string, Composable>;
  calls: FetchCall[];
  sites: CallSite[];
}

export type CoRendered = (a: CallSite, b: CallSite) => Promise<string | null>;

export async function reportSharedKeys(
  ctx: RuleContext,
  state: ReportState,
  coRendered: CoRendered,
) {
  const calls = [
    ...[...state.composables.values()].flatMap(({ calls }) => [...calls.values()]),
    ...state.calls,
  ];
  const groups = new Map<string, { calls: FetchCall[]; sites: CallSite[] }>();
  for (const call of calls) {
    const group = groups.get(call.groupKey) ?? { calls: [], sites: [] };
    group.calls.push(call);
    groups.set(call.groupKey, group);
  }
  for (const site of state.sites) groups.get(site.call.groupKey)?.sites.push(site);

  for (const group of groups.values()) {
    if (!group.calls.every(isKnownCall)) continue;
    const known = group.sites.filter(isKnownSite);
    const sites = known.filter((site) => site.call.verdict.fetches);
    const gated = known.filter((site) => site.call.verdict.enabled !== true);
    const unconditional = new Set<KnownSite>();
    const reasons = new Set<string>();
    const additional = new Map<KnownSite, string[]>();
    let conditional: { sites: KnownSite[]; conditions: string[]; reason: string } | undefined;
    for (const [index, left] of sites.entries()) {
      const leftOptions = left.call.verdict;
      for (let next = index + 1; next < sites.length; next++) {
        const right = sites[next];
        if (siteLocation(left) === siteLocation(right)) continue;
        const rightOptions = right.call.verdict;
        if (leftOptions.cached && rightOptions.cached) continue;
        const reason = await coRendered(left, right);
        if (!reason) continue;
        const enabled = await sharedEnabled(left, right, gated, coRendered);
        if (enabled === false) continue;
        const conditions = [
          ...new Set([
            ...(left.reachability ? [left.reachability] : []),
            ...(right.reachability ? [right.reachability] : []),
            ...leftOptions.conditions,
            ...rightOptions.conditions,
            ...(enabled === true ? [] : [enabled]),
          ]),
        ];
        if (conditions.length === 0) {
          unconditional.add(left).add(right);
          reasons.add(reason);
        } else {
          if (!conditional || conditions.length < conditional.conditions.length)
            conditional = { sites: [left, right], conditions, reason };
          for (const site of [left, right]) {
            const prior = additional.get(site);
            if (!prior || conditions.length < prior.length) additional.set(site, conditions);
          }
        }
      }
    }
    if (unconditional.size) {
      reportGroup(
        ctx,
        group.calls,
        [...unconditional],
        [...reasons],
        [],
        [...additional].filter(([site]) => !unconditional.has(site)),
      );
    } else if (conditional) {
      reportGroup(
        ctx,
        group.calls,
        conditional.sites,
        [conditional.reason],
        conditional.conditions,
      );
    }
  }
}

/** Even a caller with server/immediate disabled can install the shared entry. */
async function sharedEnabled(
  left: KnownSite,
  right: KnownSite,
  gated: KnownSite[],
  coRendered: CoRendered,
) {
  const enabled = left.call.verdict.enabled;
  if (enabled === false || right.call.verdict.enabled === false) return false;
  if (left.call === right.call && gated.every((site) => site.call === left.call)) return enabled;
  for (const candidate of gated) {
    if (left.call === right.call && candidate.call === left.call) continue;
    if (
      candidate === left ||
      candidate === right ||
      ((await coRendered(left, candidate)) && (await coRendered(right, candidate)))
    )
      return false;
  }
  return enabled;
}

function groupFix(
  ctx: RuleContext,
  calls: KnownCall[],
  location: (path: string, at: SourceRange) => string,
) {
  const cached = calls.filter((call) => call.verdict.cached);
  const reference =
    cached.map((call) => call.verdict.cacheReference).find(Boolean) ?? "sharedSsrCachedData";
  const introduction = cached.length
    ? `Reuse the existing getCachedData implementation as ${reference}: export/import that same function binding wherever needed. Preserve existing cache properties; if a callback is inline, extract it to this binding and replace its value without adding another property.`
    : `Define and export one shared binding, const ${reference} = ${CACHE_FIX}; import it wherever needed.`;
  const fixes = calls
    .filter((call) => {
      const verdict = call.verdict;
      return !verdict.cached || verdict.cacheReference !== reference || !verdict.defer;
    })
    .map((call) => {
      const verdict = call.verdict;
      const at = ctx.helpers.rangeFromOffsets(
        call.file.path,
        call.file.text,
        call.node.start,
        call.node.end,
      );
      const fix = verdict.cached
        ? `${verdict.cacheReference === reference ? "Keep getCachedData unchanged" : `Replace the existing getCachedData value with ${reference} (do not add another property)`}${verdict.defer ? "." : ` and set dedupe to 'defer' on the server only${call.factory?.param ? ` (use ${call.factory.param}.dedupe ?? 'defer' in the factory)` : ""}.`}`
        : fixFor(call, verdict.defer, reference);
      return `${location(call.file.displayPath, at)}: ${fix}`;
    });
  return `${introduction} Apply consistent options to every same-key definition: ${fixes.join(" ")} Use the same getCachedData function reference for all definitions sharing this key, preserving Nuxt's option consistency contract.`;
}

function reportGroup(
  ctx: RuleContext,
  calls: KnownCall[],
  sites: KnownSite[],
  reasons: string[],
  conditions: string[],
  additional: Array<[KnownSite, string[]]> = [],
) {
  sites.sort(
    (a, b) =>
      ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) ||
      a.file.displayPath.localeCompare(b.file.displayPath) ||
      a.node.start - b.node.start,
  );
  const participating = sites.map((site) => site.call);
  const uncached = participating.filter((call) => !call.verdict.cached);
  const primary = uncached.find((call) => call.composable) ?? uncached[0];
  const defer = participating.every((call) => call.verdict.defer);
  const seen = new Set<string>();
  const firstAtLocation = (site: CallSite) => {
    const id = siteLocation(site);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  };
  sites = sites.filter(firstAtLocation);
  additional = additional.filter(([site]) => firstAtLocation(site));
  const name = primary.composable ? `${primary.composable}()` : `${primary.callee}()`;
  const when = conditions.length ? ` when ${conditions.join(" and ")}` : "";
  const extra = additional.length
    ? ` Additional callers may also fetch when their conditions hold: ${additional
        .slice(0, 4)
        .map(
          ([site, gates]) => `${site.file.displayPath} (${site.label}) when ${gates.join(" and ")}`,
        )
        .join("; ")}.`
    : "";
  const where = sites
    .slice(0, 4)
    .map((site) => `${site.file.displayPath} (${site.label})`)
    .join(", ");
  const more = sites.length > 4 ? ` and ${sites.length - 4} more` : "";
  const mechanism = defer
    ? "dedupe: 'defer' only shares a request that is still in flight, so a caller that runs after the first request finished fetches again"
    : "a caller that runs after the first request finished fetches again, and the default dedupe: 'cancel' aborts and restarts a request that is still in flight";
  const text = primary.file.text;
  const range = ctx.helpers.rangeFromOffsets(
    primary.file.path,
    text,
    primary.node.start,
    primary.node.end,
  );
  const rangeOf = (site: CallSite) =>
    ctx.helpers.rangeFromOffsets(site.file.path, site.file.text, site.node.start, site.node.end);
  const location = (path: string, at: SourceRange) => `${path}:${at.line}:${at.column}`;
  ctx.report(
    diagnostics.NUXT0095({
      why: `${name} ${conditions.length ? "can fetch" : "fetches"} ${primary.keyLabel}, and ${sites.length} callers can run during the same server render: ${where}${more}. During SSR, Nuxt's default getCachedData returns payload data only while hydrating in the browser, so ${mechanism}. The callers can refetch during the render${when}.${extra}`,
      fix: calls.length === 1 ? fixFor(primary, defer) : groupFix(ctx, calls, location),
      sources: [
        location(primary.file.displayPath, range),
        ...sites
          .slice(0, MAX_RELATED)
          .map((site) => location(site.file.displayPath, rangeOf(site))),
      ],
    }),
    {
      ruleId: RULE_ID,
      severity: ctx.severity,
      category: "fetching",
      file: primary.file.path,
      range,
      confidence: conditions.length ? "heuristic-medium" : "heuristic-high",
      related: sites.slice(0, MAX_RELATED).map((site) => ({
        file: site.file.path,
        range: rangeOf(site),
        message: `Calls ${site.call.composable ?? site.call.callee}() during SSR (${site.label})`,
      })),
      evidence: [
        {
          kind: "ast",
          file: primary.file.path,
          range,
          summary: `${primary.callee}() ${conditions.length ? "may fetch during SSR" : "fetches during SSR"} without getCachedData${primary.verdict.defer ? "" : " or dedupe: 'defer'"}, with a key that does not change between calls.`,
        },
        ...reasons.slice(0, 4).map((reason): DiagnosticEvidence => ({
          kind: "graph",
          summary: `Same server render: ${reason}.${when ? ` Refetching is possible${when}.` : ""}`,
        })),
      ],
    },
  );
}
