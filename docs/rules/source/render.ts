import { h3RecommendedRuleIds } from "../../../src/rule-packs/h3/presets.js";
import { mcpRecommendedRuleIds } from "../../../src/rule-packs/mcp/presets.js";
import { piniaRecommendedRuleIds } from "../../../src/rule-packs/pinia/presets.js";
import { getStrictOnlyRuleIds } from "./strict-only.js";
import { escapeMarkdownText, trimCode, yamlString } from "./text.js";
import { ruleUsefulLinks } from "./useful-links.js";
import type { DiagnosticDocument, RuleDocument, RuleExample, RuleUsefulLink } from "./types.js";

const noCommentsSetup =
  'This opt-in rule is in no preset, `strict` included. Turn it on with `"rules": { "typescript/strict/no-comments": "warn" }` in `doctor.config.json`. See the [TypeScript guide](/typescript#delete-comments-no-tool-reads) for what it keeps, its options, how to adopt it with `--since`, and how `--unsafe-fix` deletes comments once you have classified them.';

const noRepeatedSafetyReasonSetup =
  'This opt-in rule is in no preset, `strict` included. Turn it on with `"rules": { "typescript/strict/no-repeated-safety-reason": "warn" }` in `doctor.config.json`, or pass `["warn", { "max": 3 }]` to allow a reason up to three times per file. See the [TypeScript guide](/typescript#write-a-safety-reason-for-each-assertion).';

export function renderDiagnosticPage(diagnostic: DiagnosticDocument) {
  const lines = [
    "---",
    `title: ${yamlString(diagnostic.title)}`,
    `description: ${yamlString(diagnostic.description)}`,
    `code: ${yamlString(diagnostic.code)}`,
    `why: ${yamlString(diagnostic.why)}`,
    `fix: ${yamlString(diagnostic.fix)}`,
    `docsUrl: ${yamlString(diagnostic.docsUrl || "")}`,
    `ruleId: ${yamlString(diagnostic.ruleId)}`,
    `rulePath: ${yamlString(diagnostic.rulePath)}`,
    `pack: ${yamlString(diagnostic.pack)}`,
    `severity: ${yamlString(diagnostic.severity)}`,
    `category: ${yamlString(diagnostic.category)}`,
    ...(diagnostic.framework ? [`framework: ${yamlString(diagnostic.framework)}`] : []),
    `source: ${yamlString(diagnostic.source)}`,
    `sourceUrl: ${yamlString(diagnostic.sourceUrl)}`,
    "---",
    "",
    renderMdcComponent("rule-metadata", {
      pack: diagnostic.pack,
      category: diagnostic.category,
      severity: diagnostic.severity,
      fix: diagnostic.fixable,
      source: diagnostic.source,
      sourceUrl: diagnostic.sourceUrl,
      docsUrl: diagnostic.docsUrl || "",
      ruleId: diagnostic.ruleId,
      rulePath: diagnostic.rulePath,
    }),
    "",
    "## Why it happens",
    "",
    escapeMarkdownText(diagnostic.why),
    "",
    "## Fix",
    "",
    escapeMarkdownText(diagnostic.fix),
    "",
  ];

  if (diagnostic.examples.length) {
    lines.push("## Example", "", ...diagnostic.examples.flatMap(renderExample));
  }
  if (diagnostic.analysis) {
    lines.push(
      "## Verify the fix",
      "",
      "Rerun the workspace analysis after editing:",
      "",
      "```bash",
      `pnpm vite-doctor . --analyses ${diagnostic.analysis}`,
      "```",
      "",
    );
  } else if (diagnostic.rulePath && diagnostic.framework) {
    lines.push("## Verify the fix", "");
    if (diagnostic.ruleId === "typescript/strict/no-comments") lines.push(noCommentsSetup, "");
    if (diagnostic.ruleId === "typescript/strict/no-repeated-safety-reason")
      lines.push(noRepeatedSafetyReasonSetup, "");
    lines.push(
      ...renderRuleInstructions(
        { id: diagnostic.ruleId, framework: diagnostic.framework },
        "Run only this rule after editing so the report stays focused on the diagnostic you are closing:",
      ),
    );
  }
  if (diagnostic.docsUrl) {
    lines.push("## Useful links", "", `- [Upstream docs](${diagnostic.docsUrl})`, "");
  }
  lines.push("## Related rule", "");
  lines.push(
    diagnostic.rulePath
      ? `- [\`${diagnostic.ruleId}\`](${diagnostic.rulePath})`
      : `- \`${diagnostic.ruleId}\``,
    "",
  );

  return lines.join("\n");
}

export function renderRulePage(rule: RuleDocument) {
  const title = rule.title || rule.id;
  const description = rule.description || `${rule.id} in ${rule.pack}.`;
  const lines = [
    "---",
    `title: ${yamlString(title)}`,
    `description: ${yamlString(description)}`,
    "navigation:",
    `  title: ${yamlString(rule.navigationTitle)}`,
    `why: ${yamlString(rule.why)}`,
    `recommendedReplacement: ${yamlString(rule.recommendedReplacement)}`,
    `ruleId: ${yamlString(rule.id)}`,
    `pack: ${yamlString(rule.pack)}`,
    `severity: ${yamlString(rule.severity)}`,
    `category: ${yamlString(rule.category)}`,
    `fix: ${yamlString(rule.fixable || "no")}`,
    `framework: ${yamlString(rule.framework)}`,
    `source: ${yamlString(rule.source)}`,
    `sourceUrl: ${yamlString(rule.sourceUrl)}`,
    `docsUrl: ${yamlString(rule.docsUrl || "")}`,
    `diagnosticCodes: ${JSON.stringify(rule.diagnosticCodes)}`,
    "---",
    "",
    renderBadgeRow(rule),
    "",
  ];

  if (rule.id === "nuxt/review/api-authorization-coverage")
    lines.push(
      "This opt-in rule requires a `doctor.config.ts` that registers `createNuxtAuthorizationReviewExtension`. See the [Nuxt authorization review setup](/nuxt#optional-api-authorization-review) before running it.",
      "",
    );
  if (rule.id === "typescript/strict/no-comments") lines.push(noCommentsSetup, "");
  if (rule.id === "typescript/strict/no-repeated-safety-reason")
    lines.push(noRepeatedSafetyReasonSetup, "");
  lines.push("## Run this rule", "", ...renderRuleInstructions(rule));
  if (rule.why) lines.push("## Why it matters", "", escapeMarkdownText(rule.why), "");
  if (rule.recommendedReplacement) {
    lines.push("## Recommended fix", "", escapeMarkdownText(rule.recommendedReplacement), "");
  }
  const usefulLinks = ruleUsefulLinks(rule);
  if (usefulLinks.length)
    lines.push("## Useful links", "", ...usefulLinks.map(renderUsefulLink), "");
  if (rule.examples?.length) lines.push("## Example", "", ...rule.examples.flatMap(renderExample));

  return lines.join("\n");
}

function renderBadgeRow(rule: RuleDocument) {
  return renderMdcComponent("rule-metadata", {
    pack: rule.pack,
    category: rule.category,
    severity: rule.severity,
    fix: rule.fixable || "",
    source: rule.source,
    sourceUrl: rule.sourceUrl,
    docsUrl: rule.docsUrl || "",
    ruleId: rule.id,
    diagnosticCodes: rule.diagnosticCodes.join(","),
  });
}

function renderMdcComponent(name: string, props: Record<string, string>) {
  return [
    `::${name}`,
    "---",
    ...Object.entries(props).map(([key, value]) => `${key}: ${yamlString(value)}`),
    "---",
    "::",
  ].join("\n");
}

function renderExample(example: RuleExample, index: number) {
  const language = example.language || "ts";
  const lines = [];
  lines.push(`### ${example.title || `Alternative ${index + 1}`}`, "");
  if (example.invalid) {
    lines.push("Before", "");
    lines.push(`\`\`\`${language}`, trimCode(example.invalid), "```", "");
  }
  if (example.valid) {
    lines.push("After", "");
    lines.push(`\`\`\`${language}`, trimCode(example.valid), "```", "");
  }
  return lines;
}

function renderUsefulLink(link: RuleUsefulLink) {
  return `- [${escapeMarkdownText(link.title)}](${link.url})`;
}

export const strictOnlyRulePresets: ReadonlyMap<string, string> = new Map([
  ["vite/imports/no-barrel-files", "vite/strict"],
]);

function renderRuleInstructions(rule: Pick<RuleDocument, "id" | "framework">, intro?: string) {
  if (rule.id === "vite/build/no-node-builtin-in-client-chunk") {
    return [
      "Enable the [Vite Doctor plugin](/vite) and rerun your Vite 8+ client build (`vite build`). This rule needs Build Evidence from the plugin; the standalone CLI cannot verify it.",
      "",
      'For watch builds, enable `build.sourcemap` (for example, `"hidden"`) so the rule can trace the rendered code.',
      "",
    ];
  }
  return [...(intro ? [intro, ""] : []), "```bash", renderRuleCommand(rule), "```", ""];
}

function renderRuleCommand(rule: Pick<RuleDocument, "id" | "framework">) {
  const strictPreset = strictOnlyRulePresets.get(rule.id);
  if (strictPreset) return `pnpm vite-doctor . --extends auto,${strictPreset} --rules ${rule.id}`;
  if (rule.id === "nuxt/review/api-authorization-coverage")
    return `pnpm vite-doctor . --framework nuxt --config doctor.config.ts --rules ${rule.id}`;
  if (rule.framework === "package")
    return `pnpm vite-doctor . --extends package/recommended --rules ${rule.id}`;
  if (rule.framework === "design-system")
    return `pnpm vite-doctor . --extends design-system/strict --rules ${rule.id}`;
  if (rule.framework === "h3")
    return h3RecommendedRuleIds.includes(rule.id)
      ? `pnpm vite-doctor . --rules ${rule.id}`
      : `pnpm vite-doctor . --extends auto,h3/strict --rules ${rule.id}`;
  if (rule.framework === "mcp")
    return mcpRecommendedRuleIds.includes(rule.id)
      ? `pnpm vite-doctor . --rules ${rule.id}`
      : `pnpm vite-doctor . --extends auto,mcp/strict --rules ${rule.id}`;
  if (rule.framework === "pinia")
    return piniaRecommendedRuleIds.includes(rule.id)
      ? `pnpm vite-doctor . --rules ${rule.id}`
      : `pnpm vite-doctor . --extends auto,pinia/strict --rules ${rule.id}`;
  const strict = getStrictOnlyRuleIds().has(rule.id)
    ? ` --extends auto,${rule.framework}/strict`
    : "";
  if (rule.framework === "nuxt") return `pnpm nuxt doctor${strict} --rules ${rule.id}`;
  if (rule.framework === "typescript") return `pnpm vite-doctor .${strict} --rules ${rule.id}`;
  return `pnpm vite-doctor . --framework ${rule.framework}${strict} --rules ${rule.id}`;
}
