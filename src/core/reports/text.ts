import { isAbsolute, relative } from "pathe";
import { formatDiagnostic } from "nostics";
import type {
  Confidence,
  Diagnostic,
  DiagnosticOrigin,
  DoctorRunResult,
  FixSafety,
  ReportComparison,
} from "../primitives.js";
import { REDACTED } from "../internal/evidence-sources.js";
import { SEVERITIES } from "../internal/report-order.js";
import { shellArgument } from "../internal/utils.js";
import { type BudgetGroup, type BudgetHidden, hasHidden, hiddenCounts } from "readerly";
import { colorEnabled, createStyle } from "readerly/color";
import { REDACTED_NOTE, type RunCommand, runArguments } from "./commands.js";
import {
  cliHint,
  codeIndex,
  diagnosticLabel,
  diagnosticLocation,
  type DoctorReportContext,
  evidenceKey,
  type GroupHint,
  pluginHint,
  type ProgressiveLayout,
  type ReportGroup,
  reportStatus,
} from "./shared.js";

export function textLayout(
  result: DoctorRunResult,
  context: DoctorReportContext,
  groups: ReportGroup[],
  maxChars: number,
  ending: string,
): ProgressiveLayout {
  const head = textHead(result, groups);
  const comparison = result.comparison && comparisonLines(result.comparison);
  if (comparison) head.push(...comparison.summary);
  const tail = textTail(result);
  const total = result.diagnostics.length;
  const codes = new Set(groups.map((group) => group.code)).size;
  const footer = textFooter(textCommands(result, context), maxChars, total, codes);
  const worstFooter = Math.max(
    lineCost(footer({ groups: groups.length, rows: total, detail: total }, codes)),
    lineCost(footer({ groups: 0, rows: 0, detail: total }, 0)),
  );
  const tagged = result.diagnostics.some((diagnostic) => diagnostic.origin?.live?.length);
  const plugin = context.surface === "plugin";
  const parts = groups.map((_, index) => textGroupPart(result.root, groups, index, tagged, plugin));
  const budgetGroups = parts.map((part) => part.budget);
  const hiddenRows = comparison?.rows.length
    ? [
        `  ${plural(comparison.rows.length, "comparison row")} hidden. Repeat the run with --full or --format json.`,
      ]
    : [];
  const baseSize = lineCost(head) + lineCost(tail) + ending.length - 1;
  const comparisonSize = lineCost(comparison?.rows ?? []);
  const hiddenSize = lineCost(hiddenRows);
  return {
    fixed: baseSize + worstFooter + Math.min(hiddenSize, comparisonSize),
    completeSize: parts.reduce(
      (sum, part) => sum + part.completeSize,
      baseSize + Math.min(hiddenSize, comparisonSize),
    ),
    groups: budgetGroups,
    render(shown, hints) {
      const body = parts.flatMap((part, index) => {
        const state = shown[index];
        if (!state.header) return [];
        if (state.detail) return [...part.heading, ...part.title, ...part.details];
        return [
          ...part.heading,
          ...part.title,
          ...part.rows.slice(0, state.rows),
          ...part.trailer(part.rows.length - state.rows, hints[index]),
        ];
      });
      const hidden = hiddenCounts(budgetGroups, shown);
      const hiddenCodes = [...new Set(groups.map((group) => group.code))].filter((code) =>
        groups.every((group, index) => group.code !== code || !shown[index].header),
      ).length;
      const endingLines = footer(hidden, hiddenCodes);
      const rows =
        baseSize + lineCost(body) + lineCost(endingLines) + comparisonSize <= maxChars
          ? (comparison?.rows ?? [])
          : hiddenRows;
      return [...head, ...rows, ...body, ...tail, ...endingLines].join("\n") + ending;
    },
  };
}

function lineCost(lines: string[]): number {
  return lines.reduce((total, line) => total + line.length + 1, 0);
}

function plural(count: number, noun: string): string {
  return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
}

/** The commands a text report's footer names, or undefined for a plugin report. */
function textCommands(
  result: DoctorRunResult,
  context: DoctorReportContext,
): { more: string; full: string } | undefined {
  if (context.surface === "plugin") return undefined;
  const projectPath = context.cwd ? relative(context.cwd, result.root) || "." : undefined;
  const commandRoot =
    projectPath === undefined ||
    projectPath === "." ||
    projectPath === ".." ||
    projectPath.startsWith("../") ||
    isAbsolute(projectPath)
      ? projectPath
      : `./${projectPath}`;
  const command = (options: Omit<RunCommand, "root" | "format">) =>
    runArguments(result, context, { ...options, root: commandRoot, format: context.formatFlag })
      .map(shellArgument)
      .join(" ");
  return { more: command({ rules: null }), full: command({ full: true }) };
}

/** The footer that says what the Report Budget hid and how to see it. */
function textFooter(
  commands: { more: string; full: string } | undefined,
  maxChars: number,
  total: number,
  codes: number,
): (hidden: BudgetHidden, hiddenCodes: number) => string[] {
  return (hidden, hiddenCodes) => {
    if (!hasHidden(hidden)) return [];
    const limit = `(limit ${plural(maxChars, "character")}).`;
    const first =
      hidden.rows || hidden.groups
        ? `Hidden: ${hidden.rows.toLocaleString("en-US")} of ${plural(total, "Diagnostic")}${hiddenCodes ? `, ${hiddenCodes} of ${plural(codes, "Diagnostic Code")}` : ""} ${limit}`
        : `Detail hidden for ${plural(hidden.detail, "Diagnostic")} ${limit}`;
    return [
      "",
      first,
      ...(commands
        ? [
            `One group: ${commands.more} plus its "more:" flags`,
            `Everything: ${commands.full}`,
            ...(commands.full.includes(REDACTED) ? [REDACTED_NOTE] : []),
          ]
        : [
            "More: apply the group's options, or set maxChars: Infinity in the Doctor plugin options",
          ]),
    ];
  };
}

function textHintLine(plugin: boolean, hint: GroupHint): string {
  if (plugin) {
    const options = pluginHint(hint);
    const fields = [];
    if ("rules" in options) fields.push(`rules: ${JSON.stringify(options.rules)}`);
    if (options.maxChars) fields.push("maxChars: Infinity");
    return `  more: ${fields.join(", ")}`;
  }
  return hint === "full"
    ? "  more: use Everything below"
    : `  more: ${cliHint(hint).map(shellArgument).join(" ")}`;
}

/** A group's lines in each form the Report Budget can show it. */
interface TextPart {
  heading: string[];
  title: string[];
  rows: string[];
  details: string[];
  trailer(hiddenRows: number, hint: GroupHint | undefined): string[];
  completeSize: number;
  budget: BudgetGroup;
}

function textGroupPart(
  root: string,
  groups: ReportGroup[],
  index: number,
  tagged: boolean,
  plugin: boolean,
): TextPart {
  const group = groups[index];
  const tierStart = index === 0 || groups[index - 1].severity !== group.severity;
  const tierCount = groups
    .filter((item) => item.severity === group.severity)
    .reduce((sum, item) => sum + item.diagnostics.length, 0);
  const heading = tierStart ? ["", bold(`${labelSeverity(group.severity)} (${tierCount})`)] : [];
  const count = group.diagnostics.length;
  const title = [
    "",
    `${group.code}  ${group.title} · ${plural(count, "Diagnostic")}${group.confidence ? ` · ${group.confidence}` : ""}`,
  ];
  const labels = group.diagnostics.map((diagnostic) => diagnosticLabel(root, diagnostic));
  const width = Math.min(48, Math.max(...labels.map((label) => label.length)));
  const rows = group.diagnostics.map((diagnostic, row) => {
    const safety = diagnostic.fix ? ` · ${fixSafetyLabel(diagnostic.fix.kind)}` : "";
    const deployment = diagnostic.origin?.code === "passes" ? " · check deployment" : "";
    const tag = tagged ? `${originTag(diagnostic).padEnd(9)}  ` : "";
    const text = (diagnostic.brief ?? diagnostic.why).replaceAll(
      "\n",
      `\n${" ".repeat(tag.length + width + 4)}`,
    );
    return `  ${tag}${labels[row].padEnd(width)}  ${text}${deployment}${safety}`;
  });
  const trailer = (hiddenRows: number, hint: GroupHint | undefined) => [
    ...(hiddenRows ? [`  (${plural(hiddenRows, "more row")})`] : []),
    ...(group.fix ? [`  fix: ${group.fix.replaceAll("\n", "\n       ")}`] : []),
    ...group.evidence.map(
      (entry) =>
        `  evidence: ${entry.item.kind}: ${entry.item.summary}${entry.count < count ? ` (${entry.count} of ${count})` : ""}`,
    ),
    `  rule: ${group.ruleId}${group.docs ? ` · see: ${group.docs}` : ""}`,
    ...(hint ? [textHintLine(plugin, hint)] : []),
  ];
  // Evidence every Diagnostic of the group carries is printed once, above their blocks.
  const shared = count > 1 ? group.evidence.filter((entry) => entry.count === count) : [];
  const sharedKeys = new Set(shared.map((entry) => evidenceKey(entry.item)));
  const details = [
    ...shared.map((entry) => `  evidence: ${entry.item.kind}: ${entry.item.summary}`),
    ...group.diagnostics.map((diagnostic, row) =>
      textDiagnosticBlock(labels[row], diagnostic, sharedKeys),
    ),
  ];
  const headingSize = lineCost(heading) + lineCost(title);
  const trailerSize = lineCost(trailer(count, { rules: group.ruleId, full: true }));
  const detailSize = lineCost(details);
  const rowCosts = rows.map((row) => row.length + 1);
  return {
    heading,
    title,
    rows,
    details,
    trailer,
    completeSize: headingSize + detailSize,
    budget: {
      tier: SEVERITIES.indexOf(group.severity),
      header: headingSize + trailerSize,
      rows: rowCosts,
      detail: detailSize - rowCosts.reduce((sum, row) => sum + row, 0) - trailerSize,
    },
  };
}

/** One Diagnostic as the text report renders it, indented for a severity section. */
export function formatTextDiagnostic(root: string, diagnostic: Diagnostic): string {
  return textDiagnosticBlock(diagnosticLocation(root, diagnostic), diagnostic);
}

/** `shared` names evidence the group already printed once for every one of its Diagnostics. */
function textDiagnosticBlock(
  source: string,
  diagnostic: Diagnostic,
  shared: ReadonlySet<string> = new Set(),
): string {
  return [
    indent(formatDiagnostic(diagnostic.diagnostic), "  "),
    `    rule: ${diagnostic.ruleId}`,
    `    source: ${source}`,
    ...(diagnostic.confidence ? [`    confidence: ${diagnostic.confidence}`] : []),
    ...(diagnostic.origin ? [`    origin: ${originSummary(diagnostic.origin)}`] : []),
    ...(diagnostic.evidence ?? [])
      .filter((item) => !shared.has(evidenceKey(item)))
      .map((item) => `    evidence: ${item.kind}: ${item.summary}`),
  ].join("\n");
}

type OriginTag = "code" | "code+live" | "live";

/** Whether the source, a live target such as a deployed server, or both showed the Diagnostic. */
function originTag(diagnostic: Diagnostic): OriginTag {
  if (!diagnostic.origin?.live?.length) return "code";
  return diagnostic.origin.code === "found" ? "code+live" : "live";
}

const SOURCE_STATES: Record<DiagnosticOrigin["code"], string> = {
  found: "the source has it too",
  passes: "the source passes the static check; check the deployment and runtime configuration",
  "not-checked": "the source was not verified",
  "no-definition": "no unique source definition matched",
};

function originSummary(origin: DiagnosticOrigin): string {
  const live = origin.live?.map((target) => target.target).join(", ");
  return live ? `live at ${live}; ${SOURCE_STATES[origin.code]}` : SOURCE_STATES[origin.code];
}

function comparisonLines({ against, rows, warnings }: ReportComparison) {
  const count = (row: {
    value: number | null;
    previous: number | null;
    threshold: number | null;
  }) =>
    `${row.value ?? "not counted"} (was ${row.previous ?? "not counted"}${row.threshold === null ? "" : `, limit ${row.threshold}`})`;
  return {
    summary: ["", `Compared with ${against}`, `  warnings: ${count(warnings)}`],
    rows: rows
      .filter((row) => row.value || row.previous)
      .map((row) => `  ${row.name} in ${row.package}: ${count(row)}`),
  };
}

function textHead(result: DoctorRunResult, groups: ReportGroup[]): string[] {
  const lines: string[] = [];
  const status = reportStatus(result);
  lines.push(`Detected: ${frameworkLabel(result)}`);
  lines.push(`Project: ${result.root}`);
  if (status === "incomplete") lines.push("Status: incomplete, required evidence is missing");
  for (const gap of result.project.evidenceGaps ?? []) {
    lines.push(
      `Evidence missing: ${gap.message}${gap.files.length ? ` ${gap.files.join(", ")}` : ""}`,
    );
  }
  for (const used of result.project.evidenceUsed ?? [])
    lines.push(`Evidence used: ${used.message}`);
  for (const edge of result.project.runtimeGraph?.edges ?? []) {
    const runtime = result.project.runtimeGraph?.packages[edge.to];
    const identity =
      runtime?.state === "resolved"
        ? `${runtime.name}@${runtime.version}`
        : `unknown${runtime?.reason ? ` (${runtime.reason})` : ""}`;
    lines.push(`Runtime: ${edge.from} -> ${edge.to} ${identity}`);
  }
  if (result.project.nuxtCompatibility) {
    lines.push(
      `Nuxt compatibility: ${result.project.nuxtCompatibility.state === "resolved" ? result.project.nuxtCompatibility.version : "unknown"} (${result.project.nuxtCompatibility.provenance})`,
    );
  }
  if (result.project.nuxt?.manifest) {
    const evidence = result.project.nuxt.manifest.evidence;
    lines.push(
      `Evidence used: manifest ${result.project.nuxt.manifest.hasManifest ? "present" : "missing"}, route graph ${evidence?.routeGraph ? "present" : "missing"}, build manifest ${evidence?.buildManifest ? "present" : "missing"}, ${evidence?.prerenderRoutes ?? 0} prerender routes, ${evidence?.serverRoutes ?? 0} server routes`,
    );
  }
  const unselected = result.rulePacks?.filter((pack) => !pack.selected && pack.activatedBy.length);
  if (unselected?.length) {
    lines.push(
      `Rule Packs not selected by extends: ${unselected.map((pack) => pack.name).join(", ")} (add "auto" to extends to select their recommended presets)`,
    );
  }
  const confidence = confidenceMix(result);
  lines.push(
    `Confidence mix: ${confidence.proven} proven, ${confidence.probable} probable, ${confidence.sourceOnly} source-only${confidence.undeclared ? `, ${confidence.undeclared} undeclared` : ""}`,
  );
  if (result.fixes && (result.fixes.edits || result.fixes.skipped)) {
    lines.push(
      `Fixes applied: ${result.fixes.edits} edits in ${result.fixes.files} files${result.fixes.skipped ? `, ${result.fixes.skipped} skipped` : ""}`,
    );
  }
  lines.push("");
  lines.push("Summary");
  lines.push(
    `  ${result.summary.blocker} blockers, ${result.summary.error} errors, ${result.summary.warn} warnings, ${result.summary.info} info`,
  );
  lines.push(`  ${result.summary.fixable} safe fixes available`);
  const codes = Object.entries(codeIndex(groups));
  if (codes.length)
    lines.push(`  Codes: ${codes.map(([code, count]) => `${code} ×${count}`).join(", ")}`);
  return lines;
}

function textTail(result: DoctorRunResult): string[] {
  const lines: string[] = [];
  if (result.timings) {
    lines.push("");
    lines.push("Timings");
    for (const [name, ms] of Object.entries(result.timings)) lines.push(`  ${name}: ${ms}ms`);
  }
  if (result.ruleTimings?.length) {
    lines.push("");
    lines.push("Slowest rules");
    for (const timing of result.ruleTimings.slice(0, 10))
      lines.push(`  ${timing.rule}: ${timing.ms}ms`);
  }
  if (result.graph?.files) {
    lines.push("");
    lines.push("Graph");
    lines.push(
      `  ${result.graph.files} files, ${result.graph.importEdges} imports, ${result.graph.exportEdges} exports, ${result.graph.virtualRoots} roots, ${result.graph.cycles} cycles`,
    );
  }
  return lines;
}

function fixSafetyLabel(kind: FixSafety): string {
  return kind === "safe" || kind === "unsafe" ? `${kind} fix` : kind.replace("-", " ");
}

function confidenceMix(result: DoctorRunResult) {
  const mix = { proven: 0, probable: 0, sourceOnly: 0, undeclared: 0 };
  for (const diagnostic of result.diagnostics) {
    const confidence = diagnostic.confidence;
    if (!confidence) mix.undeclared++;
    else if (isEvidenceBacked(confidence)) mix.proven++;
    else if (confidence === "heuristic-high") mix.probable++;
    else mix.sourceOnly++;
  }
  return mix;
}

function isEvidenceBacked(confidence: Confidence) {
  return (
    confidence === "proven" ||
    confidence === "type-backed" ||
    confidence === "manifest-backed" ||
    confidence === "runtime-backed"
  );
}

function frameworkLabel(result: DoctorRunResult): string {
  const packages = result.workspacePackages ?? [];
  // Run runtime versions can belong to a nested Nuxt owner.
  const showVersions = packages.length <= 1;
  const label =
    result.framework === "nuxt"
      ? showVersions
        ? `Nuxt ${result.project.nuxtVersion ?? "4"} + Vue ${result.project.vueVersion}`
        : "Nuxt + Vue"
      : result.framework === "vite"
        ? "Vite"
        : result.framework === "nitro"
          ? "Nitro"
          : showVersions
            ? `Vue ${result.project.vueVersion}`
            : "Vue";
  if (packages.length <= 1) return label;
  const counts = new Map<string, number>();
  for (const item of packages) counts.set(item.framework, (counts.get(item.framework) ?? 0) + 1);
  return `${label} at the root; workspace packages: ${[...counts].map(([framework, count]) => `${count} ${framework}`).join(", ")}`;
}

function labelSeverity(severity: string): string {
  return severity === "blocker"
    ? "Blockers"
    : severity === "error"
      ? "Errors"
      : severity === "warn"
        ? "Warnings"
        : "Info";
}

function indent(value: string, prefix: string): string {
  return value
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

// Decided per call: a Doctor process swaps in each client's environment before it runs.
function bold(text: string): string {
  return createStyle(colorEnabled({ env: process.env, isTTY: process.stdout.isTTY === true }))(
    "bold",
    text,
  );
}
