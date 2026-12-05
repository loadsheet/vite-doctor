import { existsSync, readdirSync } from "node:fs";
import { relative, resolve } from "pathe";
import type { DoctorConfig } from "../config.js";
import type { Diagnostic } from "../primitives.js";
import {
  allDiagnosticCodeListsByRuleId,
  allDiagnosticCodesByRuleId,
} from "../diagnostic-code-map.js";
import {
  canMatchBroadConfigSuppression,
  InlineSuppressionIndex,
  matchesSuppressionFile,
  settleDiagnosticIdentity,
  unusedConfigSuppressionEntries,
  type InlineSuppression,
} from "./diagnostic-policy.js";
import {
  configuredDiagnosticSeverity,
  meetsMinimumSeverity,
  pushDiagnostic,
  ruleCoverage,
} from "./diagnostics.js";
import { lineColumnAt } from "./line-index.js";
import { hasFileRuleReplacement, ruleInScope, type ScanSession } from "./scan-session.js";
import { owningWorkspacePackage } from "./workspace-packages.js";
import { readFileSyncIfExists } from "./utils.js";

// Doctor's reports of `doctor-disable` directives and config `suppressions` entries that matched
// nothing in a full Doctor Run.

// A Rule ID is proven stale on a file only when the Rule ran there and reported nothing the
// directive covers. Rules that did not run (turned off, outside the selected Presets or Rules, an
// inactive Rule Pack, a file the Rule cannot read) leave the directive alone, so partial runs stay
// quiet. Changed-file runs drop reports outside the change through report eligibility afterwards.
export function reportUnusedInlineSuppressions(session: ScanSession): void {
  if (!session.fileRuleRuns.size) return;
  const index = new InlineSuppressionIndex((file) => session.handlesByPath.get(file)?.text);
  const used = new Map<InlineSuppression, Set<string>>();
  const byFile = new Map<string, Diagnostic[]>();
  for (const diagnostic of session.diagnostics) {
    if (!session.fileRuleRuns.has(diagnostic.file)) continue;
    const list = byFile.get(diagnostic.file) ?? [];
    list.push(diagnostic);
    byFile.set(diagnostic.file, list);
    for (const directive of index.matching(diagnostic)) {
      const rules = used.get(directive) ?? new Set<string>();
      rules.add(diagnostic.ruleId);
      used.set(directive, rules);
    }
  }
  const registered = new Map(session.registry.rules.map((rule) => [rule.meta.id, rule] as const));
  const namespaces = new Set([...registered.keys()].map(ruleNamespace));
  const codeOwners = diagnosticCodeOwners(session);
  const unproven = new Set(
    (session.project.evidenceGaps ?? []).flatMap((gap) =>
      gap.files.map((file) => resolve(session.root, file)),
    ),
  );
  const reported = session.diagnostics.length;
  for (const [file, ran] of session.fileRuleRuns) {
    if (unproven.has(file)) continue;
    const handle = session.handlesByPath.get(file);
    if (!handle) continue;
    const directives = index.directives(file);
    const sameLineCount = directives.filter((directive) => !directive.nextLine).length;
    for (const directive of directives) {
      if (directive.rules.some((rule) => rule.id === "*")) continue;
      const matched = used.get(directive);
      const unused: string[] = [];
      const unknown: Array<{ id: string; owner?: string }> = [];
      for (const { id } of directive.rules) {
        if (matched?.has(id)) continue;
        const rule = registered.get(id);
        if (rule) {
          // Rules that read the environment or a live runtime can stay quiet for reasons this run cannot see.
          const deterministic = (rule.meta.determinism ?? "deterministic") === "deterministic";
          if (ran.has(id) && deterministic) unused.push(id);
        } else if (DIAGNOSTIC_CODE.test(id)) unknown.push({ id, owner: codeOwners.get(id) });
        else if (namespaces.has(ruleNamespace(id)) && !(id in allDiagnosticCodesByRuleId))
          unknown.push({ id });
      }
      if (!unused.length && !unknown.length) continue;
      const unusedRuleId = "doctor/inline/unused-suppression";
      const unknownRuleId = "doctor/inline/unknown-suppression-rule";
      const removable = (ruleId: string) => {
        const severity = configuredDiagnosticSeverity(session, ruleId, file, "info");
        return severity !== undefined && meetsMinimumSeverity(session, severity);
      };
      const removed = [
        ...(unused.length && removable(unusedRuleId) ? unused : []),
        ...(unknown.length && removable(unknownRuleId) ? unknown.map(({ id }) => id) : []),
      ];
      const fix = removed.length
        ? inlineSuppressionFix(
            handle.text,
            directive,
            removed,
            sameLineCount > (directive.nextLine ? 0 : 1),
          )
        : undefined;
      const text = handle.text.slice(directive.start, directive.list.end);
      const range = {
        start: directive.start,
        end: directive.end,
        ...lineColumnAt(handle.text, directive.start),
      };
      if (unused.length)
        pushDiagnostic(session, {
          ruleId: unusedRuleId,
          severity: "info",
          category: "suppression",
          file,
          range,
          why: `The directive "${text}" suppressed no ${unused.join(", ")} Diagnostic in this Doctor Run, although ${unused.length === 1 ? "that Rule" : "those Rules"} ran on this file.${misplacedHint(byFile.get(file) ?? [], index, directive, unused)} Its reason was: ${directive.reason}`,
          suggestion: `Remove ${unused.join(", ")} from the directive. It no longer hides anything, and leaving it in place would silently hide a future Diagnostic on this line.`,
          fix,
          confidence: "proven",
          analysisPhase: "file",
        });
      if (unknown.length)
        pushDiagnostic(session, {
          ruleId: unknownRuleId,
          severity: "info",
          category: "suppression",
          file,
          range,
          why: `The directive "${text}" names ${unknown.map((item) => item.id).join(", ")}, which ${unknown.length === 1 ? "is not a Rule ID" : "are not Rule IDs"} in this Doctor Run, so it suppresses nothing.`,
          suggestion: [
            ...unknown.map((item) =>
              item.owner
                ? `${item.id} is a Diagnostic Code; directives name Rule IDs, so write ${item.owner} if the Diagnostic should stay suppressed.`
                : `${item.id} may have been renamed or removed; run \`vite-doctor rules\` for current Rule IDs.`,
            ),
            "Otherwise remove it from the directive.",
          ].join(" "),
          fix,
          confidence: "proven",
          analysisPhase: "file",
        });
    }
  }
  session.diagnostics = [
    ...session.diagnostics.slice(0, reported),
    ...settleDiagnosticIdentity(session.diagnostics.slice(reported)),
  ];
}

// A Diagnostic of the same Rule just below, which no directive covers, usually means the
// directive sits on the wrong line rather than that the finding went away.
function misplacedHint(
  diagnostics: Diagnostic[],
  index: InlineSuppressionIndex,
  directive: InlineSuppression,
  rules: string[],
): string {
  const line = directive.line + 1;
  const nearby = diagnostics.find(
    (diagnostic) =>
      rules.includes(diagnostic.ruleId) &&
      diagnostic.range &&
      diagnostic.range.line > line &&
      diagnostic.range.line <= line + 5 &&
      !index.matching(diagnostic).length,
  );
  return nearby?.range
    ? ` Doctor still reports ${nearby.code} on line ${nearby.range.line}, which this directive does not cover, so it may be on the wrong line.`
    : "";
}

const DIAGNOSTIC_CODE = /^[A-Z][A-Z0-9]*\d{4}$/;

function ruleNamespace(ruleId: string): string {
  return ruleId.split("/")[0];
}

function diagnosticCodeOwners(session: ScanSession): Map<string, string> {
  const owners = new Map<string, string>();
  const add = (lists: Readonly<Record<string, readonly string[] | undefined>> | undefined) => {
    for (const [ruleId, codes] of Object.entries(lists ?? {}))
      for (const code of codes ?? []) if (!owners.has(code)) owners.set(code, ruleId);
  };
  for (const pack of session.registry.packs) add(pack.diagnostics?.codesByRuleIdAll);
  for (const rule of session.registry.rules) add({ [rule.meta.id]: rule.meta.diagnosticCodes });
  add(allDiagnosticCodeListsByRuleId);
  return owners;
}

// Rules read comment text too: a SAFETY note in a directive's reason is what keeps an assertion
// Rule quiet, so deleting it would bring that finding back.
const SAFETY_NOTE = /(?:^|[^\p{L}\p{N}_])SAFETY\s*(?::|$)/u;

function inlineSuppressionFix(
  source: string,
  directive: InlineSuppression,
  removed: string[],
  hasOtherSameLineDirective: boolean,
): Diagnostic["fix"] {
  const kept = directive.rules.filter((rule) => !removed.includes(rule.id)).map((rule) => rule.id);
  if (kept.length)
    return {
      kind: "safe",
      message: `Keep only ${kept.join(", ")} in the directive.`,
      edits: [{ range: directive.list, text: kept.join(",") }],
    };
  if (directive.reasonRange && SAFETY_NOTE.test(directive.reason))
    return {
      kind:
        directive.shadowing || directive.reason.includes("doctor-disable") ? "suggestion" : "safe",
      message: "Delete the directive and keep its reason, which other Rules read as a SAFETY note.",
      edits: [{ range: { start: directive.start, end: directive.reasonRange.start }, text: "" }],
    };
  const { range, text } = directive.removal ?? {
    range: { start: directive.start, end: directive.end },
    text: "",
  };
  const shifts =
    hasOtherSameLineDirective &&
    !text.includes("\n") &&
    source.slice(range.start, range.end).includes("\n");
  return {
    kind: shifts || directive.shadowing ? "suggestion" : "safe",
    message: "Delete the directive.",
    edits: [{ range, text }],
  };
}

// Scoped runs skip Rules or files, so a suppression can match nothing without being stale.
export function reportUnusedConfigSuppressions(session: ScanSession): void {
  const { options, root } = session;
  if (session.scopedReport || options.rules || options.analyses) return;
  const { ran, partial, analyzed, unproven, workspacePackages } = ruleCoverage(session);
  const effectiveExtends = options.extends ?? session.config.extends;
  // An entry without a Rule may belong to a Rule turned off in config, which cannot prove it stale.
  const selectsActivated = (entry: string) => entry === "auto" || entry === "strict";
  const unscoped =
    session.coversConfiguredPresets &&
    (effectiveExtends === undefined ||
      (typeof effectiveExtends === "string"
        ? selectsActivated(effectiveExtends)
        : effectiveExtends.some(selectsActivated))) &&
    ![...session.ruleConfigs].some(
      ([ruleId, config]) => !config.enabled && canMatchBroadConfigSuppression(ruleId),
    ) &&
    !session.ruleOverrides.some(
      (override) =>
        override.selects.size > 0 ||
        [...override.rules.keys()].some(canMatchBroadConfigSuppression),
    );
  const workspaceRoots = new Set(workspacePackages.map((item) => item.root));
  const coversWorkspace = (scope: ReadonlySet<string> | undefined): boolean =>
    !scope || [...workspaceRoots].every((root) => scope.has(root));
  const replacedRules = session.enabledRules.filter((rule) =>
    session.ruleReplacements.has(rule.meta.id),
  );
  const unused = unusedConfigSuppressionEntries(root, session.config, session.diagnostics).filter(
    ({ suppression }) => {
      if (suppression.ruleId ? !ran.has(suppression.ruleId) : !unscoped) return false;
      if (suppression.ruleId && partial.has(suppression.ruleId)) return false;
      const scope = suppression.ruleId ? session.ruleScopes.get(suppression.ruleId) : undefined;
      // A broad suppression is inconclusive when its Rule only ran in part of the workspace.
      if (!suppression.file && !coversWorkspace(scope)) return false;
      const pattern = suppression.file;
      const missingCoverage = replacedRules.some(({ meta }) => {
        if (
          suppression.ruleId
            ? suppression.ruleId !== meta.id
            : !canMatchBroadConfigSuppression(meta.id)
        )
          return false;
        const reportsAcrossFiles =
          (meta.execution ?? "file") !== "file" || meta.reportScope === "project";
        if (reportsAcrossFiles && (!pattern || matchesSuppressionFile("", pattern))) return true;
        const replacementApplies = (file: string) =>
          ruleInScope(session, meta.id, file) && hasFileRuleReplacement(session, meta.id, file);
        for (const file of analyzed) {
          if (
            (!pattern || matchesSuppressionFile(file, pattern)) &&
            replacementApplies(resolve(root, file))
          )
            return true;
        }
        return (
          meta.includeTestFiles &&
          session.testFiles.some(
            ({ path }) =>
              (!pattern || matchesSuppressionFile(relative(root, path), pattern)) &&
              replacementApplies(path),
          )
        );
      });
      if (missingCoverage) return false;
      if (!pattern) return unproven.size === 0;
      // The source inventory may omit files matched by a glob (for example excluded,
      // ignored, or otherwise unavailable files). Without a complete target set we
      // cannot prove that a wildcard suppression is stale.
      if (isGlobPattern(pattern)) return false;
      let targets = [...analyzed].filter((file) => matchesSuppressionFile(file, pattern));
      // Only a literal path that no longer exists is provably stale; any other unanalyzed
      // target may be excluded, ignored, or outside the source inventory.
      if (!targets.length) {
        // A basename is matched by `nativeMatch` as a substring (for example,
        // `main.ts` matches `src/main.ts`). An omitted file can therefore still
        // satisfy this suppression even when no analyzed target is available.
        if (isGlobPattern(pattern) || !pattern.includes("/") || existsSync(resolve(root, pattern)))
          return false;
        targets = [relative(root, resolve(root, pattern))];
      }
      if (targets.some((file) => unproven.has(file))) return false;
      return (
        !scope ||
        targets.every((file) => scope.has(owningWorkspacePackage(workspacePackages, file)))
      );
    },
  );
  if (!unused.length) return;
  const configFiles = doctorConfigFiles(session.root);
  const reported = session.diagnostics.length;
  for (const { suppression, index } of unused) {
    const entry = Object.entries(suppression)
      .filter(([key, value]) => key !== "reason" && typeof value === "string")
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
      .join(", ");
    const location = locateSuppression(configFiles, suppression, index);
    pushDiagnostic(session, {
      ruleId: "doctor/config/unused-suppression",
      severity: "info",
      category: "config",
      file: location?.file ?? resolve(session.root, "package.json"),
      range: location?.range,
      why: `The Doctor config suppression { ${entry} } matched no Diagnostic in this Doctor Run. Its reason was: ${suppression.reason}`,
      suggestion:
        "Delete this entry from the Doctor config suppressions. It no longer hides anything, and leaving it in place would silently hide a future Diagnostic that matches it.",
      confidence: "proven",
      analysisPhase: "manifest",
    });
  }
  session.diagnostics = [
    ...session.diagnostics.slice(0, reported),
    ...settleDiagnosticIdentity(session.diagnostics.slice(reported)),
  ];
}

function isGlobPattern(pattern: string): boolean {
  // `nativeMatch` accepts multiple glob forms; any of them may match files
  // omitted from the source inventory, so their unused status is inconclusive.
  return /[*?[\]{}]/.test(pattern);
}

function doctorConfigFiles(root: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  const order = ["doctor", "nuxt", "vite"];
  return entries
    .flatMap((name) => {
      const match =
        /^(doctor)\.config\.(?:json5?|jsonc|ya?ml|toml|[cm]?[jt]s)$/.exec(name) ??
        /^\.(doctor)rc(?:\.json)?$/.exec(name) ??
        /^(nuxt|vite)\.config\.[cm]?[jt]s$/.exec(name);
      return match ? [{ name, rank: order.indexOf(match[1]) }] : [];
    })
    .sort((a, b) => a.rank - b.rank)
    .map((entry) => resolve(root, entry.name));
}

function locateSuppression(
  files: string[],
  suppression: NonNullable<DoctorConfig["suppressions"]>[number],
  index: number,
): { file: string; range?: Diagnostic["range"] } | undefined {
  const candidates: Array<{ file: string; source: string; opening: number; end: number }> = [];
  let suppressionSources = 0;
  for (const file of files) {
    const source = readFileSyncIfExists(file);
    const section = source?.indexOf("suppressions") ?? -1;
    if (!source || section < 0) continue;
    suppressionSources++;
    const bounds = suppressionEntryBounds(source, section, index);
    const marker = suppression.reason || suppression.fingerprint || suppression.file;
    if (bounds && (!marker || source.slice(bounds.opening, bounds.end).includes(marker)))
      candidates.push({ file, source, ...bounds });
  }
  // Config merging does not retain source provenance. A precise range is safe only when
  // exactly one supported config supplies suppressions; otherwise avoid guessing.
  if (suppressionSources !== 1 || candidates.length !== 1) return undefined;
  const { file, source, opening } = candidates[0];
  return {
    file,
    range: { start: opening, end: opening + 1, ...lineColumnAt(source, opening) },
  };
}

function suppressionEntryBounds(
  source: string,
  section: number,
  index: number,
): { opening: number; end: number } | undefined {
  const array = source.indexOf("[", section);
  if (array < 0) return undefined;
  let depth = 0;
  let quote = "";
  let escaped = false;
  let found = 0;
  let opening: number | undefined;
  for (let position = array + 1; position < source.length; position++) {
    const char = source[position];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") {
      if (depth === 0) {
        if (found++ === index) opening = position;
      }
      depth++;
    } else if (char === "}" && depth > 0) {
      depth--;
      if (depth === 0 && opening !== undefined) return { opening, end: position + 1 };
    } else if (char === "]" && depth === 0) break;
  }
  return undefined;
}
