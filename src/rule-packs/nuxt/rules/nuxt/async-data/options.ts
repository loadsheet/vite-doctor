import type { RuleContext } from "../../../../../core/index.js";

export const FETCH_ASYNC_DATA_COMPOSABLES = new Set(["useFetch", "useLazyFetch"]);

export const MUTATING_METHODS = new Set(["PATCH", "PUT", "DELETE"]);
export const WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);
export const DEFAULT_WRITE_LIKE_PATH_SEGMENTS = [
  "create",
  "save",
  "update",
  "delete",
  "send",
  "submit",
  "trigger",
  "run",
  "job",
  "recalculate",
  "settings",
];

export type ReplayableFindingConfidence =
  | "proven-write"
  | "explicit-replay-risk"
  | "heuristic-side-effect";

export interface AsyncDataRuleOptions {
  readonlyPaths?: string[];
  writeLikePathSegments?: string[];
  sideEffectCallees?: string[];
  allowPreviewBroadEnablementWithExplicitCallbacks?: boolean;
}

export function asyncDataRuleOptions(ctx: RuleContext): AsyncDataRuleOptions {
  return ctx.options ?? {};
}

export function replayableSeverity(
  confidence: ReplayableFindingConfidence,
  fallback: "warn" | "error" = "warn",
): "warn" | "error" {
  return confidence === "proven-write" ? "error" : fallback;
}

export function isQueryLikePath(path: string | null): boolean {
  if (!path) return false;
  return /(?:^|\/)(query|search)(?:\/|$)|\/details\/query(?:\/|$)/i.test(path);
}

export function isReadonlyPath(path: string | null, options: AsyncDataRuleOptions): boolean {
  return Boolean(
    path && (options.readonlyPaths ?? []).some((pattern) => pathMatches(pattern, path)),
  );
}

export function isReadonlyRequestPath(path: string | null, options: AsyncDataRuleOptions): boolean {
  return (
    isReadonlyPath(path, options) || (isQueryLikePath(path) && !isWriteLikePath(path, options))
  );
}

export function hasKnownPathname(path: string | null): boolean {
  const pathname = path?.split(/[?#]/, 1)[0] ?? "";
  return pathname === "/" || /[^*/]/.test(pathname);
}

export function isWriteLikePath(path: string | null, options: AsyncDataRuleOptions): boolean {
  if (!path) return false;
  const segments = options.writeLikePathSegments ?? DEFAULT_WRITE_LIKE_PATH_SEGMENTS;
  return path
    .split(/[/?#]+/)
    .flatMap((part) => part.split("-"))
    .some((part) => segments.some((segment) => part.toLowerCase() === segment.toLowerCase()));
}

function pathMatches(pattern: string, path: string): boolean {
  if (pattern === path) return true;
  let regex = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === "*" && pattern[i + 1] === "*") {
      regex += ".*";
      i += 1;
      continue;
    }
    if (char === "*") {
      regex += "[^/]*";
      continue;
    }
    regex += char.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${regex}$`).test(path);
}
