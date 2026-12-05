import { relative } from "pathe";
import type { Diagnostic, DoctorRunResult } from "../primitives.js";
import { FINGERPRINT_SCHEME } from "../diagnostic-constants.js";
import { reportStatus, serializeEvidence } from "./shared.js";

export function createJsonReport(result: DoctorRunResult): string {
  return `${JSON.stringify(
    {
      version: result.version,
      reportVersion: result.reportVersion ?? 4,
      fingerprintScheme: FINGERPRINT_SCHEME,
      status: reportStatus(result),
      framework: result.framework,
      root: result.root,
      scope: result.scope,
      summary: result.summary,
      diagnosticSelection: result.diagnosticSelection,
      diagnostics: result.diagnostics.map((diagnostic) => serializeDiagnostic(result, diagnostic)),
      suppressedDiagnostics: result.suppressedDiagnostics?.map((diagnostic) =>
        serializeDiagnostic(result, diagnostic),
      ),
      fixes: result.fixes,
      score: result.score,
      categoryScores: result.categoryScores,
      timings: result.timings,
      phases: result.phases,
      ruleTimings: result.ruleTimings,
      graph: result.graph,
      extends: result.extends,
      rulePacks: result.rulePacks,
      sources: result.evidenceSources?.map(({ name, label, targets }) => ({
        name,
        label,
        targets,
      })),
      workspacePackages: result.workspacePackages,
      metrics: result.metrics,
      comparison: result.comparison,
      evidenceGaps: result.project.evidenceGaps,
      evidenceUsed: result.project.evidenceUsed,
      runtimeGraph: result.project.runtimeGraph,
      nuxtCompatibility: result.project.nuxtCompatibility,
    },
    null,
    2,
  )}\n`;
}

function serializeDiagnostic(result: DoctorRunResult, diagnostic: Diagnostic) {
  return {
    fingerprint: diagnostic.fingerprint,
    code: diagnostic.code,
    rule: diagnostic.ruleId,
    severity: diagnostic.severity,
    confidence: diagnostic.confidence,
    category: diagnostic.category,
    message: diagnostic.why,
    remediation: diagnostic.diagnostic.fix,
    docs: diagnostic.docs,
    subject: diagnostic.subject,
    brief: diagnostic.brief,
    origin: diagnostic.origin,
    location: {
      path: relative(result.root, diagnostic.file),
      ...(diagnostic.range
        ? {
            line: diagnostic.range.line,
            column: diagnostic.range.column,
            start: diagnostic.range.start,
            end: diagnostic.range.end,
          }
        : {}),
    },
    evidence: serializeEvidence(result, diagnostic),
    data: diagnostic.data,
    editPlan: diagnostic.fix,
    related: diagnostic.related?.map((item) => ({
      path: relative(result.root, item.file),
      range: item.range,
      message: item.message,
    })),
    suppression: diagnostic.suppressed
      ? { suppressed: true, reason: diagnostic.suppressionReason }
      : undefined,
    analysis: diagnostic.analysisPhase,
  };
}

export function createSarifReport(result: DoctorRunResult): string {
  const status = reportStatus(result);
  const gaps = result.project.evidenceGaps;
  const ruleId = (diagnostic: Diagnostic) => `${diagnostic.ruleId}:${diagnostic.code}`;
  const rules = new Map<string, Diagnostic>();
  for (const diagnostic of result.diagnostics) rules.set(ruleId(diagnostic), diagnostic);
  return `${JSON.stringify(
    {
      version: "2.1.0",
      $schema: "https://json.schemastore.org/sarif-2.1.0.json",
      runs: [
        {
          properties: { status },
          invocations: [
            {
              executionSuccessful: status !== "incomplete",
              toolExecutionNotifications:
                status === "incomplete"
                  ? gaps?.length
                    ? gaps.map((gap) => ({
                        level: "error",
                        message: { text: gap.message },
                        properties: { source: gap.source, files: gap.files },
                      }))
                    : [
                        {
                          level: "error",
                          message: {
                            text: "Install project dependencies and run Doctor from the target package before relying on version-specific results.",
                          },
                        },
                      ]
                  : undefined,
            },
          ],
          columnKind: "utf16CodeUnits",
          tool: {
            driver: {
              name: "Vite Doctor",
              semanticVersion: result.version,
              rules: [...rules.values()].map((diagnostic) => ({
                id: ruleId(diagnostic),
                name: diagnostic.code,
                shortDescription: { text: diagnostic.code },
                helpUri: diagnostic.docs,
                properties: {
                  diagnosticCode: diagnostic.code,
                  category: diagnostic.category,
                  confidence: diagnostic.confidence,
                  analysisPhase: diagnostic.analysisPhase,
                },
              })),
            },
          },
          results: result.diagnostics.map((diagnostic) => ({
            ruleId: ruleId(diagnostic),
            rule: { id: ruleId(diagnostic) },
            level: sarifLevel(diagnostic.severity),
            message: { text: diagnostic.why },
            partialFingerprints: {
              "vite-doctor/v1": diagnostic.fingerprint,
            },
            properties: {
              confidence: diagnostic.confidence,
              diagnosticCode: diagnostic.code,
              docs: diagnostic.docs,
              evidenceKinds: diagnostic.evidence?.length
                ? diagnostic.evidence.map((item) => item.kind)
                : undefined,
              analysisPhase: diagnostic.analysisPhase,
              origin: diagnostic.origin,
              data: diagnostic.data,
            },
            locations: [
              {
                // What a live target sent, such as an MCP tool, named beside where to fix it.
                logicalLocations:
                  diagnostic.origin?.live?.length && diagnostic.subject
                    ? [{ name: diagnostic.subject, kind: "resource" }]
                    : undefined,
                physicalLocation: {
                  artifactLocation: { uri: sarifArtifactUri(result.root, diagnostic.file) },
                  region: diagnostic.range
                    ? {
                        startLine: diagnostic.range.line,
                        startColumn: diagnostic.range.column,
                      }
                    : undefined,
                },
              },
            ],
            relatedLocations: diagnostic.related?.map((item) => ({
              physicalLocation: {
                artifactLocation: { uri: sarifArtifactUri(result.root, item.file) },
                region: item.range
                  ? { startLine: item.range.line, startColumn: item.range.column }
                  : undefined,
              },
              message: { text: item.message },
            })),
          })),
        },
      ],
    },
    null,
    2,
  )}\n`;
}

function sarifArtifactUri(root: string, file: string): string {
  return relative(root, file).split("/").map(encodeURIComponent).join("/");
}

function sarifLevel(severity: Diagnostic["severity"]) {
  if (severity === "blocker" || severity === "error") return "error";
  if (severity === "warn") return "warning";
  return "note";
}
