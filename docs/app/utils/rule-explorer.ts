import type { CatalogRule } from "./rule-catalog.js";
import {
  categoryLabel,
  FRAMEWORK_META,
  type Framework,
  type FrameworkFilter,
} from "./rule-metadata.js";

export type FrameworkTabsMode = "filter" | "links" | "none";

export interface FrameworkTab {
  id: FrameworkFilter;
  label: string;
  icon: string;
  count: number;
}

export function buildFrameworkTabs(
  rules: CatalogRule[],
  frameworks: Framework[],
  mode: FrameworkTabsMode,
): FrameworkTab[] {
  const tabs: FrameworkTab[] = [];
  if (mode === "filter") {
    tabs.push({ id: "all", label: "All", icon: "i-lucide-list-checks", count: rules.length });
  }
  for (const framework of frameworks) {
    tabs.push({
      id: framework,
      label: FRAMEWORK_META[framework].label,
      icon: FRAMEWORK_META[framework].icon,
      count: rules.filter((rule) => rule.framework === framework).length,
    });
  }
  return tabs;
}

export function compareByCategoryThenId(a: CatalogRule, b: CatalogRule) {
  const category = categoryLabel(a.category).localeCompare(categoryLabel(b.category));
  if (category) return category;
  return a.ruleId.localeCompare(b.ruleId);
}

export function buildRuleStats(rules: CatalogRule[]) {
  return [
    {
      label: "Errors",
      value: rules.filter((rule) => rule.severity === "error").length,
      icon: "i-lucide-circle-alert",
      class: "text-rose-600 dark:text-rose-400",
    },
    {
      label: "Warnings",
      value: rules.filter((rule) => rule.severity === "warn").length,
      icon: "i-lucide-triangle-alert",
      class: "text-amber-600 dark:text-amber-400",
    },
    {
      label: "Fixes",
      value: rules.filter((rule) => rule.fix !== "no").length,
      icon: "i-lucide-wand-sparkles",
      class: "text-emerald-600 dark:text-emerald-400",
    },
    {
      label: "Categories",
      value: new Set(rules.map((rule) => rule.category)).size,
      icon: "i-lucide-list-filter",
      class: "text-blue-600 dark:text-blue-400",
    },
  ];
}
