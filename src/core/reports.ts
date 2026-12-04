import type { DoctorReportFormat, DoctorRunResult } from "./primitives.js";
import { createJsonReport, createSarifReport } from "./reports/machine.js";
import { progressiveReport, reportBudget } from "./reports/progressive.js";
import type { DoctorReportContext } from "./reports/shared.js";

export { createJsonReport, createSarifReport } from "./reports/machine.js";
export { createRulesReport, explainRule } from "./reports/rules.js";
export { diagnosticLocation, type DoctorReportContext, reportStatus } from "./reports/shared.js";
export { formatTextDiagnostic } from "./reports/text.js";

export function createTextReport(
  result: DoctorRunResult,
  context: DoctorReportContext = {},
): string {
  return progressiveReport(result, context, "text", reportBudget(context, "text"), true, "").report;
}

export function createAgentReport(
  result: DoctorRunResult,
  context: DoctorReportContext = {},
): string {
  return progressiveReport(result, context, "agent", reportBudget(context, "agent"), true).report;
}

export function createReport(
  result: DoctorRunResult,
  format: DoctorReportFormat = "text",
  context: DoctorReportContext = {},
): string {
  if (format === "json") return createJsonReport(result);
  if (format === "sarif") return createSarifReport(result);
  if (format === "agent") return createAgentReport(result, context);
  return progressiveReport(result, context, "text", reportBudget(context, "text"), true).report;
}
