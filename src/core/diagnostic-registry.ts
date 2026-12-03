import {
  defaultConfigDiagnosticMetadata,
  resolvedBaselineDiagnosticMetadata,
  runtimeFrameworkDiagnosticMetadata,
  workspaceDiagnosticMetadata,
} from "./diagnostic-metadata.js";

const codeEntryOf = <const Code extends string, const RuleId extends string>(metadata: {
  code: Code;
  ruleId: RuleId;
}) => ({ code: metadata.code, ruleId: metadata.ruleId });

/**
 * Doctor-owned Rule IDs that a Doctor Run reports as Diagnostics, so Rule config can set their
 * severity or turn them off.
 */
const reportedDoctorDiagnosticEntries = [
  { code: "DOC0022", ruleId: "doctor/inventory/unresolved-runtime" },
  { code: "DOC0032", ruleId: "doctor/baseline/stale-fingerprint-scheme" },
  codeEntryOf(resolvedBaselineDiagnosticMetadata),
  { code: "DOC0031", ruleId: "doctor/config/unused-suppression" },
  { code: "DOC0033", ruleId: "doctor/inventory/empty-sfc" },
  { code: "DOC0036", ruleId: "doctor/inline/unused-suppression" },
  { code: "DOC0037", ruleId: "doctor/inline/unknown-suppression-rule" },
  codeEntryOf(defaultConfigDiagnosticMetadata),
  codeEntryOf(runtimeFrameworkDiagnosticMetadata),
] as const;

/** Errors Doctor throws for a broken config, Rule Pack or Extension; they have no reference page. */
const thrownDoctorDiagnosticEntries = [
  { code: "DOC0012", ruleId: "doctor/internal/duplicate-diagnostic-code", docs: false },
  { code: "DOC0013", ruleId: "doctor/internal/missing-diagnostic-code", docs: false },
  { code: "DOC0014", ruleId: "doctor/internal/missing-diagnostic-name", docs: false },
  { code: "DOC0015", ruleId: "doctor/rule-pack/missing-recommended-preset", docs: false },
  { code: "DOC0016", ruleId: "doctor/config/invalid-extends-entry", docs: false },
  { code: "DOC0017", ruleId: "doctor/config/unknown-rule-pack", docs: false },
  { code: "DOC0018", ruleId: "doctor/config/unknown-preset", docs: false },
  { code: "DOC0019", ruleId: "doctor/config/invalid-rule-severity", docs: false },
  { code: "DOC0020", ruleId: "doctor/config/invalid-rule-config", docs: false },
  { code: "DOC0021", ruleId: "doctor/internal/missing-diagnostic-fix", docs: false },
  { code: "DOC0041", ruleId: "doctor/internal/fix-repeats-why", docs: false },
  { code: "DOC0023", ruleId: "doctor/rule-pack/duplicate-name", docs: false },
  { code: "DOC0024", ruleId: "doctor/config/ambiguous-rule-pack-alias", docs: false },
  { code: "DOC0025", ruleId: "doctor/baseline/invalid-input", docs: false },
  { code: "DOC0026", ruleId: "doctor/extension/duplicate-contributor-name", docs: false },
  { code: "DOC0027", ruleId: "doctor/extension/invalid-diagnostic-code", docs: false },
  { code: "DOC0028", ruleId: "doctor/extension/reserved-diagnostic-prefix", docs: false },
  { code: "DOC0029", ruleId: "doctor/extension/unloadable-host-entry", docs: false },
  { code: "DOC0030", ruleId: "doctor/rule/undeclared-cross-file-report", docs: false },
  { code: "DOC0034", ruleId: "doctor/rule/unknown-hook", docs: false },
  { code: "DOC0035", ruleId: "doctor/config/invalid-override", docs: false },
] as const;

/** Every Diagnostic Code Doctor itself owns, outside the Rule Packs. */
export const doctorDiagnosticEntries = [
  // The code of a Diagnostic an external Rule reports without one of its own.
  { code: "DOC9999", ruleId: "doctor/external-rule-diagnostic" },
  ...workspaceDiagnosticMetadata.map(codeEntryOf),
  ...thrownDoctorDiagnosticEntries,
  ...reportedDoctorDiagnosticEntries,
] as const;

export const reportedDoctorRuleIds: ReadonlySet<string> = new Set(
  reportedDoctorDiagnosticEntries.map((entry) => entry.ruleId),
);
