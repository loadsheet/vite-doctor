import { relative } from "pathe";
import type {
  Confidence,
  Diagnostic,
  DiagnosticEvidence,
  DoctorReportFormat,
  DoctorRunResult,
  DoctorSeverity,
} from "../primitives.js";
import type { DoctorRunOptions } from "../config.js";
import { diagnosticMetadataByCode } from "../diagnostic-metadata.js";
import type { ReportReader } from "../internal/agent-runtime.js";
import { reportGroupKey, reportOrder } from "../internal/report-order.js";
import { unresolvedRuntimeInventory } from "../internal/runtime-packages.js";
import type { BudgetGroup, GroupShown } from "readerly";

export interface DoctorReportContext {
  runOptions?: Readonly<DoctorRunOptions>;
  /** Executable configuration explicitly selected by the CLI caller. */
  configFile?: string;
  /** Directory the caller ran Doctor from. Text report commands name the project relative to it. */
  cwd?: string;
  /** The `--format` the caller passed, which text report commands repeat. */
  formatFlag?: DoctorReportFormat;
  /** Plugin reports point at plugin options instead of CLI commands. */
  surface?: "cli" | "plugin";
  /** Who reads the report, which sets the Report Budget when `runOptions.maxChars` is unset. */
  reader?: ReportReader;
}

/** Diagnostics that share a severity, Diagnostic Code and confidence, in report order. */
export interface ReportGroup {
  key: string;
  severity: DoctorSeverity;
  code: string;
  ruleId: string;
  title: string;
  confidence?: Confidence;
  docs?: string;
  diagnostics: Diagnostic[];
  /** The remediation every Diagnostic of the group shares. */
  fix?: string;
  /** Evidence printed once for the group, with how many of its Diagnostics carry it. */
  evidence: Array<{ item: DiagnosticEvidence; count: number }>;
}

export type GroupHint = { rules: string; full: boolean } | "full";

export const FULL_PLUGIN_OPTIONS = { maxChars: "Infinity" } as const;

export function pluginHint(hint: GroupHint) {
  if (hint === "full") return FULL_PLUGIN_OPTIONS;
  return { rules: hint.rules, ...(hint.full ? FULL_PLUGIN_OPTIONS : {}) };
}

export function cliHint(hint: Exclude<GroupHint, "full">) {
  return ["--rules", hint.rules, ...(hint.full ? ["--full"] : [])];
}

export interface ProgressiveLayout {
  /** Head, tail and the longest footer, which a plan can never cut. */
  fixed: number;
  /** Exact complete rendering size, or Infinity once it cannot fit. */
  completeSize: number;
  groups: BudgetGroup[];
  render(shown: GroupShown[], hints: Array<GroupHint | undefined>): string;
}

export interface CountedRule {
  code: string;
  ruleId: string;
  title: string;
  severity: DoctorSeverity;
  count: number;
  files: number;
  hint: Exclude<GroupHint, "full">;
}

/** `path:line:column` relative to `root`, or the path alone for an unlocated Diagnostic. */
export function diagnosticLocation(root: string, diagnostic: Diagnostic): string {
  const path = relative(root, diagnostic.file) || ".";
  return diagnostic.range ? `${path}:${diagnostic.range.line}:${diagnostic.range.column}` : path;
}

export function isLocated(root: string, diagnostic: Diagnostic): boolean {
  return Boolean(diagnostic.range) || relative(root, diagnostic.file) !== "";
}

/** The location of a Diagnostic, or what it is about when it has no file of its own. */
export function diagnosticLabel(root: string, diagnostic: Diagnostic): string {
  return isLocated(root, diagnostic) || !diagnostic.subject
    ? diagnosticLocation(root, diagnostic)
    : diagnostic.subject;
}

export function groupDiagnostics(result: DoctorRunResult): ReportGroup[] {
  const ordered = reportOrder(result.diagnostics).map((diagnostics): ReportGroup => {
    const [diagnostic] = diagnostics;
    return {
      key: reportGroupKey(diagnostic),
      severity: diagnostic.severity,
      code: diagnostic.code,
      ruleId: diagnostic.ruleId,
      title:
        result.ruleTitles?.[diagnostic.ruleId] ??
        diagnosticMetadataByCode.get(diagnostic.code)?.title ??
        diagnostic.ruleId,
      confidence: diagnostic.confidence,
      docs: diagnostic.docs,
      diagnostics,
      evidence: [],
    };
  });
  for (const group of ordered) {
    const fixes = new Set(group.diagnostics.map((diagnostic) => diagnostic.diagnostic.fix));
    const [fix] = fixes;
    if (fixes.size === 1 && fix) group.fix = fix;
    const evidence = new Map<string, { item: DiagnosticEvidence; count: number }>();
    for (const diagnostic of group.diagnostics) {
      const seen = new Set<string>();
      for (const item of diagnostic.evidence ?? []) {
        const key = evidenceKey(item);
        if (seen.has(key)) continue;
        seen.add(key);
        const entry = evidence.get(key);
        if (entry) entry.count++;
        else evidence.set(key, { item, count: 1 });
      }
    }
    // Evidence of a single Diagnostic in a larger group belongs to that Diagnostic's detail.
    group.evidence = [...evidence.values()].filter(
      (entry) => entry.count > 1 || entry.count === group.diagnostics.length,
    );
  }
  return ordered;
}

export function evidenceKey(item: DiagnosticEvidence): string {
  return JSON.stringify([
    item.kind,
    item.summary,
    item.file,
    item.range && [item.range.start, item.range.end, item.range.line, item.range.column],
    item.relatedId,
  ]);
}

/** Diagnostic Codes with their counts, in report order. */
export function codeIndex(groups: ReportGroup[]): Record<string, number> {
  const codes: Record<string, number> = {};
  for (const group of groups)
    codes[group.code] = (codes[group.code] ?? 0) + group.diagnostics.length;
  return codes;
}

export function reportStatus(result: DoctorRunResult): "clean" | "findings" | "incomplete" {
  if (result.project.evidenceGaps?.length) return "incomplete";
  if (unresolvedRuntimeInventory(result.project).length) {
    return "incomplete";
  }
  return result.diagnostics.length > 0 ? "findings" : "clean";
}

export function serializeEvidence(result: DoctorRunResult, diagnostic: Diagnostic) {
  if (!diagnostic.evidence?.length) return undefined;
  return diagnostic.evidence.map((item) => serializeEvidenceItem(result, item));
}

export function serializeEvidenceItem(result: DoctorRunResult, item: DiagnosticEvidence) {
  return {
    kind: item.kind,
    summary: item.summary,
    path: item.file ? relative(result.root, item.file) : undefined,
    range: item.range,
    relatedId: item.relatedId,
  };
}
