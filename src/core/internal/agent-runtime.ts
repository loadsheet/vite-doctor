import { DEFAULT_REPORT_BUDGET, detect, type Detection, type Reader } from "readerly";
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

// The Doctor process swaps the environment per run, so `detect` reads it at call time.
export function selectDoctorPresentation(
  explicitFormat?: DoctorReportFormat,
  detection: Detection = detect(),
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
