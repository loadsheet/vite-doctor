import { createHash } from "node:crypto";
import { createRule } from "../../../core/index.js";
import { invalidRuleOptions } from "../../../core/internal-diagnostic-handles.js";
import { diagnostics } from "../diagnostics.js";
import { safetyNotes } from "./safety-comment.js";
import type { ScriptComment } from "./shared.js";

const ruleId = "typescript/strict/no-repeated-safety-reason";
const maxListed = 20;

function readOptions(options: unknown): { max: number } {
  if (options === undefined) return { max: 1 };
  const invalid = invalidRuleOptions(ruleId);
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw invalid("options must be an object with `max`");
  // Boundary: `options` is narrowed to `object`; the checks below validate each field.
  const { max = 1, ...unknown } = options as Record<string, unknown>;
  const extra = Object.keys(unknown);
  if (extra.length) throw invalid(`unknown option ${extra.map((key) => `\`${key}\``).join(", ")}`);
  if (typeof max !== "number" || !Number.isInteger(max) || max < 1)
    throw invalid("`max` must be a positive integer");
  return { max };
}

export const noRepeatedSafetyReason = createRule({
  meta: {
    id: ruleId,
    title: "Write a SAFETY reason for each assertion",
    description:
      "Report a SAFETY reason that appears under more assertions of one file than the configured maximum.",
    why: "A SAFETY note is a claim a reviewer can check. The same sentence under many assertions names no invariant of any of them, so it is pasted rather than written, and a reader cannot tell which assertion the invariant covers. Repetition alone is review evidence: one invariant can hold at several sites.",
    recommendedReplacement:
      "Keep the reason where it states the invariant, and rewrite the others to name the check or contract at their own site. Raise `max` when one invariant holds at each site.",
    examples: [
      {
        title: "State the invariant at each site",
        language: "ts",
        invalid:
          "// SAFETY: Agent definition normalization establishes the asserted contract.\nconst a = value as A\n// SAFETY: Agent definition normalization establishes the asserted contract.\nconst b = value as B",
        valid:
          "// SAFETY: parseA checked the tag before this branch.\nconst a = value as A\n// SAFETY: parseB checked the shape in the guard above.\nconst b = value as B",
      },
    ],
    category: "strict",
    severity: "warn",
    confidence: "proven",
    fixable: false,
    docsUrl: "https://vite-doctor.onmax.me/typescript#write-a-safety-reason-for-each-assertion",
    requires: { script: true },
    aiGeneratedCodeRisk: "high",
  },
  validateOptions: readOptions,
  create(ctx) {
    const { max } = readOptions(ctx.options);
    return {
      Program() {
        const groups = new Map<string, ScriptComment[]>();
        for (const [start, note] of safetyNotes(ctx)) {
          const sites = groups.get(note.reason) ?? [];
          sites.push(start);
          groups.set(note.reason, sites);
        }
        for (const [reason, sites] of groups) {
          if (sites.length <= max) continue;
          const ranges = sites.map((site) => ctx.range(site.start, site.end));
          const lines = ranges.slice(0, maxListed).map((range) => range?.line);
          const more = sites.length > maxListed ? ` and ${sites.length - maxListed} more` : "";
          ctx.report(
            diagnostics.TS0018({
              why: `This SAFETY reason appears ${sites.length} times in this file, more than the maximum of ${max}: lines ${lines.join(", ")}${more}.`,
              fix: "Keep the reason at the site where it states the invariant and rewrite the others to name the check or contract at their own site. If one invariant holds at every site, raise `max`.",
            }),
            {
              range: ranges[max],
              fingerprint: createHash("sha256")
                .update(`${ruleId}\0${ctx.file.relativePath}\0${reason}`)
                .digest("hex"),
              related: ranges.map((range) => ({
                file: ctx.file.path,
                range,
                message: "Same SAFETY reason",
              })),
            },
          );
        }
      },
    };
  },
});
