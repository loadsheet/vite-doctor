import { invalidRuleOptions } from "../internal-diagnostic-handles.js";

export const complexityRuleId = "workspace/health/high-cyclomatic-complexity";
export const defaultComplexityThreshold = 15;

/** Reads the options of DOC0010, the only workspace Diagnostic that takes any. */
export function readComplexityOptions(options: unknown): { threshold: number } {
  if (options === undefined) return { threshold: defaultComplexityThreshold };
  const invalid = invalidRuleOptions(complexityRuleId);
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw invalid("options must be an object with `threshold`");
  const { threshold = defaultComplexityThreshold, ...unknown } = options as Record<string, unknown>;
  const extra = Object.keys(unknown);
  if (extra.length) throw invalid(`unknown option ${extra.map((key) => `\`${key}\``).join(", ")}`);
  if (typeof threshold !== "number" || !Number.isInteger(threshold) || threshold < 2)
    throw invalid("`threshold` must be an integer of at least 2");
  return { threshold };
}

export function validateWorkspaceRuleOptions(ruleId: string, options: unknown): void {
  if (ruleId === complexityRuleId) readComplexityOptions(options);
}
