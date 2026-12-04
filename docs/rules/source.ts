import { collectDiagnosticDocuments } from "./source/diagnostics.js";
import { renderDiagnosticPage, renderRulePage } from "./source/render.js";
import { collectRuleDocuments } from "./source/rules.js";
import type {
  DiagnosticDocument,
  RuleCatalogEntry,
  RuleDocument,
  RuleFramework,
  RulesReport,
} from "./source/types.js";

export { findMetaObjects } from "./source/ast.js";
export { strictOnlyRulePresets } from "./source/render.js";
export type {
  DiagnosticDocument,
  RuleCatalogEntry,
  RuleDocument,
  RuleExample,
  RuleFix,
  RuleFramework,
  RuleSeverity,
  RulesReport,
} from "./source/types.js";

type ReportKey = RuleFramework | "all";

let cachedRules: RuleDocument[] | null = null;
let cachedDiagnostics: DiagnosticDocument[] | null = null;

export function getRuleDocuments() {
  cachedRules ??= collectRuleDocuments();
  return cachedRules;
}

export function getDiagnosticDocuments() {
  cachedDiagnostics ??= collectDiagnosticDocuments(getRuleDocuments());
  return cachedDiagnostics;
}

function toCatalogRule(rule: RuleDocument): RuleCatalogEntry {
  return {
    id: rule.id,
    title: rule.title,
    description: rule.description,
    pack: rule.pack,
    severity: rule.severity,
    category: rule.category,
    fixable: rule.fixable,
    docsUrl: rule.docsUrl,
    docsPath: rule.path,
    path: rule.path,
    framework: rule.framework,
    source: rule.source,
    sourceUrl: rule.sourceUrl,
    diagnosticCodes: rule.diagnosticCodes,
  };
}

export function getRuleReports(): Record<ReportKey, RulesReport> {
  const rules = getRuleDocuments();
  const report = (items: RuleDocument[]): RulesReport => ({
    catalogVersion: 1,
    rules: items.map(toCatalogRule),
  });
  const byFramework = (framework: RuleFramework) =>
    report(rules.filter((rule) => rule.framework === framework));
  return {
    vue: byFramework("vue"),
    vite: byFramework("vite"),
    nitro: byFramework("nitro"),
    h3: byFramework("h3"),
    nuxt: report(rules.filter((rule) => ["vue", "nitro", "h3", "nuxt"].includes(rule.framework))),
    typescript: byFramework("typescript"),
    package: byFramework("package"),
    "design-system": byFramework("design-system"),
    pinia: byFramework("pinia"),
    mcp: byFramework("mcp"),
    all: report(rules),
  };
}

export const rulesCollectionSource = {
  async getKeys() {
    return getRuleDocuments().map((rule) => rule.key);
  },
  async getItem(key: string) {
    const rule = getRuleDocuments().find((item) => item.key === key);
    if (!rule) throw new Error(`Unknown rule content key: ${key}`);
    return renderRulePage(rule);
  },
};

export const diagnosticsCollectionSource = {
  async getKeys() {
    return getDiagnosticDocuments().map((diagnostic) => diagnostic.key);
  },
  async getItem(key: string) {
    const diagnostic = getDiagnosticDocuments().find((item) => item.key === key);
    if (!diagnostic) throw new Error(`Unknown diagnostic content key: ${key}`);
    return renderDiagnosticPage(diagnostic);
  },
};
