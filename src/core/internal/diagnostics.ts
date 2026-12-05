import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "pathe";
import type { DoctorConfig } from "../config.js";
import type {
  Diagnostic,
  DoctorRunResult,
  DoctorSeverity,
  DoctorFramework,
  ProjectInfo,
  SourceRange,
} from "../primitives.js";
import { unresolvedRuntimeInventory } from "./runtime-packages.js";
import type { GraphSummary } from "./cache-store.js";
import { FINGERPRINT_SCHEME } from "../diagnostic-constants.js";
import { defaultConfigDiagnosticMetadata } from "../diagnostic-metadata.js";
import {
  pruneBaselineEntries,
  staleBaselineRecovery,
  type Baseline,
  type BaselineEntry,
  type StaleBaseline,
} from "./baseline.js";
import {
  applyDiagnosticPolicy,
  settleDiagnosticIdentity,
  type DiagnosticPolicyResult,
} from "./diagnostic-policy.js";
import { hasRuleSourceCoverage, isTestFileHandle } from "./facts.js";
import { collectExternalGitChanges } from "./git-change-ranges.js";
import { isPathInside } from "./fix-application.js";
import {
  reportUnusedConfigSuppressions,
  reportUnusedInlineSuppressions,
} from "./unused-suppressions.js";
import {
  analyzesTestFiles,
  fileRuleConfig,
  topLevelRuleConfig,
  type ScanSession,
} from "./scan-session.js";
import { GitChangeUnavailableError, type ScanFileEntry } from "./source-inventory.js";
import { scoreDiagnostics } from "./scoring.js";
import { VERSION, isRecord, sha256, readFileSyncIfExists } from "./utils.js";
import { allDiagnosticCodesByRuleId, allDiagnostics } from "../diagnostic-code-map.js";
import { codeForRuleId, diagnosticForCode } from "../diagnostics.js";
import { doctorInternalDiagnostics } from "../internal-diagnostic-handles.js";
import type { Diagnostic as NosticsDiagnostic } from "nostics";

export const scopedReportLocations = Symbol("scoped report locations");

type ScopedReportLocations = {
  [scopedReportLocations]?: readonly { file: string; range: SourceRange }[];
};

export type AnchoredDiagnostic = Diagnostic & { fingerprintAnchor?: string };

export async function applyPolicyFilters(
  session: ScanSession,
  deferBaselineWrite = false,
): Promise<void> {
  const occurrences = new Map<string, { fingerprint: string; occurrence: number }>();
  session.diagnostics = settleDiagnosticIdentity(session.diagnostics, occurrences);
  const fingerprintAt: BaselineFingerprint = (diagnostic, projectRoot) => {
    if (projectRoot === session.root || !diagnostic.fingerprint) return diagnostic.fingerprint;
    const source = sourceTextFor(session, diagnostic.file);
    const entry = occurrences.get(diagnostic.fingerprint);
    if (
      (entry?.fingerprint ?? diagnostic.fingerprint) !==
      createDiagnosticFingerprint(session.root, diagnostic, source)
    )
      return diagnostic.fingerprint;
    const fingerprint = createDiagnosticFingerprint(projectRoot, diagnostic, source);
    return entry ? sha256(`${fingerprint}:${entry.occurrence}`) : fingerprint;
  };
  reportUnusedInlineSuppressions(session);
  reportUnusedConfigSuppressions(session);
  reportDefaultDeclarativeConfig(session);
  await applyReportEligibility(session);
  applySeverityFilter(session);
  const beforeOverlapSelection = session.diagnostics;
  const result = applyDiagnosticPolicy(
    {
      root: session.root,
      config: session.config,
      options: session.options,
      diagnostics: beforeOverlapSelection,
      packageRoots: baselinePackageRoots(session),
      completeRun: isCompleteRun(session),
      fingerprintAt,
      deferBaselineWrite,
    },
    preferModuleStateDiagnostics,
  );
  session.diagnostics = result.diagnostics;
  session.suppressedDiagnostics = result.suppressedDiagnostics;
  if (session.options.baseline)
    settleBaselineTotals(
      session,
      result,
      beforeOverlapSelection,
      fingerprintAt,
      deferBaselineWrite,
    );
  for (const baseline of result.staleBaselines) reportStaleBaseline(session, baseline);
  for (const baseline of result.currentBaselines)
    reportResolvedBaselineEntries(session, baseline, beforeOverlapSelection, fingerprintAt);
  for (const diagnostic of [...session.diagnostics, ...session.suppressedDiagnostics])
    delete (diagnostic as AnchoredDiagnostic).fingerprintAnchor;
}

type BaselineFingerprint = (diagnostic: Diagnostic, projectRoot: string) => string | undefined;

function baselinePackageRoots(session: ScanSession): string[] {
  return (session.project.workspacePackages ?? []).map((item) => item.root);
}

const moduleStateReplacements = new Map([
  ["NUXT0105", "NUXT0084"],
  ["NITRO0023", "NITRO0035"],
]);

function preferModuleStateDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  const overlapKey = ({ code, file, range }: Diagnostic) => {
    if (!range) return undefined;
    const preferred = moduleStateReplacements.get(code) ?? code;
    if (preferred !== "NUXT0084" && preferred !== "NITRO0035") return undefined;
    return JSON.stringify([preferred, file, range.start, range.end]);
  };
  const winners = new Map<string, Diagnostic>();
  for (const diagnostic of diagnostics) {
    const key = overlapKey(diagnostic);
    if (!key) continue;
    const winner = winners.get(key);
    const rank = severityRank(diagnostic.severity);
    if (
      !winner ||
      rank > severityRank(winner.severity) ||
      (rank === severityRank(winner.severity) && !moduleStateReplacements.has(diagnostic.code))
    )
      winners.set(key, diagnostic);
  }
  if (!winners.size) return diagnostics;
  return diagnostics.filter((diagnostic) => {
    const key = overlapKey(diagnostic);
    return !key || winners.get(key)?.code === diagnostic.code;
  });
}

function reportStaleBaseline(session: ScanSession, baseline: StaleBaseline): void {
  const ruleId = "doctor/baseline/stale-fingerprint-scheme";
  const severity = configuredDiagnosticSeverity(session, ruleId, baseline.file, "warn");
  if (!severity || !meetsMinimumSeverity(session, severity)) return;
  const path = relative(session.root, baseline.file) || baseline.file;
  const name = session.options.baseline ?? path;
  const writer =
    baseline.fingerprintScheme === undefined
      ? "does not record the fingerprint scheme it was written with"
      : `was written with fingerprint scheme ${baseline.fingerprintScheme}`;
  const warning = normalizeDiagnosticFromRuleCode({
    ruleId,
    severity,
    category: "baseline",
    file: baseline.file,
    why: `Baseline "${path}"${baseline.doctorVersion ? ` (Doctor ${baseline.doctorVersion})` : ""} ${writer}, but this Doctor uses fingerprint scheme ${FINGERPRINT_SCHEME}. Recorded findings whose fingerprints changed are reported as new by --new-only.`,
    suggestion: `${staleBaselineRecovery(name)} Then commit the updated baseline.`,
    confidence: "proven",
    analysisPhase: "manifest",
  });
  pushBaselineDiagnostic(session, warning);
}

// Whether a Diagnostic the run does not report is proof that its finding is gone. A threshold
// above info drops findings before the baseline sees them, so resolution is unproven there too.
function isCompleteRun(session: ScanSession): boolean {
  const { options } = session;
  return (
    !session.scopedReport &&
    !options.rules &&
    !options.analyses &&
    meetsMinimumSeverity(session, "info")
  );
}

// A missing fingerprint only proves resolution when a full run covered the recorded file,
// or proved that the file or required syntax is gone. For Rules that execute or report across
// files, the baseline location alone does not identify the inputs needed to reproduce the finding,
// so only count their entries when the run has no known gaps in project coverage.
function resolvedBaselineEntries(
  session: ScanSession,
  baseline: Baseline,
  emittedDiagnostics: Diagnostic[],
  projectScoped: boolean,
  fingerprintAt: BaselineFingerprint,
): Array<Required<BaselineEntry>> {
  const { root } = session;
  const { projectRoot } = baseline;
  const reported = new Set(
    emittedDiagnostics.map((diagnostic) => fingerprintAt(diagnostic, projectRoot)),
  );
  const coverage = ruleCoverage(session);
  const coversProjectInputs =
    projectScoped &&
    root === projectRoot &&
    session.config.include === undefined &&
    !session.config.exclude?.length &&
    !session.hasGitIgnoredSources &&
    !session.project.evidenceGaps?.length;
  const rules = new Map(session.enabledRules.map((rule) => [rule.meta.id, rule] as const));
  return baseline.entries.filter((entry): entry is Required<BaselineEntry> => {
    const { fingerprint, ruleId, file } = entry;
    if (reported.has(fingerprint) || !ruleId || !file) return false;
    const rule = rules.get(ruleId);
    if (!rule || coverage.partial.has(ruleId) || !topLevelRuleConfig(session, ruleId).enabled)
      return false;
    const crossFile =
      (rule.meta.execution ?? "file") !== "file" || rule.meta.reportScope === "project";
    const path = resolve(projectRoot, file);
    if (
      (projectRoot !== root && !isPathInside(root, path)) ||
      coverage.unproven.has(relative(root, path)) ||
      !fileRuleConfig(session, ruleId, path).enabled
    )
      return false;
    if (crossFile) return coversProjectInputs;
    const handle = session.handlesByPath.get(path);
    if (handle && isTestFileHandle(handle) && !analyzesTestFiles(rule)) return false;
    return handle ? hasRuleSourceCoverage(rule, handle) : !existsSync(path);
  });
}

function settleBaselineTotals(
  session: ScanSession,
  result: DiagnosticPolicyResult,
  emittedDiagnostics: Diagnostic[],
  fingerprintAt: BaselineFingerprint,
  deferBaselineWrite: boolean,
): void {
  const { recorded } = result;
  // Entries from another fingerprint scheme cannot match, so a missing one proves nothing.
  const provable =
    isCompleteRun(session) &&
    recorded.every((baseline) => baseline.fingerprintScheme === FINGERPRINT_SCHEME);
  const resolved = recorded.map((baseline) =>
    provable
      ? resolvedBaselineEntries(session, baseline, emittedDiagnostics, true, fingerprintAt)
      : [],
  );
  session.baselineSummary = {
    recorded: recorded.reduce((sum, baseline) => sum + baseline.entries.length, 0),
    ...(provable ? { resolved: resolved.reduce((sum, entries) => sum + entries.length, 0) } : {}),
    added: result.diagnostics.filter(
      (diagnostic) =>
        diagnostic.code !== "DOC0032" &&
        diagnostic.code !== "DOC0039" &&
        !result.isRecorded(diagnostic),
    ).length,
  };
  const { baseline: name } = session.options;
  if (session.options.pruneBaseline && name && !deferBaselineWrite) {
    // A file with another scheme throws, and it must do so before any other file is rewritten.
    const stale = (index: number) =>
      Number(recorded[index].fingerprintScheme !== FINGERPRINT_SCHEME);
    const order = [...recorded.keys()].sort((a, b) => stale(b) - stale(a));
    for (const index of order)
      pruneBaselineEntries(session.root, recorded[index], resolved[index], name);
  }
}

function reportResolvedBaselineEntries(
  session: ScanSession,
  baseline: Baseline,
  emittedDiagnostics: Diagnostic[],
  fingerprintAt: BaselineFingerprint,
): void {
  const { root } = session;
  if (!isCompleteRun(session)) return;
  const ruleId = "doctor/baseline/resolved-entries";
  const severity = configuredDiagnosticSeverity(session, ruleId, baseline.file, "info");
  if (!severity) return;
  const resolved = resolvedBaselineEntries(
    session,
    baseline,
    emittedDiagnostics,
    false,
    fingerprintAt,
  );
  if (!resolved.length) return;
  const path = relative(root, baseline.file) || baseline.file;
  const findings = resolved.length === 1 ? "1 finding" : `${resolved.length} findings`;
  const diagnostic = normalizeDiagnosticFromRuleCode({
    ruleId,
    severity,
    category: "baseline",
    file: baseline.file,
    why: `Baseline "${path}" records ${findings} that this full Doctor Run no longer reports. While the entries stay, --new-only hides the same findings if they come back.`,
    suggestion: `Delete only the fingerprints listed in this Diagnostic's evidence from "${path}". Leave the other entries in place and commit the updated baseline.`,
    confidence: "proven",
    analysisPhase: "manifest",
    evidence: resolved.map((entry) => ({
      kind: "manifest" as const,
      summary: `${entry.ruleId} no longer reports fingerprint ${entry.fingerprint} in ${entry.file}.`,
      file: resolve(baseline.projectRoot, entry.file),
    })),
  });
  pushBaselineDiagnostic(session, diagnostic);
}

// The baseline is not a source file, so its Diagnostics skip scope filtering but follow the
// same suppression policy as every other Diagnostic.
function pushBaselineDiagnostic(session: ScanSession, diagnostic: Diagnostic): void {
  diagnostic.fingerprint ??= createDiagnosticFingerprint(
    session.root,
    diagnostic,
    sourceTextFor(session, diagnostic.file),
  );
  const result = applyDiagnosticPolicy({
    root: session.root,
    config: session.config,
    options: { ...session.options, updateBaseline: false },
    diagnostics: [diagnostic],
    packageRoots: baselinePackageRoots(session),
  });
  session.diagnostics.push(...result.diagnostics);
  session.suppressedDiagnostics.push(...result.suppressedDiagnostics);
}

export function ruleCoverage(session: ScanSession) {
  const { root } = session;
  const workspacePackages = session.project.workspacePackages ?? [];
  return {
    ran: new Set(session.enabledRules.map((rule) => rule.meta.id)),
    // A Rule that runs on only some files cannot prove a finding or suppression stale.
    partial: new Set([
      ...session.overrideOnlyRules,
      ...session.ruleOverrides.flatMap((override) =>
        [...override.rules].flatMap(([ruleId, config]) => (config.enabled ? [] : [ruleId])),
      ),
    ]),
    analyzed: new Set(session.files.map((file) => relative(root, file.path))),
    unproven: new Set(
      (session.project.evidenceGaps ?? []).flatMap((gap) =>
        gap.files.map((file) => relative(root, resolve(root, file))),
      ),
    ),
    workspacePackages,
  };
}

function reportDefaultDeclarativeConfig(session: ScanSession): void {
  const { options } = session;
  const file = options.declarativeConfigFile;
  const value = options.config;
  if (!file || !value || session.scopedReport || options.rules || options.analyses) return;
  if (!selectsOnlyDefaults(value) || !selectsOnlyDefaults(shadowedHostSettings(session, value)))
    return;
  const { ruleId, severity, category, fix } = defaultConfigDiagnosticMetadata;
  const reported = session.diagnostics.length;
  pushDiagnostic(session, {
    ruleId,
    severity,
    category,
    file,
    why: "doctor.config.json selects nothing beyond Doctor's defaults, so this Doctor Run is the same without it. Doctor needs no config file: it activates Rule Packs from the project's dependencies.",
    suggestion: fix,
    confidence: "proven",
    analysisPhase: "manifest",
  });
  session.diagnostics = [
    ...session.diagnostics.slice(0, reported),
    ...settleDiagnosticIdentity(session.diagnostics.slice(reported)),
  ];
}

function shadowedHostSettings(session: ScanSession, config: DoctorConfig) {
  const inherited = session.project.nuxt?.doctorConfig;
  return Object.fromEntries(
    (["extends", "exclude", "suppressions"] as const)
      .filter((key) => config[key] !== undefined && inherited?.[key] !== undefined)
      .map((key) => [key, inherited?.[key]]),
  );
}

// `include: []` and `extends: []` select no files or no Rules, so only these values match the defaults.
function selectsOnlyDefaults(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([key, entry]) => {
    switch (key) {
      case "$schema":
        return true;
      case "extends":
        return (
          entry === "auto" ||
          (Array.isArray(entry) && entry.length > 0 && entry.every((item) => item === "auto"))
        );
      case "exclude":
      case "overrides":
      case "suppressions":
        return Array.isArray(entry) && entry.length === 0;
      case "rules":
      case "cache":
        return isRecord(entry) && Object.keys(entry).length === 0;
      case "score":
        return (
          isRecord(entry) &&
          Object.entries(entry).every(
            ([name, weights]) =>
              name === "weights" && isRecord(weights) && Object.keys(weights).length === 0,
          )
        );
      default:
        return false;
    }
  });
}

async function applyReportEligibility(session: ScanSession): Promise<void> {
  if (!session.scopedReport) return;
  const eligibility = new Map<string, ScanFileEntry["reportEligibility"]>(
    [...session.files, ...session.testFiles].map(
      (file) => [file.path, file.reportEligibility] as const,
    ),
  );
  // Files outside the source inventory, such as package.json and pnpm-lock.yaml, still carry
  // Diagnostics and manifest evidence, so their changed lines count like a source file's.
  const affected =
    session.options.affectedFiles &&
    new Set(session.options.affectedFiles.map((file) => resolve(session.root, file)));
  for (const change of session.gitChanges?.files ?? []) {
    if (!change.path) continue;
    const path = resolve(session.root, change.path);
    if (!eligibility.has(path) && (!affected || affected.has(path)))
      eligibility.set(path, {
        kind: "changed-lines",
        get ranges() {
          return change.reportRanges;
        },
      });
  }
  const projectRules = new Set(
    session.enabledRules
      .filter(
        ({ meta }) =>
          meta.execution === "manifest" ||
          meta.execution === "workspace" ||
          meta.reportScope === "project",
      )
      .map(({ meta }) => meta.id),
  );
  const manifestEvidence = (diagnostic: Diagnostic) =>
    !projectRules.has(diagnostic.ruleId)
      ? []
      : (diagnostic.evidence ?? []).flatMap(({ kind, file, range }) =>
          kind === "manifest" && file && range
            ? [{ file: resolve(session.root, file), range }]
            : [],
        );
  const external = new Map<string, NonNullable<ScanFileEntry["reportEligibility"]>>();
  if (session.gitChanges) {
    const files = new Set<string>();
    for (const diagnostic of session.diagnostics) {
      for (const { file } of manifestEvidence(diagnostic)) {
        if (!isPathInside(session.root, file) && (!affected || affected.has(file))) files.add(file);
      }
    }
    if (files.size) {
      const changes = await collectExternalGitChanges(
        session.root,
        session.gitChanges.base,
        [...files],
        session.options.since,
      );
      if (changes.status === "unavailable") throw new GitChangeUnavailableError(changes);
      for (const change of changes.files) {
        if (!change.path) continue;
        external.set(resolve(session.root, change.path), {
          kind: "changed-lines",
          get ranges() {
            return change.reportRanges;
          },
        });
      }
    }
  }
  const texts = new Map<string, string | undefined>();
  const sources = {
    get(file: string) {
      const handle = session.handlesByPath.get(file);
      if (handle) return handle.text;
      if (!texts.has(file)) texts.set(file, readTextOrUndefined(file));
      return texts.get(file);
    },
  };
  // Parser evidence about files outside the change belongs to the full run, not this report.
  if (session.project.evidenceGaps)
    session.project.evidenceGaps = session.project.evidenceGaps.filter(
      (gap) =>
        !gap.files.length ||
        (gap.source !== "script-parser" && gap.source !== "vue-sfc-parser") ||
        gap.files.some((file) => eligibility.get(file)),
    );
  const onChangedLine = (
    file: string,
    range: SourceRange,
    fileEligibility = eligibility.get(file),
  ) => {
    if (!fileEligibility) return false;
    if (fileEligibility.kind === "file") return true;
    const endLine = diagnosticEndLine(range, sources.get(file));
    return fileEligibility.ranges.some(
      (changed) => range.line <= changed.endLine && endLine >= changed.startLine,
    );
  };
  session.diagnostics = session.diagnostics.filter(
    (diagnostic: Diagnostic & ScopedReportLocations) => {
      const scopeLocations = diagnostic[scopedReportLocations];
      delete diagnostic[scopedReportLocations];
      // A live target, such as a deployed MCP server, runs the whole project rather than the
      // change, so a Git-scoped report keeps what it showed unless files were explicitly limited.
      if (session.gitChanges && !affected && diagnostic.origin?.live?.length) return true;
      const locations = [diagnostic, ...(diagnostic.related ?? [])];
      const located = locations.some((location) => {
        if (location.range) return onChangedLine(location.file, location.range);
        return diagnostic.range === undefined && eligibility.get(location.file) !== undefined;
      });
      // A manifest or lockfile entry is the cause of the finding even when the finding is
      // reported elsewhere, such as a lockfile route that reaches a second copy.
      return (
        located ||
        scopeLocations?.some(({ file, range }) => onChangedLine(file, range)) ||
        manifestEvidence(diagnostic).some(({ file, range }) =>
          onChangedLine(file, range, eligibility.get(file) ?? external.get(file)),
        )
      );
    },
  );
}

function readTextOrUndefined(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function diagnosticEndLine(range: NonNullable<Diagnostic["range"]>, source?: string): number {
  if (!source || range.end <= range.start) return range.line;
  const newlines = source.slice(range.start, range.end - 1).match(/\n/g)?.length ?? 0;
  return range.line + newlines;
}

function applySeverityFilter(session: ScanSession): void {
  if (!session.options.severity) return;
  session.diagnostics = session.diagnostics.filter((diagnostic) =>
    meetsMinimumSeverity(session, diagnostic.severity),
  );
}

export function meetsMinimumSeverity(session: ScanSession, severity: DoctorSeverity): boolean {
  const minimum = session.options.severity;
  return !minimum || severityRank(severity) >= severityRank(minimum);
}

function severityRank(severity: DoctorSeverity): number {
  if (severity === "blocker") return 4;
  if (severity === "error") return 3;
  if (severity === "warn") return 2;
  return 1;
}

export function createResult(
  project: ProjectInfo,
  root: string,
  diagnostics: Diagnostic[],
  suppressedDiagnostics: Diagnostic[],
  config: DoctorConfig,
  timings?: Record<string, number>,
  phases?: Record<string, number>,
  graph?: GraphSummary,
  scope: DoctorRunResult["scope"] = { mode: "all", files: 0 },
): DoctorRunResult {
  const scoring = scoreDiagnostics(diagnostics, config);
  return {
    version: VERSION,
    reportVersion: 4,
    framework: rootFramework(project),
    root,
    scope,
    score: scoring.score,
    categoryScores: scoring.categoryScores,
    summary: scoring.summary,
    diagnostics,
    suppressedDiagnostics,
    timings,
    phases,
    graph,
    project,
  };
}

// A single-package run's framework is the root's own, including a caller's override. In a
// workspace the run framework is a pick across packages, so the root reports its own entry.
function rootFramework(project: ProjectInfo): DoctorFramework {
  const packages = project.workspacePackages ?? [];
  if (packages.length <= 1) return project.framework;
  return packages.find((item) => item.root === ".")?.framework ?? project.framework;
}

export function createDiagnosticFingerprint(
  root: string,
  diagnostic: AnchoredDiagnostic,
  source: string | null,
): string {
  const rel = relative(root, diagnostic.file);
  if (diagnostic.fingerprintAnchor !== undefined)
    return sha256(`${diagnostic.ruleId}\0${rel}\0${diagnostic.fingerprintAnchor}`);
  const anchor = nearestAnchor(source ?? "", diagnostic.range?.start ?? 0);
  const message = diagnostic.why.replace(/\s+/g, " ");
  return sha256(`${diagnostic.ruleId}:${rel}:${anchor}:${message}`);
}

export function sourceTextFor(session: ScanSession, file: string): string | null {
  const path = resolve(session.root, file);
  const handle = session.handlesByPath.get(path);
  if (handle) return handle.text;
  const cached = session.sourceTexts.get(path);
  if (cached !== undefined) return cached;
  const text = readFileSyncIfExists(path);
  session.sourceTexts.set(path, text);
  return text;
}

export function normalizeDiagnostic(input: DoctorDiagnosticNormalizationInput): Diagnostic {
  const diagnostic = input.diagnostic;
  const code = diagnostic.name;
  if (!code) throw doctorInternalDiagnostics.DOC0014({ ruleId: input.ruleId });
  if (!diagnostic.fix) throw doctorInternalDiagnostics.DOC0021({ ruleId: input.ruleId, code });
  assertFixAddsRemedy(input.ruleId, code, diagnostic.why, diagnostic.fix);
  return {
    ...input,
    diagnostic,
    code,
    why: diagnostic.why,
    docs: diagnostic.docs,
    sources: diagnostic.sources,
    message: diagnostic.why,
    suggestion: diagnostic.fix,
  };
}

function assertFixAddsRemedy(ruleId: string, code: string, why: string, fix: string | undefined) {
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  if (fix !== undefined && normalize(fix) === normalize(why))
    throw doctorInternalDiagnostics.DOC0041({ ruleId, code });
}

type DoctorDiagnosticNormalizationInput = Partial<Diagnostic> & {
  diagnostic: NosticsDiagnostic;
  ruleId: string;
  severity: Diagnostic["severity"];
  category: string;
  file: string;
};

export function normalizeDiagnosticFromRuleCode(
  input: Partial<Diagnostic> & {
    ruleId: string;
    severity: Diagnostic["severity"];
    category: string;
    file: string;
    message?: string;
    why?: string;
    suggestion?: string;
  },
): Diagnostic {
  const code = input.code ?? codeForRuleId(allDiagnosticCodesByRuleId, input.ruleId) ?? "DOC9999";
  const why = input.why ?? input.message ?? input.diagnostic?.why ?? "Doctor diagnostic";
  const fix = input.suggestion ?? input.diagnostic?.fix ?? input.fix?.message;
  if (!fix) throw doctorInternalDiagnostics.DOC0021({ ruleId: input.ruleId, code });
  const diagnostic =
    input.diagnostic ??
    diagnosticForCode(allDiagnostics, code)?.({ why, fix, sources: input.sources });
  if (!diagnostic) {
    throw doctorInternalDiagnostics.DOC0013({ ruleId: input.ruleId, code });
  }
  assertFixAddsRemedy(input.ruleId, diagnostic.name, diagnostic.why, diagnostic.fix);
  return {
    ...input,
    diagnostic,
    code: diagnostic.name,
    why: diagnostic.why,
    docs: diagnostic.docs,
    sources: diagnostic.sources,
    message: diagnostic.why,
    suggestion: diagnostic.fix,
  };
}

function nearestAnchor(source: string, offset: number): string {
  const before = source.slice(0, offset);
  const matches = [
    ...before.matchAll(
      /\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|\b(?:const|let|var)\s+(?:([A-Za-z_$][\w$]*)|(\{[^}\n]*\}|\[[^\]\n]*\]))|<([A-Z][\w.-]*)\b/g,
    ),
  ];
  const last = matches.at(-1);
  return last ? (last.at(1) ?? last.at(2) ?? last.at(3) ?? last.at(4) ?? "file") : "file";
}

export function configuredDiagnosticSeverity(
  session: ScanSession,
  ruleId: string,
  file: string,
  fallback: DoctorSeverity,
): DoctorSeverity | undefined {
  const config = fileRuleConfig(session, ruleId, file);
  return config.enabled ? (config.severity ?? fallback) : undefined;
}

export function pushDiagnostic(
  session: ScanSession,
  diagnostic: Partial<Diagnostic> &
    ScopedReportLocations & {
      ruleId: string;
      severity: Diagnostic["severity"];
      category: string;
      message?: string;
      why?: string;
      suggestion: string;
      file: string;
    },
): void {
  const severity = configuredDiagnosticSeverity(
    session,
    diagnostic.ruleId,
    diagnostic.file,
    diagnostic.severity,
  );
  if (!severity) return;
  const normalized = normalizeDiagnosticFromRuleCode({ ...diagnostic, severity });
  session.diagnostics.push({
    ...normalized,
    fingerprint:
      normalized.fingerprint ??
      createDiagnosticFingerprint(
        session.root,
        normalized,
        sourceTextFor(session, normalized.file),
      ),
  });
}

export function reportRuntimeInventoryUnknown(session: ScanSession): void {
  for (const scope of unresolvedRuntimeInventory(session.project))
    reportUnresolvedRuntime(session, scope);
}

function reportUnresolvedRuntime(
  session: ScanSession,
  {
    root: packageRoot,
    unresolved,
    compatibility,
    manifestPath,
  }: ReturnType<typeof unresolvedRuntimeInventory>[number],
): void {
  const packageJson = resolve(session.root, packageRoot, "package.json");
  const details = [
    ...unresolved.map(
      (item) => `${item?.owner} -> ${item?.runtime}: ${item?.reason ?? "unresolved"}`,
    ),
    ...(compatibility?.state === "unknown"
      ? [`Nuxt compatibility: ${compatibility.reason ?? "unresolved"}`]
      : []),
  ];
  if (!details.length) return;
  const dangling = unresolved.flatMap((item) => (item?.danglingLink ? [item.danglingLink] : []));
  const runtimeFix = dangling.length
    ? `Reinstall dependencies with the project package manager to recreate the dangling ${dangling.map((link) => link.path).join(", ")} link${dangling.length > 1 ? "s" : ""}, then rerun Doctor.`
    : "Install project dependencies and run Doctor from the target project package. If the project uses Yarn PnP, run Doctor through Yarn so its loader is active.";
  const compatibilityFix =
    "Make the effective future.compatibilityVersion statically provable in nuxt.config, or run pnpm nuxt doctor so the Nuxt integration can record the resolved value.";
  const compatibilityUnknown = compatibility?.state === "unknown";
  pushDiagnostic(session, {
    ruleId: "doctor/inventory/unresolved-runtime",
    severity: "warn",
    category: "inventory",
    file:
      unresolved.length || !compatibilityUnknown
        ? packageJson
        : (compatibility.file ?? packageJson),
    why: `Doctor could not resolve the governing runtime graph${packageRoot === "." ? "" : ` of ${packageRoot}`}: ${details.join("; ")}`,
    suggestion: [
      unresolved.length ? runtimeFix : undefined,
      compatibilityUnknown ? compatibilityFix : undefined,
    ]
      .filter(Boolean)
      .join(" "),
    evidence: [
      ...unresolved.map((item) =>
        item?.danglingLink
          ? {
              kind: "manifest" as const,
              summary: `${item.owner} -> ${item.runtime} goes through a symlink to ${item.danglingLink.target}, which does not exist.`,
              file: item.danglingLink.path,
            }
          : {
              kind: "manifest" as const,
              summary: `${item?.owner} -> ${item?.runtime} is unresolved.`,
              file: item?.packageJsonPath,
            },
      ),
      ...(compatibility?.state === "unknown"
        ? [
            {
              kind: "manifest" as const,
              summary: "Nuxt compatibility behavior is unresolved.",
              file: compatibility.file ?? manifestPath,
            },
          ]
        : []),
    ],
    confidence: "manifest-backed",
    analysisPhase: "manifest",
  });
}
