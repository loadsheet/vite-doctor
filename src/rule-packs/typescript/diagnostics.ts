import { defineDoctorDiagnostics } from "../../core/diagnostics.js";

export const typescriptDiagnosticEntries = [
  { code: "TS0001", ruleId: "typescript/evidence/no-chained-type-assertions" },
  { code: "TS0002", ruleId: "typescript/evidence/no-object-parameters" },
  { code: "TS0003", ruleId: "typescript/evidence/no-unknown-type-aliases" },
  { code: "TS0004", ruleId: "typescript/evidence/no-caller-chosen-result-type" },
  { code: "TS0005", ruleId: "typescript/boundaries/no-unvalidated-deserialization" },
  // TS0006 and TS0007 belonged to removed rules; codes are never reused.
  {
    code: "TS0008",
    ruleId: "typescript/strict/require-safety-comment-for-type-assertion",
  },
  { code: "TS0009", ruleId: "typescript/evidence/no-widen-then-assert" },
  { code: "TS0010", ruleId: "typescript/performance/no-reduce-accumulator-copy" },
  { code: "TS0011", ruleId: "typescript/evidence/no-known-value-widening" },
  { code: "TS0012", ruleId: "typescript/performance/no-array-filter-map" },
  { code: "TS0013", ruleId: "typescript/boundaries/no-cross-realm-web-instanceof" },
  { code: "TS0014", ruleId: "typescript/boundaries/no-cross-realm-prototype-identity" },
  { code: "TS0015", ruleId: "typescript/boundaries/no-inherited-key-lookup" },
  { code: "TS0016", ruleId: "typescript/boundaries/no-cross-realm-builtin-instanceof" },
  { code: "TS0017", ruleId: "typescript/strict/no-comments" },
  { code: "TS0018", ruleId: "typescript/strict/no-repeated-safety-reason" },
  { code: "TS0019", ruleId: "typescript/evidence/no-never-under-safety" },
  { code: "TS0020", ruleId: "typescript/evidence/safety-witness-runs-first" },
] as const;

const typescriptDiagnosticRegistry = defineDoctorDiagnostics(typescriptDiagnosticEntries);
export const diagnostics = typescriptDiagnosticRegistry.diagnostics;
export const diagnosticCodesByRuleId = typescriptDiagnosticRegistry.codesByRuleId;
