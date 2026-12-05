// Which Rules a Doctor Run selects, and the severity and options each Rule is configured with.
import type { DoctorConfig, DoctorRunOptions } from "../config.js";
import type {
  DoctorRule,
  DoctorRuleConfig,
  DoctorSeverity,
  ProjectInfo,
  RulePack,
  RuntimePackageName,
  WorkspacePackage,
  WorkspacePackageActivation,
} from "../primitives.js";
import { workspaceProjectView, workspaceViewRoots } from "./workspace-nuxt.js";
import { isRecord, nativeMatch } from "./utils.js";
import { packageFrameworks } from "./workspace-packages.js";
import { doctorInternalDiagnostics } from "../internal-diagnostic-handles.js";
import { RETIRED_DIAGNOSTIC_CODES } from "../diagnostic-constants.js";
import { reportedDoctorRuleIds } from "../diagnostic-registry.js";
import {
  activatingWorkspacePackages,
  evaluateRuleApplicability,
  packageRunsRuntime,
  projectWorkspacePackages,
} from "./applicability.js";
import type { ResolvedRuleConfig, ResolvedRuleOverride, RuleRegistry } from "./scan-session.js";

const retiredRuleIds = new Set(Object.values(RETIRED_DIAGNOSTIC_CODES).map(({ ruleId }) => ruleId));

const retiredRuleReason = "the retired MCP Rules moved to `npx is-mcp-ok <url>`";

interface RuleSelection {
  rules: DoctorRule[];
  coversConfiguredPresets: boolean;
  /** Workspace package roots a file must belong to for a rule that only workspace packages activated. */
  scopes: Map<string, ReadonlySet<string>>;
  /** Rule Packs whose Presets Config Extends selected. */
  packs: ReadonlySet<RulePack>;
  /** Selected Rules that only an override turns on. */
  overrideOnly: ReadonlySet<string>;
}

export function selectRules(
  registry: RuleRegistry,
  ruleConfigs: Map<string, ResolvedRuleConfig>,
  overrides: readonly ResolvedRuleOverride[],
  options: DoctorRunOptions,
  config: DoctorConfig,
  project: ProjectInfo,
  activations: ReadonlyMap<RulePack, string[]>,
): RuleSelection {
  const wanted = options.rules
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  for (const pattern of wanted ?? []) {
    if (
      retiredRuleIds.has(pattern) ||
      (Array.from(retiredRuleIds).some((ruleId) => nativeMatch(ruleId, pattern)) &&
        !registry.rules.some((rule) => nativeMatch(rule.meta.id, pattern)))
    ) {
      throw new Error(`Cannot select Rules with "${pattern}": ${retiredRuleReason}.`);
    }
  }

  const workspaceRoots = projectWorkspacePackages(project).map((item) => item.root);
  const explicitFramework = options.framework !== undefined && options.framework !== "auto";
  const resolveSelection = (extendsSelection: DoctorRunOptions["extends"]) =>
    resolveExtends(registry.packs, extendsSelection, activations, workspaceRoots, {
      explicitFramework,
    });
  const selected = resolveSelection(options.extends ?? config.extends);
  const coversConfiguredPresets = (() => {
    if (
      options.extends === undefined ||
      options.extends === config.extends ||
      !config.suppressions?.some((suppression) => !suppression.ruleId)
    )
      return true;
    try {
      const configured = resolveSelection(config.extends);
      return [...configured.ruleIds].every((ruleId) => {
        if (!selected.ruleIds.has(ruleId)) return false;
        const scope = selected.scopes.get(ruleId);
        const configuredScope = configured.scopes.get(ruleId);
        return (
          !scope ||
          (configuredScope !== undefined && [...configuredScope].every((root) => scope.has(root)))
        );
      });
    } catch {
      return false;
    }
  })();
  // A severity turns on a Rule that no selected Preset includes, as if a Preset had named it.
  for (const [ruleId, ruleConfig] of ruleConfigs) {
    if (!ruleConfig.enabled || selected.ruleIds.has(ruleId)) continue;
    selected.ruleIds.add(ruleId);
    selected.scopes.delete(ruleId);
  }
  const turnedOnByOverride = new Set(
    overrides.flatMap((override) => [
      ...override.selects,
      ...[...override.rules].flatMap(([ruleId, ruleConfig]) =>
        ruleConfig.enabled ? [ruleId] : [],
      ),
    ]),
  );
  const overrideOnly = (rules: DoctorRule[]) =>
    new Set(rules.map((rule) => rule.meta.id).filter((ruleId) => !selected.ruleIds.has(ruleId)));
  const frameworks = new Set([
    project.framework,
    ...projectWorkspacePackages(project).flatMap(packageFrameworks),
  ]);

  const candidates = registry.rules
    .filter(
      (rule) =>
        (selected.ruleIds.has(rule.meta.id) && resolvedConfig(ruleConfigs, rule.meta.id).enabled) ||
        turnedOnByOverride.has(rule.meta.id),
    )
    .filter((rule) => !rule.meta.requires?.nuxt || frameworks.has("nuxt"))
    .filter(
      (rule) => !rule.meta.requires?.nitro || frameworks.has("nitro") || frameworks.has("nuxt"),
    )
    .filter((rule) => !rule.meta.requires?.vue || frameworks.has("vue") || frameworks.has("nuxt"))
    .filter(
      (rule) => !wanted?.length || wanted.some((pattern) => nativeMatch(rule.meta.id, pattern)),
    );
  const viewRoots = workspaceViewRoots(project);
  if (!viewRoots.length) {
    const rules = dropSuperseded(
      candidates.filter((rule) => evaluateRuleApplicability(rule, project).state === "active"),
    );
    return {
      rules,
      coversConfiguredPresets,
      scopes: selected.scopes,
      packs: selected.packs,
      overrideOnly: overrideOnly(rules),
    };
  }
  const roots = projectWorkspacePackages(project).map((item) => item.root);
  const rules: DoctorRule[] = [];
  for (const rule of candidates) {
    const runActive = evaluateRuleApplicability(rule, project).state === "active";
    const active = new Set(
      roots.filter((root) =>
        viewRoots.includes(root)
          ? evaluateRuleApplicability(rule, workspaceProjectView(project, root)).state === "active"
          : runActive,
      ),
    );
    const scope = selected.scopes.get(rule.meta.id);
    const included = (scope ? [...scope] : roots).filter((root) => active.has(root));
    if (!included.length) continue;
    rules.push(rule);
    if (scope || included.length < roots.length)
      selected.scopes.set(rule.meta.id, new Set(included));
  }
  const kept = narrowSuperseded(rules, selected.scopes, roots);
  return {
    rules: kept,
    coversConfiguredPresets,
    scopes: selected.scopes,
    packs: selected.packs,
    overrideOnly: overrideOnly(kept),
  };
}

function dropSuperseded(rules: DoctorRule[]): DoctorRule[] {
  const superseded = new Set(rules.flatMap((rule) => rule.meta.supersedes ?? []));
  return superseded.size ? rules.filter((rule) => !superseded.has(rule.meta.id)) : rules;
}

/** Removes the packages where a superseding Rule runs from the scope of each Rule it supersedes. */
function narrowSuperseded(
  rules: DoctorRule[],
  scopes: Map<string, ReadonlySet<string>>,
  roots: string[],
): DoctorRule[] {
  const covered = new Map<string, Set<string>>();
  for (const rule of rules) {
    for (const target of rule.meta.supersedes ?? []) {
      const set = covered.get(target) ?? new Set<string>();
      for (const root of scopes.get(rule.meta.id) ?? roots) set.add(root);
      covered.set(target, set);
    }
  }
  return rules.filter((rule) => {
    const superseded = covered.get(rule.meta.id);
    if (!superseded) return true;
    const remaining = [...(scopes.get(rule.meta.id) ?? roots)].filter(
      (root) => !superseded.has(root),
    );
    if (!remaining.length) return false;
    scopes.set(rule.meta.id, new Set(remaining));
    return true;
  });
}

export function resolveRulePackActivations(
  packs: readonly RulePack[],
  project: ProjectInfo,
): Map<RulePack, string[]> {
  return new Map(packs.map((pack) => [pack, activatingWorkspacePackages(pack, project)]));
}

export function workspacePackageActivations(
  project: ProjectInfo,
  activations: ReadonlyMap<RulePack, string[]>,
): WorkspacePackageActivation[] {
  return projectWorkspacePackages(project).map((item) => ({
    root: item.root,
    ...(item.name ? { name: item.name } : {}),
    framework: item.framework,
    ...(item.nuxtIntegration ? { nuxtIntegration: true as const } : {}),
    ...(item.ssr ? { ssr: item.ssr } : {}),
    ...packageRuntimes(workspaceProjectView(project, item.root), item),
    rulePacks: [...activations]
      .filter(([, roots]) => roots.includes(item.root))
      .map(([pack]) => pack.name),
  }));
}

/** The runtimes a workspace package runs, as its project view resolved them. */
function packageRuntimes(
  view: ProjectInfo,
  item: WorkspacePackage,
): Pick<WorkspacePackageActivation, "runtimes"> {
  const runtimes: NonNullable<WorkspacePackageActivation["runtimes"]> = {};
  const packages = view.runtimeGraph?.packages ?? {};
  for (const runtime of Object.keys(packages)) {
    // Object.keys widens the RuntimePackageName keys of packages to string.
    const name = runtime as RuntimePackageName;
    const instance = packages[name];
    if (!instance || !packageRunsRuntime(item, name)) continue;
    runtimes[name] = {
      state: instance.state,
      ...(instance.version ? { version: instance.version } : {}),
      owner: instance.owner,
    };
  }
  return Object.keys(runtimes).length ? { runtimes } : {};
}

function resolveExtends(
  packs: RulePack[],
  requested: DoctorRunOptions["extends"] = "auto",
  activations: ReadonlyMap<RulePack, string[]>,
  workspaceRoots: readonly string[],
  { explicitFramework = false, override = false } = {},
): { ruleIds: Set<string>; scopes: Map<string, Set<string>>; packs: Set<RulePack> } {
  const ruleIds = new Set<string>();
  const selectedPacks = new Set<RulePack>();
  const scopes = new Map<string, Set<string>>();
  const autoScopes = new Map<string, Set<string>>();
  const matchingPacks = (key: string) => {
    const exactMatches = packs.filter((item) => item.name === key);
    return exactMatches.length ? exactMatches : packs.filter((item) => rulePackKey(item) === key);
  };
  // An entry that is itself a Rule Pack name most likely meant that pack's Recommended Preset.
  const namedPack = (entry: string) => {
    const matches = matchingPacks(entry);
    if (matches.length !== 1) return {};
    const presets = Object.entries(matches[0].presets)
      .filter(([, value]) => value !== undefined)
      .map(([name]) => name)
      .join(", ");
    return { rulePack: matches[0].name, presets };
  };
  const select = (ruleId: string, scope?: readonly string[]) => {
    const unscoped = ruleIds.has(ruleId) && !scopes.has(ruleId);
    ruleIds.add(ruleId);
    if (!scope) {
      scopes.delete(ruleId);
      return;
    }
    if (unscoped) return;
    scopes.set(ruleId, new Set([...(scopes.get(ruleId) ?? []), ...scope]));
  };
  // Each workspace package activates Rule Packs from its own Project Inventory, so a Rule Pack
  // the workspace root activates covers the root's own files, not every package below it.
  const selectActivated = (preset: "recommended" | "strict") => {
    for (const [pack, roots] of activations) {
      if (!roots.length) continue;
      selectedPacks.add(pack);
      const coversWorkspace =
        (explicitFramework && roots.includes(".")) || roots.length === workspaceRoots.length;
      if (!coversWorkspace)
        for (const rule of pack.rules)
          if (rule.meta.activationScope !== "workspace")
            autoScopes.set(rule.meta.id, new Set(roots));
      for (const ruleId of pack.presets[preset] ?? pack.presets.recommended)
        select(ruleId, autoScopes.get(ruleId) ? roots : undefined);
    }
  };
  for (const entry of typeof requested === "string" ? [requested] : requested) {
    if (entry === "auto") {
      selectActivated("recommended");
      continue;
    }
    if (entry === "strict") {
      selectActivated("strict");
      continue;
    }
    const slash = entry.lastIndexOf("/");
    if (slash === -1)
      throw doctorInternalDiagnostics.DOC0016({ entry, override, ...namedPack(entry) });
    const packKey = entry.slice(0, slash);
    const presetName = entry.slice(slash + 1);
    const aliasMatches = matchingPacks(packKey);
    if (aliasMatches.length > 1) {
      throw doctorInternalDiagnostics.DOC0024({
        entry,
        pack: packKey,
        matches: aliasMatches
          .map((item) => item.name)
          .sort()
          .join(", "),
      });
    }
    const pack = aliasMatches.at(0);
    if (!pack) {
      throw doctorInternalDiagnostics.DOC0017({
        entry,
        pack: packKey,
        installed: packs.map((item) => item.name).join(", "),
        ...namedPack(entry),
      });
    }
    const preset = pack.presets[presetName];
    if (!preset)
      throw doctorInternalDiagnostics.DOC0018({
        entry,
        pack: pack.name,
        preset: presetName,
      });
    selectedPacks.add(pack);
    for (const ruleId of preset) select(ruleId);
  }
  for (const [ruleId, scope] of autoScopes) if (!ruleIds.has(ruleId)) scopes.set(ruleId, scope);
  return { ruleIds, scopes, packs: selectedPacks };
}

function rulePackKey(pack: RulePack): string {
  return pack.name.split("/").at(-1) ?? pack.name;
}

export function resolveRuleConfigs(
  registeredRules: ReadonlyMap<string, DoctorRule>,
  rules: Record<string, DoctorRuleConfig> = {},
): Map<string, ResolvedRuleConfig> {
  const resolved = new Map<string, ResolvedRuleConfig>();
  for (const [ruleId, value] of Object.entries(rules)) {
    if (
      ruleId.startsWith("doctor/") &&
      (reportedDoctorRuleIds.has(ruleId) || !registeredRules.has(ruleId))
    )
      assertConfigurableDoctorRule(ruleId, value);
    if (value === "off") {
      resolved.set(ruleId, { enabled: false });
      continue;
    }
    if (retiredRuleIds.has(ruleId))
      throw doctorInternalDiagnostics.DOC0020({ ruleId, reason: retiredRuleReason });
    if (isSeverity(value)) {
      registeredRules.get(ruleId)?.validateOptions?.(undefined);
      resolved.set(ruleId, { enabled: true, severity: value });
      continue;
    }
    if (Array.isArray(value)) {
      const [severity, options] = value;
      if (!isSeverity(severity))
        throw doctorInternalDiagnostics.DOC0019({ ruleId, severity: String(severity) });
      registeredRules.get(ruleId)?.validateOptions?.(options);
      resolved.set(ruleId, { enabled: true, severity, options });
      continue;
    }
    throw doctorInternalDiagnostics.DOC0020({ ruleId });
  }
  return resolved;
}

// Doctor reports its own Diagnostics outside any Rule, so only their severity is configurable;
// config naming any other Doctor Rule ID would otherwise be silently ignored.
function assertConfigurableDoctorRule(ruleId: string, value: DoctorRuleConfig): void {
  const doctorRuleIds = [...reportedDoctorRuleIds].join(", ");
  if (!reportedDoctorRuleIds.has(ruleId))
    throw doctorInternalDiagnostics.DOC0020({
      ruleId,
      reason: "it is not a Diagnostic that a Doctor Run reports, so config cannot change it",
      doctorRuleIds,
    });
  if (Array.isArray(value))
    throw doctorInternalDiagnostics.DOC0020({
      ruleId,
      reason: "Doctor Rule IDs take no options",
      doctorRuleIds,
    });
}

export function resolveRuleOverrides(
  config: DoctorConfig,
  registry: RuleRegistry,
  registeredRules: ReadonlyMap<string, DoctorRule>,
): ResolvedRuleOverride[] {
  if (!config.overrides?.length) return [];
  return config.overrides.map((override, index) => {
    const invalid = (reason: string) => doctorInternalDiagnostics.DOC0035({ index, reason });
    if (!isRecord(override)) throw invalid("an override must be an object.");
    const { files, extends: entries, rules } = override;
    if (
      !Array.isArray(files) ||
      !files.length ||
      files.some((file) => typeof file !== "string" || !file)
    )
      throw invalid("`files` must be a non-empty array of globs.");
    if (
      entries !== undefined &&
      (!Array.isArray(entries) ||
        entries.some(
          (entry) => typeof entry !== "string" || entry === "auto" || entry === "strict",
        ))
    )
      throw invalid(
        '`extends` must be an array of "pack/preset" entries. "auto" and "strict" apply to the whole project, so they belong in the top-level `extends`.',
      );
    if (rules !== undefined && !isRecord(rules))
      throw invalid("`rules` must be an object keyed by Rule ID.");
    const resolved = resolveRuleConfigs(registeredRules, rules);
    for (const [ruleId, ruleConfig] of resolved) {
      const execution = registeredRules.get(ruleId)?.meta.execution;
      if (ruleConfig.options !== undefined && execution && execution !== "file")
        throw invalid(
          `set options for ${execution} Rule "${ruleId}" in top-level \`rules\`, not in an override.`,
        );
    }
    try {
      const selects = entries?.length
        ? resolveExtends(registry.packs, entries, new Map(), [], { override: true }).ruleIds
        : new Set<string>();
      return { files, rules: resolved, selects };
    } catch (error) {
      if (error instanceof Error) Object.assign(error, { doctorConfigOverride: true });
      throw error;
    }
  });
}

export function resolvedConfig(
  ruleConfigs: Map<string, ResolvedRuleConfig>,
  ruleId: string,
): ResolvedRuleConfig {
  return ruleConfigs.get(ruleId) ?? { enabled: true };
}

function isSeverity(value: unknown): value is DoctorSeverity {
  return value === "blocker" || value === "error" || value === "warn" || value === "info";
}
