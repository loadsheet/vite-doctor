import { DEFAULT_REPORT_BUDGET, detect, type Detection, type Reader } from "readerly";
import { detectProvider } from "std-env";
import type { DoctorReportFormat } from "../primitives.js";

/** Who Doctor assumes reads a report when no `--format` is given. */
export type ReportReader = Reader;

export interface DoctorPresentation {
  format: DoctorReportFormat;
  reader: ReportReader;
  detectedAgent?: string;
  /** The agent report was picked because an agent reads it, not because the caller asked. */
  automatic: boolean;
}

// The Doctor process swaps the environment per run, so read it at call time. Doctor keeps its own
// CI test, std-env's provider list with any `CI` value counting, and hands readerly the answer.
function currentDetection(): Detection {
  const ci = Boolean(process.env.CI) || detectProvider().ci !== false;
  // Inherit from process.env rather than copy it, so lookups stay case-insensitive on Windows.
  const env: NodeJS.ProcessEnv = Object.assign(Object.create(process.env), {
    CI: ci ? "1" : "0",
  });
  if (env.CLAUDE_CODE) env.CLAUDECODE = "1";
  if (env.CODEX_SANDBOX_NETWORK_DISABLED) env.CODEX_SANDBOX = "1";
  if (env.OPENCODE_CLIENT) env.OPENCODE = "1";
  return detect({ env });
}

export function selectDoctorPresentation(
  explicitFormat?: DoctorReportFormat,
  detection: Detection = currentDetection(),
): DoctorPresentation {
  const { reader, agent } = detection;
  const format = explicitFormat ?? (reader === "agent" ? "agent" : "text");
  return {
    format,
    reader,
    ...(reader === "agent" && agent ? { detectedAgent: agent.id } : {}),
    automatic: !explicitFormat && format === "agent",
  };
}

/** The Report Budget when the caller sets none: CI logs keep the complete text report. */
export function defaultReportBudget(reader: ReportReader, format: DoctorReportFormat): number {
  return reader === "ci" && format === "text" ? Infinity : DEFAULT_REPORT_BUDGET;
}
