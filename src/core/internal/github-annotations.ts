import { readFileSync } from "node:fs";
import { relative } from "pathe";
import { githubAnnotations as annotate, type DiagnosticRecord } from "readerly";
import type {
  Diagnostic,
  DoctorReportFormat,
  DoctorRunResult,
  SourceRange,
} from "../primitives.js";
import type { ReportReader } from "./agent-runtime.js";
import { lineColumnAt } from "./line-index.js";
import { reportOrder } from "./report-order.js";

const SEVERITIES = { blocker: "error", error: "error", warn: "warn" } as const;
const ANNOTATIONS_PER_KIND = 10;

/**
 * GitHub Actions workflow commands that annotate the PR diff with the errors and warnings of a
 * text report read in CI. Empty anywhere else.
 */
export function githubAnnotations(
  result: DoctorRunResult,
  format: DoctorReportFormat,
  reader: ReportReader | undefined,
  cwd: string,
): string {
  // The Doctor process swaps the environment per run, so read it at call time.
  if (reader !== "ci" || format !== "text" || !process.env.GITHUB_ACTIONS) return "";
  const workspace = process.env.GITHUB_WORKSPACE || cwd;
  const counts = { error: 0, warn: 0 };
  const records: DiagnosticRecord[] = [];
  for (const diagnostic of reportOrder(result.diagnostics).flat()) {
    if (diagnostic.severity === "info" || !relative(result.root, diagnostic.file)) continue;
    const severity = SEVERITIES[diagnostic.severity];
    if (counts[severity] === ANNOTATIONS_PER_KIND) continue;
    const file = relative(workspace, diagnostic.file);
    if (!file) continue;
    counts[severity]++;
    records.push({
      severity,
      code: diagnostic.code,
      message: diagnostic.brief ?? diagnostic.message,
      ...(diagnostic.docs ? { docs: diagnostic.docs } : {}),
      file,
      ...location(diagnostic),
    });
  }
  return annotate(records, ANNOTATIONS_PER_KIND);
}

function location(diagnostic: Diagnostic): Partial<DiagnosticRecord> {
  if (!diagnostic.range) return {};
  const { line, column } = diagnostic.range;
  const end = rangeEnd(diagnostic.file, diagnostic.range);
  return { line, column, ...(end ? { endLine: end.line, endColumn: end.column } : {}) };
}

function rangeEnd(file: string, range: SourceRange): { line: number; column: number } | undefined {
  if (range.end <= range.start) return undefined;
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  // The end is only an offset; trust it only when the start offset lands on the reported start.
  const start = lineColumnAt(source, range.start);
  if (start.line !== range.line || start.column !== range.column) return undefined;
  const end = lineColumnAt(source, range.end);
  return end.column === 1 ? lineColumnAt(source, range.end - 1) : end;
}
