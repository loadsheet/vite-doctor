import type { DoctorReportFormat, RulePack } from "../primitives.js";
import {
  allDiagnosticCodeListsByRuleId,
  allDiagnosticCodesByRuleId,
} from "../diagnostic-code-map.js";
import { DOCTOR_DIAGNOSTICS_DOCS_BASE } from "../diagnostic-constants.js";
import { diagnosticMetadataByCode, diagnosticMetadataByRuleId } from "../diagnostic-metadata.js";
import { codeForRuleId } from "../diagnostics.js";

/** Each documented Rule's Diagnostic Codes, read by any Rule id. */
const documentedCodeLists: Readonly<Record<string, readonly string[] | undefined>> =
  allDiagnosticCodeListsByRuleId;

export function createRulesReport(
  packs: RulePack[],
  format: Exclude<DoctorReportFormat, "sarif"> = "text",
): string {
  const rules = packs.flatMap((pack) =>
    pack.rules.map((rule) => ({
      pack: pack.name,
      version: pack.version,
      diagnosticCodes: rule.meta.diagnosticCodes ?? codeListForRule(pack, rule.meta.id),
      ...rule.meta,
    })),
  );
  if (format === "json") return `${JSON.stringify({ rules }, null, 2)}\n`;
  if (format === "agent") {
    return `${JSON.stringify({ schema: "vite-doctor.rules/v1", status: "ready", rules })}\n`;
  }
  const lines: string[] = [];
  for (const pack of packs) {
    lines.push(pack.name);
    for (const rule of pack.rules) lines.push(`  ${rule.meta.id} ${rule.meta.severity}`);
  }
  return `${lines.join("\n")}\n`;
}

export function explainRule(
  packs: RulePack[],
  ruleId: string,
  format: Exclude<DoctorReportFormat, "sarif"> = "text",
): string {
  const match = packs
    .flatMap((pack) => pack.rules.map((rule) => ({ pack, rule })))
    .find(
      (item) =>
        item.rule.meta.id === ruleId ||
        item.rule.meta.diagnosticCodes?.includes(ruleId) ||
        codeListForRule(item.pack, item.rule.meta.id).includes(ruleId),
    );
  if (!match) {
    const metadata = diagnosticMetadataByCode.get(ruleId) ?? diagnosticMetadataByRuleId.get(ruleId);
    if (!metadata) return "";
    const diagnosticCodes = [metadata.code];
    const meta = {
      id: metadata.ruleId,
      title: metadata.title,
      description: metadata.description,
      why: metadata.why,
      recommendedReplacement: metadata.fix,
      category: metadata.category,
      severity: metadata.severity,
      fixable: "no" as const,
      docsUrl: diagnosticReferenceUrl(metadata.code),
      diagnosticCodes,
      analysis: metadata.analysis,
    };
    const payload = {
      ...meta,
      diagnosticCodes,
      diagnostics: diagnosticCodes.map((code) => ({ code, docs: diagnosticReferenceUrl(code) })),
    };
    if (format === "json") return `${JSON.stringify(payload, null, 2)}\n`;
    if (format === "agent") {
      return `${JSON.stringify({ schema: "vite-doctor.explain/v1", status: "ready", ...payload })}\n`;
    }
    return (
      [
        `${meta.id} (${meta.severity})`,
        meta.title,
        meta.description,
        `Why: ${meta.why}`,
        `Prefer: ${meta.recommendedReplacement}`,
        `Diagnostics: ${diagnosticCodes.join(", ")}`,
        ...diagnosticCodes.map((code) => `Docs: ${diagnosticReferenceUrl(code)}`),
      ].join("\n") + "\n"
    );
  }
  const diagnosticCodes =
    match.rule.meta.diagnosticCodes ?? codeListForRule(match.pack, match.rule.meta.id);
  const documentedCodes = documentedCodeLists[match.rule.meta.id] ?? [];
  const packDocs: Readonly<Record<string, string | undefined>> =
    match.pack.diagnostics?.docsByCode ?? {};
  const diagnostics = diagnosticCodes.map((code) => ({
    code,
    docs:
      code in packDocs
        ? packDocs[code]
        : documentedCodes.includes(code)
          ? diagnosticReferenceUrl(code)
          : undefined,
  }));
  const payload = {
    pack: match.pack.name,
    diagnosticCodes,
    diagnostics,
    ...match.rule.meta,
  };
  if (format === "json") return `${JSON.stringify(payload, null, 2)}\n`;
  if (format === "agent") {
    return `${JSON.stringify({ schema: "vite-doctor.explain/v1", status: "ready", ...payload })}\n`;
  }
  const meta = match.rule.meta;
  return (
    [
      `${meta.id} (${meta.severity})`,
      meta.title,
      meta.description,
      meta.why ? `Why: ${meta.why}` : undefined,
      meta.recommendedReplacement ? `Prefer: ${meta.recommendedReplacement}` : undefined,
      `Diagnostics: ${diagnosticCodes.join(", ")}`,
      ...diagnostics.flatMap((diagnostic) => (diagnostic.docs ? [`Docs: ${diagnostic.docs}`] : [])),
      meta.docsUrl ? `Reference: ${meta.docsUrl}` : undefined,
    ]
      .filter(Boolean)
      .join("\n") + "\n"
  );
}

function diagnosticReferenceUrl(code: string) {
  return `${DOCTOR_DIAGNOSTICS_DOCS_BASE}/${code}`;
}

function codeListForRule(pack: RulePack, ruleId: string): string[] {
  const packCodes: Readonly<Record<string, readonly string[] | undefined>> | undefined =
    pack.diagnostics?.codesByRuleIdAll;
  if (packCodes?.[ruleId]) return [...packCodes[ruleId]];
  const code = codeForRuleId(allDiagnosticCodesByRuleId, ruleId);
  return code ? [code] : [];
}
