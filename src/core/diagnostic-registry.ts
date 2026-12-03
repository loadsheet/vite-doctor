/**
 * Doctor-owned Rule IDs that a Doctor Run reports as Diagnostics, so Rule config can set their
 * severity or turn them off.
 */
export const reportedDoctorRuleIds: ReadonlySet<string> = new Set([
  "doctor/inventory/unresolved-runtime",
  "doctor/baseline/stale-fingerprint-scheme",
  "doctor/baseline/resolved-entries",
  "doctor/config/unused-suppression",
  "doctor/inventory/empty-sfc",
  "doctor/inline/unused-suppression",
  "doctor/inline/unknown-suppression-rule",
  "doctor/config/default-config-file",
  "doctor/runtime/framework-diagnostic",
]);
