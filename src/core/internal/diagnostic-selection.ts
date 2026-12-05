import type { ScanSession } from "./scan-session.js";
import { isRecord, sha256 } from "./utils.js";

export function diagnosticSelection(
  { options, config }: Pick<ScanSession, "options" | "config">,
  baselineSelection: string | undefined,
): string {
  const selectors = (value: string | undefined) =>
    value
      ?.split(",")
      .map((item) => item.trim())
      .sort();
  const policy = {
    framework: options.framework ?? "auto",
    severity: options.severity ?? "info",
    rules: selectors(options.rules),
    analyses: selectors(options.analyses),
    include: config.include,
    exclude: config.exclude,
    configuredRules: config.rules,
    overrides: config.overrides,
    suppressions: config.suppressions,
    newOnly: Boolean(options.newOnly),
    baseline: baselineSelection,
    updateBaseline: options.newOnly && options.updateBaseline ? true : undefined,
  };
  return sha256(
    JSON.stringify(policy, (_key, value: unknown) =>
      isRecord(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
    ),
  );
}
