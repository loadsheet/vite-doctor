import { relative } from "pathe";
import type { Diagnostic, DoctorRunResult } from "../primitives.js";
import { REDACTED } from "../internal/evidence-sources.js";
import { SEVERITIES } from "../internal/report-order.js";
import { shellArgument } from "../internal/utils.js";
import { type BudgetGroup, type BudgetHidden, hasHidden, hiddenCounts } from "readerly";
import { agentFramework, REDACTED_NOTE, runArguments } from "./commands.js";
import {
  cliHint,
  codeIndex,
  type CountedRule,
  type DoctorReportContext,
  FULL_PLUGIN_OPTIONS,
  type GroupHint,
  isLocated,
  pluginHint,
  type ProgressiveLayout,
  type ReportGroup,
  reportStatus,
  serializeEvidence,
  serializeEvidenceItem,
} from "./shared.js";

export function agentLayout(
  result: DoctorRunResult,
  context: DoctorReportContext,
  groups: ReportGroup[],
  maxChars: number,
  counted: CountedRule[],
): ProgressiveLayout {
  const plugin = context.surface === "plugin";
  const codes = codeIndex(groups);
  for (const rule of counted) codes[rule.code] = (codes[rule.code] ?? 0) + rule.count;
  const serialize = agentSerializer(result, context, codes);
  const comparison = result.comparison;
  const summary = comparison?.rows.length
    ? {
        ...comparison,
        rows: [],
        rowsHidden: comparison.rows.length,
        more: "Repeat the run with --full or --format json.",
      }
    : comparison;
  const comparisonCost =
    JSON.stringify(comparison ?? null).length - JSON.stringify(summary ?? null).length;
  const compact = comparisonCost > 0 ? summary : comparison;
  const total = result.diagnostics.length;
  const budgetField = (hidden: BudgetHidden) => ({ maxChars, hidden });
  const parts = groups.map((group) => agentGroupPart(result, group, plugin, maxChars));
  const budgetGroups = parts.map((part) => part.budget);
  const countedItems = counted.map((rule) => ({
    code: rule.code,
    rule: rule.ruleId,
    title: rule.title,
    severity: rule.severity,
    count: rule.count,
    files: rule.files,
    more: plugin ? pluginHint(rule.hint) : cliHint(rule.hint),
    rowsHidden: rule.count,
    diagnostics: [],
  }));
  const countedRows = counted.reduce((sum, rule) => sum + rule.count, 0);
  const countedHidden = { groups: counted.length, rows: countedRows, detail: countedRows };
  const fullBudget = budgetField({
    groups: groups.length + counted.length,
    rows: total,
    detail: total,
  });
  return {
    fixed: serialize(fullBudget, [], compact).length,
    completeSize: parts.reduce(
      (sum, part) => sum + part.completeSize,
      serialize(counted.length ? budgetField(countedHidden) : undefined, [], compact).length +
        Math.max(0, parts.length - 1),
    ),
    groups: budgetGroups,
    render(shown, hints) {
      const items: object[] = parts.flatMap((part, index) => {
        const state = shown[index];
        if (!state.header) return [];
        return [
          {
            ...part.head(hints[index], part.rows.length - state.rows),
            diagnostics: state.detail ? part.details : part.rows.slice(0, state.rows),
          },
        ];
      });
      const hidden = hiddenCounts(budgetGroups, shown);
      hidden.groups += counted.length;
      hidden.rows += countedRows;
      hidden.detail += countedRows;
      let budget = hasHidden(hidden) ? budgetField(hidden) : undefined;
      let report = serialize(budget, items, compact);
      if (report.length >= maxChars) return report;
      for (const item of countedItems) {
        const nextBudget = budgetField({ ...hidden, groups: hidden.groups - 1 });
        const next = serialize(nextBudget, [...items, item], compact);
        if (next.length > maxChars) continue;
        items.push(item);
        hidden.groups--;
        budget = nextBudget;
        report = next;
      }
      return compact !== comparison && report.length + comparisonCost <= maxChars
        ? serialize(budget, items, comparison)
        : report;
    },
  };
}

function jsonItemSize(value: unknown): number {
  return JSON.stringify(value).length + 1;
}

/** The commands an agent report gives, which a plugin report leaves out. */
function agentCommands(result: DoctorRunResult, context: DoctorReportContext) {
  if (context.surface === "plugin")
    return { commandArgs: undefined, commands: undefined, placeholders: undefined };
  const commandArgs = {
    explain: [
      "vite-doctor",
      "explain",
      "<code>",
      "--framework",
      agentFramework(result, context),
      ...(context.configFile ? ["--config", context.configFile] : []),
      ...(context.runOptions?.hostExtensions ? ["--host-extensions"] : []),
      "--format",
      "agent",
    ],
    verify: runArguments(result, context, { rules: "<rule>", format: "agent" }),
    rerun: runArguments(result, context, { format: "agent" }),
    more: runArguments(result, context, { rules: null, format: "agent" }),
    full: runArguments(result, context, { full: true, format: "agent" }),
  };
  const commands = Object.fromEntries(
    Object.entries(commandArgs).map(([name, args]) => [name, args.map(shellArgument).join(" ")]),
  );
  const placeholders = commandArgs.rerun.some((arg) => arg.includes(REDACTED))
    ? { [REDACTED]: REDACTED_NOTE }
    : undefined;
  return { commandArgs, commands, placeholders };
}

/** Renders the agent report around the group items it is given, with the budget it states. */
function agentSerializer(
  result: DoctorRunResult,
  context: DoctorReportContext,
  codes: Record<string, number>,
): (
  budget: object | undefined,
  items: object[],
  comparison: DoctorRunResult["comparison"],
) => string {
  const status = reportStatus(result);
  const plugin = context.surface === "plugin";
  const { commandArgs, commands, placeholders } = agentCommands(result, context);
  const recovery = plugin
    ? "Rerun the host with the group's more options or pluginOptions.full (use numeric Infinity for maxChars)."
    : "To see what the Report Budget hid, append a group's more items to commandArgs.more, or use commandArgs.full when no more items are given.";
  const live = result.diagnostics.filter((diagnostic) => diagnostic.origin?.live?.length);
  const verifyLive = live.length ? " Verify live findings against the same target." : "";
  const deployment = live.some((diagnostic) => diagnostic.origin?.code === "passes")
    ? ' When origin.code is "passes", check the deployed version and runtime configuration before editing source or redeploying.'
    : "";
  const liveGuidance = verifyLive + deployment;
  return (budget, items, comparison) =>
    `${JSON.stringify({
      schema: "vite-doctor.agent/v3",
      status,
      project: {
        cwd: result.root,
        framework: result.framework,
        workspacePackages: result.workspacePackages,
      },
      rulePacks: result.rulePacks,
      scope: result.scope,
      summary: result.summary,
      codes,
      budget,
      groups: items,
      fixes: result.fixes,
      comparison,
      evidenceGaps: result.project.evidenceGaps,
      evidenceUsed: result.project.evidenceUsed,
      commands,
      commandArgs,
      placeholders,
      pluginOptions: plugin && budget ? { full: FULL_PLUGIN_OPTIONS } : undefined,
      next:
        status === "clean"
          ? { action: "none" }
          : status === "incomplete"
            ? {
                action: "restore-evidence",
                instruction: `${
                  result.project.evidenceGaps?.map((gap) => gap.message).join(" ") ||
                  "Install project dependencies and run Doctor from the target package before relying on version-specific results."
                }${liveGuidance}`,
              }
            : {
                action: "remediate",
                instruction: `Apply the smallest remediation that resolves each owned diagnostic${plugin ? "" : ", run its focused verification"}, then rerun Doctor.${liveGuidance}${budget ? ` ${recovery}` : ""}`,
              },
    })}\n`;
}

/** A group's item in each form the Report Budget can show it. */
function agentGroupPart(
  result: DoctorRunResult,
  group: ReportGroup,
  plugin: boolean,
  maxChars: number,
) {
  const count = group.diagnostics.length;
  const head = (hint: GroupHint | undefined, rowsHidden: number) => ({
    code: group.code,
    rule: group.ruleId,
    title: group.title,
    severity: group.severity,
    confidence: group.confidence,
    count,
    docs: group.docs,
    remediation: group.fix,
    evidence: group.evidence.length
      ? group.evidence.map((entry) => ({
          ...serializeEvidenceItem(result, entry.item),
          ...(entry.count < count ? { diagnostics: entry.count } : {}),
        }))
      : undefined,
    more: hint && (plugin ? pluginHint(hint) : hint === "full" ? undefined : cliHint(hint)),
    rowsHidden: rowsHidden || undefined,
  });
  const rows = group.diagnostics.map((diagnostic) => agentRow(result, diagnostic));
  const details = group.diagnostics.map((diagnostic) => agentDetail(result, diagnostic));
  const rowCosts = rows.map(jsonItemSize);
  const detailSize = agentDetailSize(details, maxChars);
  const completeHeader = JSON.stringify({ ...head(undefined, 0), diagnostics: [] });
  const budget: BudgetGroup = {
    tier: SEVERITIES.indexOf(group.severity),
    header: jsonItemSize({
      ...head({ rules: group.ruleId, full: true }, count),
      diagnostics: [],
    }),
    rows: rowCosts,
    detail: detailSize + 1 - rowCosts.reduce((sum, row) => sum + row, 0),
  };
  return { head, rows, details, completeSize: completeHeader.length + detailSize, budget };
}

function agentDetailSize(details: object[], maxChars: number): number {
  let size = 0;
  for (const [index, detail] of details.entries()) {
    size += JSON.stringify(detail).length + (index === 0 ? 0 : 1);
    if (size > maxChars) return Infinity;
  }
  return size;
}

function agentLocation(result: DoctorRunResult, diagnostic: Diagnostic) {
  return {
    path: relative(result.root, diagnostic.file) || ".",
    line: diagnostic.range?.line,
    column: diagnostic.range?.column,
  };
}

/** A Diagnostic's row: where it is or what it is about, and the Rule's brief or its message. */
function agentRow(result: DoctorRunResult, diagnostic: Diagnostic) {
  return {
    location:
      isLocated(result.root, diagnostic) || !diagnostic.subject
        ? agentLocation(result, diagnostic)
        : undefined,
    subject: diagnostic.subject,
    origin: diagnostic.origin,
    ...(diagnostic.brief ? { brief: diagnostic.brief } : { message: diagnostic.why }),
    fixSafety: diagnostic.fix?.kind,
  };
}

function agentDetail(result: DoctorRunResult, diagnostic: Diagnostic) {
  return {
    fingerprint: diagnostic.fingerprint,
    location: agentLocation(result, diagnostic),
    subject: diagnostic.subject,
    origin: diagnostic.origin,
    brief: diagnostic.brief,
    message: diagnostic.why,
    fixSafety: diagnostic.fix?.kind,
    remediation: diagnostic.diagnostic.fix,
    evidence: serializeEvidence(result, diagnostic),
    data: diagnostic.data,
    editPlan: diagnostic.fix,
    related: diagnostic.related?.map((item) => ({
      path: relative(result.root, item.file),
      line: item.range?.line,
      column: item.range?.column,
      message: item.message,
    })),
  };
}
