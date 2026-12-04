import { computed, ref, toValue, watch, type MaybeRefOrGetter } from "vue";
import {
  normalizeCatalogRules,
  type CatalogRule,
  type RawRuleEntry,
} from "../utils/rule-catalog.js";
import {
  buildFrameworkTabs,
  buildRuleStats,
  compareByCategoryThenId,
  type FrameworkTabsMode,
} from "../utils/rule-explorer.js";
import {
  categoryLabel,
  FRAMEWORKS,
  type FixKind,
  type FrameworkFilter,
  type Severity,
} from "../utils/rule-metadata.js";

export function useRuleExplorer(options: {
  rules: MaybeRefOrGetter<RawRuleEntry[]>;
  currentFramework: MaybeRefOrGetter<FrameworkFilter>;
  frameworkTabsMode: MaybeRefOrGetter<FrameworkTabsMode>;
}) {
  const search = ref("");
  const frameworkFilter = ref<FrameworkFilter>(toValue(options.currentFramework));
  const categoryFilter = ref("all");
  const severityFilter = ref<Severity | "all">("all");
  const fixFilter = ref<FixKind | "all">("all");
  const openRuleIds = ref(new Set<string>());

  const rules = computed<CatalogRule[]>(() =>
    normalizeCatalogRules(toValue(options.rules), toValue(options.currentFramework)),
  );

  watch(
    () => toValue(options.currentFramework),
    (framework) => {
      frameworkFilter.value = framework;
      resetFilters();
    },
  );

  const availableFrameworks = computed(() =>
    FRAMEWORKS.filter((framework) => rules.value.some((rule) => rule.framework === framework)),
  );

  const frameworkTabs = computed(() =>
    buildFrameworkTabs(rules.value, availableFrameworks.value, toValue(options.frameworkTabsMode)),
  );

  const frameworkRules = computed(() => {
    if (toValue(options.frameworkTabsMode) !== "filter") return rules.value;
    if (frameworkFilter.value === "all") return rules.value;
    return rules.value.filter((rule) => rule.framework === frameworkFilter.value);
  });

  const categoryOptions = computed(() =>
    [...new Set(frameworkRules.value.map((rule) => rule.category))]
      .sort((a, b) => categoryLabel(a).localeCompare(categoryLabel(b)))
      .map((category) => ({ value: category, label: categoryLabel(category) })),
  );

  const sortedRules = computed(() => frameworkRules.value.slice().sort(compareByCategoryThenId));

  const filteredRules = computed(() => {
    const query = search.value.trim().toLowerCase();
    return sortedRules.value.filter((rule) => {
      if (categoryFilter.value !== "all" && rule.category !== categoryFilter.value) return false;
      if (severityFilter.value !== "all" && rule.severity !== severityFilter.value) return false;
      if (fixFilter.value !== "all" && rule.fix !== fixFilter.value) return false;
      return !query || rule.searchText.includes(query);
    });
  });

  const totalRules = computed(() => rules.value.length);
  const isFiltered = computed(
    () =>
      search.value.trim().length > 0 ||
      categoryFilter.value !== "all" ||
      severityFilter.value !== "all" ||
      fixFilter.value !== "all" ||
      (toValue(options.frameworkTabsMode) === "filter" && frameworkFilter.value !== "all"),
  );

  const ruleStats = computed(() => buildRuleStats(frameworkRules.value));

  function resetFilters() {
    search.value = "";
    categoryFilter.value = "all";
    severityFilter.value = "all";
    fixFilter.value = "all";
    collapseAll();
  }

  function isRuleOpen(ruleId: string) {
    return openRuleIds.value.has(ruleId);
  }

  function setRuleOpen(ruleId: string, open: boolean) {
    const next = new Set(openRuleIds.value);
    if (open) next.add(ruleId);
    else next.delete(ruleId);
    openRuleIds.value = next;
  }

  function handleToggle(ruleId: string, event: Event) {
    if (event.currentTarget instanceof HTMLDetailsElement)
      setRuleOpen(ruleId, event.currentTarget.open);
  }

  function expandAll() {
    openRuleIds.value = new Set(filteredRules.value.map((rule) => rule.ruleId));
  }

  function collapseAll() {
    openRuleIds.value = new Set();
  }

  return {
    search,
    frameworkFilter,
    categoryFilter,
    severityFilter,
    fixFilter,
    rules,
    frameworkRules,
    frameworkTabs,
    categoryOptions,
    filteredRules,
    totalRules,
    isFiltered,
    ruleStats,
    resetFilters,
    isRuleOpen,
    handleToggle,
    expandAll,
    collapseAll,
  };
}
