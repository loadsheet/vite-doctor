import type { Diagnostic, DoctorRunResult } from "../primitives.js";
import { defaultReportBudget } from "../internal/agent-runtime.js";
import { scoreDiagnostics } from "../internal/scoring.js";
import { type GroupShown, planBudget, shownGroups } from "readerly";
import { agentLayout } from "./agent.js";
import {
  type CountedRule,
  type DoctorReportContext,
  type GroupHint,
  groupDiagnostics,
  type ProgressiveLayout,
  type ReportGroup,
} from "./shared.js";
import { textLayout } from "./text.js";

interface ProgressiveOutcome {
  report: string;
  groups: ReportGroup[];
  shown: GroupShown[];
}

export function reportBudget(context: DoctorReportContext, format: "text" | "agent"): number {
  return context.runOptions?.maxChars ?? defaultReportBudget(context.reader ?? "pipe", format);
}

function groupHidden(group: ReportGroup, shown: GroupShown): boolean {
  return shown.rows < group.diagnostics.length || !shown.detail;
}

/**
 * Renders a text or agent report within `maxChars`: the plan picks the units that fit, and the
 * last unit is dropped while the rendered report is still over the Report Budget.
 */
export function progressiveReport(
  result: DoctorRunResult,
  context: DoctorReportContext,
  format: "text" | "agent",
  maxChars: number,
  withHints: boolean,
  textEnding = "\n",
): ProgressiveOutcome {
  const all = groupDiagnostics(result);
  const reruns = new Map<string, ProgressiveOutcome>();
  const complete = (layout: ProgressiveLayout) => {
    if (layout.completeSize > maxChars) return undefined;
    const shown = layout.groups.map((group) => ({
      header: true,
      rows: group.rows.length,
      detail: true,
    }));
    return { report: layout.render(shown, []), shown };
  };
  const listed =
    format === "agent"
      ? agentLayout(result, context, all, maxChars, [])
      : textLayout(result, context, all, maxChars, textEnding);
  const whole = complete(listed);
  if (whole) return { ...whole, groups: all };

  const style = format === "agent" ? countedStyleGroups(context, all) : [];
  const groups = style.length ? all.filter((group) => !style.includes(group)) : all;
  const counted = countedRules(style, (group) => ({
    rules: group.ruleId,
    full:
      !withHints ||
      !ruleRerunShowsMore(
        result,
        context,
        format,
        maxChars,
        group,
        { header: true, rows: 0, detail: false },
        reruns,
      ),
  }));
  const layout = style.length ? agentLayout(result, context, groups, maxChars, counted) : listed;
  const counts = style.length ? complete(layout) : undefined;
  if (counts) return { ...counts, groups };

  let units = planBudget(layout.fixed, layout.groups, maxChars);
  for (;;) {
    const shown = shownGroups(layout.groups, units);
    const hints = groups.map((group, index) => {
      const state = shown[index];
      if (!state.header || !groupHidden(group, state)) return undefined;
      if (group.ruleId.startsWith("doctor/")) return "full";
      return {
        rules: group.ruleId,
        full:
          !withHints ||
          !ruleRerunShowsMore(result, context, format, maxChars, group, state, reruns),
      };
    });
    const report = layout.render(shown, hints);
    if (report.length <= maxChars || !units.length) return { report, groups, shown };
    units = units.slice(0, -1);
  }
}

/** Whether rerunning only the group's Rule, under the budget that command gets, shows more of it. */
function ruleRerunShowsMore(
  result: DoctorRunResult,
  context: DoctorReportContext,
  format: "text" | "agent",
  maxChars: number,
  group: ReportGroup,
  state: GroupShown,
  reruns: Map<string, ProgressiveOutcome>,
): boolean {
  let rerun = reruns.get(group.ruleId);
  if (!rerun) {
    const diagnostics = result.diagnostics.filter(
      (diagnostic) => diagnostic.ruleId === group.ruleId,
    );
    // The CLI hint never repeats --max-chars; plugin options keep the configured maxChars.
    const budget =
      context.surface === "plugin"
        ? maxChars
        : defaultReportBudget(context.reader ?? "pipe", format);
    rerun = progressiveReport(
      { ...result, diagnostics, summary: scoreDiagnostics(diagnostics, {}).summary },
      { ...context, runOptions: { ...context.runOptions, rules: group.ruleId } },
      format,
      budget,
      false,
    );
    reruns.set(group.ruleId, rerun);
  }
  const index = rerun.groups.findIndex((item) => item.key === group.key);
  if (index < 0) return false;
  const other = rerun.shown[index];
  if (!other.header) return false;
  return other.rows > state.rows || (other.detail && !state.detail);
}

/**
 * Design-system findings an over-budget agent report counts per Rule after the framework findings,
 * so a project full of style findings can't push hydration or server-boundary findings out of the
 * budget. A run filtered with `rules` lists them like any other group.
 */
function countedStyleGroups(context: DoctorReportContext, groups: ReportGroup[]): ReportGroup[] {
  if (context.runOptions?.rules) return [];
  const style = groups.filter((group) => group.ruleId.startsWith("design-system/"));
  return style.length < groups.length ? style : [];
}

function countedRules(
  groups: ReportGroup[],
  hint: (group: ReportGroup) => Exclude<GroupHint, "full">,
): CountedRule[] {
  const rules = new Map<string, { group: ReportGroup; diagnostics: Diagnostic[] }>();
  for (const group of groups) {
    const key = `${group.severity}\0${group.ruleId}`;
    const entry = rules.get(key);
    if (entry) entry.diagnostics.push(...group.diagnostics);
    else rules.set(key, { group, diagnostics: [...group.diagnostics] });
  }
  return [...rules.values()].map(({ group, diagnostics }) => ({
    code: group.code,
    ruleId: group.ruleId,
    title: group.title,
    severity: group.severity,
    count: diagnostics.length,
    files: new Set(diagnostics.map((diagnostic) => diagnostic.file)).size,
    hint: hint(group),
  }));
}
