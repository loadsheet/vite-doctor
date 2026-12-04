import type { FixSafety } from "../../../src/core/primitives.js";

export type RuleSeverity = "error" | "warn" | "info";
export type RuleFix = FixSafety | "no";
export type RuleFramework =
  | "vue"
  | "vite"
  | "nuxt"
  | "nitro"
  | "h3"
  | "typescript"
  | "design-system"
  | "package"
  | "pinia"
  | "mcp";

export interface RuleExample {
  title: string;
  language: string;
  invalid: string;
  valid: string;
}

export interface RuleDocument {
  id: string;
  title: string;
  navigationTitle: string;
  description: string;
  pack: string;
  source: string;
  path: string;
  key: string;
  framework: RuleFramework;
  why: string;
  recommendedReplacement: string;
  examples: RuleExample[];
  category: string;
  severity: RuleSeverity;
  fixable: RuleFix;
  docsUrl: string;
  sourceUrl: string;
  diagnosticCodes: string[];
}

export interface DiagnosticDocument {
  code: string;
  title: string;
  description: string;
  why: string;
  fix: string;
  docsUrl: string;
  ruleId: string;
  pack: string;
  severity: RuleSeverity;
  category: string;
  framework?: RuleFramework;
  analysis?: "graph" | "dead-code" | "dupes" | "health";
  source: string;
  sourceUrl: string;
  rulePath: string;
  fixable: RuleFix;
  examples: RuleExample[];
  path: string;
  key: string;
}

export interface RuleCatalogEntry {
  id: string;
  title: string;
  description: string;
  pack: string;
  severity: RuleSeverity;
  category: string;
  fixable: RuleFix;
  docsUrl: string;
  docsPath: string;
  path: string;
  framework: RuleFramework;
  source: string;
  sourceUrl: string;
  diagnosticCodes: string[];
}

export interface RulesReport {
  catalogVersion: 1;
  rules: RuleCatalogEntry[];
}

/** A rule as read from its source file, before it gets a page path. */
export type RuleDraft = Omit<RuleDocument, "path" | "key" | "navigationTitle" | "diagnosticCodes">;
/** A draft with its page path and key. */
export type PathedRule = Omit<RuleDocument, "navigationTitle" | "diagnosticCodes">;
/** A rule that has everything except its sidebar title. */
export type CodedRule = Omit<RuleDocument, "navigationTitle">;

export interface RuleUsefulLink {
  title: string;
  url: string;
}
