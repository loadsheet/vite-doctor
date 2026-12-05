import { relative } from "pathe";
import type { ComparisonRow, DoctorRunResult, ReportComparison } from "../primitives.js";
import { projectWorkspacePackages } from "../internal/applicability.js";
import { owningWorkspacePackage } from "../internal/workspace-packages.js";
import { isRecord } from "../internal/utils.js";

const METRIC_NAMES = [
  "any",
  "anyAliasUses",
  "assertions",
  "nonNull",
  "constantCatches",
  "cloneCopies",
  "moduleMocks",
  "longestFunction",
] as const;

/**
 * Compares a run with a saved JSON report: the count of each Diagnostic Code and each metric per
 * package, then the warning total against `--max-warnings`. It throws when the two runs did not
 * measure the same thing, naming what differs.
 */
export function compareWithSavedReport(
  result: DoctorRunResult,
  saved: unknown,
  file: string,
  maxWarnings: number | undefined,
): ReportComparison {
  if (!isRecord(saved) || saved.reportVersion !== 4 || !Array.isArray(saved.diagnostics)) {
    throw new Error(`${file} is not a vite-doctor JSON report (--format json).`);
  }
  const comparableDiagnostics =
    typeof saved.diagnosticSelection === "string" && result.diagnosticSelection !== undefined;
  const differences = [
    ...differ("preset", presetOf(saved.extends), presetOf(result.extends)),
    ...differ("scope", scopeOf(saved.scope), scopeOf(result.scope)),
    ...differ("evidence", evidenceOf(saved), evidenceOf(result)),
  ];
  if (comparableDiagnostics && saved.diagnosticSelection !== result.diagnosticSelection)
    differences.push("Diagnostic selection differs (check Rule selection, severity, and filters)");
  if (differences.length)
    throw new Error(`Cannot compare with ${file}: ${differences.join("; ")}.`);

  const counts = (
    diagnostics: ReadonlyArray<{ code: string; path: unknown }>,
    packages: readonly { root: string }[],
  ) => {
    const byKey = new Map<string, number>();
    for (const { code, path } of diagnostics) {
      const owner = typeof path === "string" ? owningWorkspacePackage(packages, path) : ".";
      const key = `${code}\0${owner}`;
      byKey.set(key, (byKey.get(key) ?? 0) + 1);
    }
    return byKey;
  };
  const current = counts(
    result.diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      path: diagnostic.file && relative(result.root, diagnostic.file),
    })),
    projectWorkspacePackages(result.project),
  );
  const previous = counts(
    comparableDiagnostics
      ? saved.diagnostics.filter(isRecord).map((diagnostic) => ({
          code: String(diagnostic.code),
          path: isRecord(diagnostic.location) ? diagnostic.location.path : undefined,
        }))
      : [],
    (Array.isArray(saved.workspacePackages) ? saved.workspacePackages : []).flatMap((pkg) =>
      isRecord(pkg) && typeof pkg.root === "string" ? [{ root: pkg.root }] : [],
    ),
  );

  const rows: ComparisonRow[] = [...new Set([...current.keys(), ...previous.keys()])]
    .sort()
    .map((key) => {
      const [name, root] = key.split("\0") as [string, string];
      return {
        kind: "code",
        name,
        package: root,
        value: current.get(key) ?? 0,
        previous: comparableDiagnostics ? (previous.get(key) ?? 0) : null,
        threshold: null,
      };
    });

  const savedMetrics = isRecord(saved.metrics) ? savedPackageMetrics(saved.metrics) : undefined;
  const currentMetrics = new Map(result.metrics?.packages.map((pkg) => [pkg.root, pkg]));
  for (const root of new Set([...currentMetrics.keys(), ...(savedMetrics?.keys() ?? [])])) {
    for (const name of METRIC_NAMES) {
      rows.push({
        kind: "metric",
        name,
        package: root,
        value: currentMetrics.get(root)?.[name].value ?? null,
        previous: savedMetrics?.get(root)?.get(name) ?? null,
        threshold: null,
      });
    }
  }

  const savedWarnings = isRecord(saved.summary) ? saved.summary.warn : undefined;
  return {
    against: file,
    rows,
    warnings: {
      value: result.summary.warn,
      previous: comparableDiagnostics && typeof savedWarnings === "number" ? savedWarnings : null,
      threshold: maxWarnings ?? null,
    },
  };
}

function savedPackageMetrics(metrics: Record<string, unknown>) {
  const byPackage = new Map<string, Map<string, number | null>>();
  for (const pkg of Array.isArray(metrics.packages) ? metrics.packages : []) {
    if (!isRecord(pkg) || typeof pkg.root !== "string") continue;
    byPackage.set(
      pkg.root,
      new Map(
        METRIC_NAMES.map((name) => {
          const metric = pkg[name];
          const value = isRecord(metric) && typeof metric.value === "number" ? metric.value : null;
          return [name, value];
        }),
      ),
    );
  }
  return byPackage;
}

function differ(what: string, saved: string, now: string): string[] {
  return saved === now ? [] : [`${what} differs (saved report: ${saved}; this run: ${now})`];
}

function presetOf(extendsValue: unknown): string {
  return JSON.stringify(extendsValue ?? "auto");
}

function scopeOf(scope: unknown): string {
  if (!isRecord(scope) || typeof scope.mode !== "string") return "unknown";
  return typeof scope.base === "string" ? `${scope.mode} since ${scope.base}` : scope.mode;
}

/** The evidence a run read or lacked, by source: a run that parsed less is not comparable. */
function evidenceOf(report: unknown): string {
  const sources = new Set<string>();
  const read = (list: unknown, key: string, prefix: string) => {
    for (const item of Array.isArray(list) ? list : [])
      if (isRecord(item) && typeof item[key] === "string") sources.add(`${prefix}${item[key]}`);
  };
  if (isRecord(report) && "project" in report && isRecord(report.project)) {
    // A run result keeps its evidence under `project`; a saved report keeps it at the top level.
    read(report.project.evidenceGaps, "source", "missing:");
    read(report.project.evidenceUsed, "source", "used:");
  } else if (isRecord(report)) {
    read(report.evidenceGaps, "source", "missing:");
    read(report.evidenceUsed, "source", "used:");
  }
  const named = isRecord(report) ? (report.sources ?? report.evidenceSources) : undefined;
  read(named, "name", "source:");
  return [...sources].sort().join(", ") || "none";
}
