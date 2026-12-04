import { defineDoctorDiagnostics, doctorDiagnosticsHost } from "./diagnostics.js";
import { doctorDiagnosticEntries } from "./diagnostic-registry.js";
import { viteDiagnosticEntries } from "../diagnostics.js";
import { designSystemDiagnosticEntries } from "../rule-packs/design-system/diagnostics.js";
import { h3DiagnosticEntries } from "../rule-packs/h3/diagnostics.js";
import { mcpDiagnosticEntries } from "../rule-packs/mcp/diagnostics.js";
import { nitroDiagnosticEntries } from "../rule-packs/nitro/diagnostics.js";
import { nuxtDiagnosticEntries } from "../rule-packs/nuxt/diagnostics.js";
import { packageDiagnosticEntries } from "../rule-packs/package/diagnostics.js";
import { piniaDiagnosticEntries } from "../rule-packs/pinia/diagnostics.js";
import { typescriptDiagnosticEntries } from "../rule-packs/typescript/diagnostics.js";
import { vueDiagnosticEntries } from "../rule-packs/vue/diagnostics.js";

/** Every built-in Diagnostic Code; each Rule Pack and Doctor itself owns its list. */
const allDoctorDiagnosticRegistry = defineDoctorDiagnostics([
  ...packageDiagnosticEntries,
  ...mcpDiagnosticEntries,
  ...piniaDiagnosticEntries,
  ...designSystemDiagnosticEntries,
  ...doctorDiagnosticEntries,
  ...vueDiagnosticEntries,
  ...viteDiagnosticEntries,
  ...h3DiagnosticEntries,
  ...nitroDiagnosticEntries,
  ...nuxtDiagnosticEntries,
  ...typescriptDiagnosticEntries,
]);

export const allDiagnosticCodesByRuleId = allDoctorDiagnosticRegistry.codesByRuleId;
export const allDiagnosticCodeListsByRuleId = allDoctorDiagnosticRegistry.codesByRuleIdAll;
doctorDiagnosticsHost.register(allDoctorDiagnosticRegistry);
export const allDiagnostics = allDoctorDiagnosticRegistry.diagnostics;
