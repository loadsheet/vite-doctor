import { randomUUID } from "node:crypto";
import { matchesGlob } from "node:path";
import { relative, resolve } from "pathe";
import type { DoctorConfig, DoctorRunOptions } from "../config.js";
import {
  defineRulePack,
  type BaselineSummary,
  type Diagnostic,
  type DoctorExtension,
  type DoctorExtensionInput,
  type DoctorHelpers,
  type DoctorRule,
  type DoctorSeverity,
  type EvidenceSource,
  type EvidenceSourceRun,
  type FileFacts,
  type ProjectInfo,
  type ProjectInventoryContributor,
  RemovedRuntimeEvidenceActivationError,
  type RulePack,
  type RulePackActivation,
  type RuntimeEvidenceContributor,
  type SourceFileHandle,
  type WorkspaceGraph,
  type WorkspacePackageActivation,
} from "../primitives.js";
import { detectProject } from "./project.js";
import {
  assertEvidenceSourceNames,
  collectEvidenceSources,
  validateEvidenceSources,
} from "./evidence-sources.js";
import {
  GitChangeUnavailableError,
  type ScanFileEntry,
  selectSourceInventory,
} from "./source-inventory.js";
import type { AvailableGitChangeInventory } from "./git-change-ranges.js";
import { createHelpers } from "./doctor-helpers/index.js";
import { RuleInputs } from "./rule-inputs.js";
import type { FileRuleWorkers } from "./file-rule-shards.js";
import {
  type CacheStatus,
  cleanCacheDirectory,
  DoctorCache,
  type GraphSummary,
  readCacheStatus,
} from "./cache-store.js";
import { sha256 } from "./utils.js";
import { owningWorkspacePackage } from "./workspace-packages.js";
import { doctorInternalDiagnostics } from "../internal-diagnostic-handles.js";
import { projectWorkspacePackages } from "./applicability.js";
import {
  collectRuleReplacements,
  resolvedConfig,
  resolveRuleConfigs,
  resolveRuleOverrides,
  resolveRulePackActivations,
  selectRules,
  workspacePackageActivations,
} from "./scan-rule-config.js";

const DEFAULT_CONFIG: DoctorConfig = {
  cache: { dir: ".vite-doctor/cache" },
};

export interface RuleRegistry {
  packs: RulePack[];
  rules: DoctorRule[];
  inventoryContributors: ProjectInventoryContributor[];
  runtimeEvidenceContributors: RuntimeEvidenceContributor[];
  sources: EvidenceSource<unknown>[];
}

export interface ScanSession {
  root: string;
  options: DoctorRunOptions;
  config: DoctorConfig;
  registry: RuleRegistry;
  project: ProjectInfo;
  files: ScanFileEntry[];
  hasGitIgnoredSources?: boolean;
  /**
   * Authored test code, selected only when an enabled file Rule declares `meta.includeTestFiles`.
   * Only those Rules run on it; Project Inventory, graphs, and analyses never see it.
   */
  testFiles: ScanFileEntry[];
  gitChanges?: AvailableGitChangeInventory;
  /**
   * Set when the run reports only some files (`changed`, `since`, or `affectedFiles`), so it can
   * skip work whose Diagnostics could only land in the files it does not report.
   */
  scopedReport: boolean;
  handles: SourceFileHandle[];
  testHandles: SourceFileHandle[];
  /** Source and test file handles. */
  handlesByPath: Map<string, SourceFileHandle>;
  sourceTexts: Map<string, string | null>;
  facts: FileFacts[];
  graph?: WorkspaceGraph;
  graphSummary?: GraphSummary;
  diagnostics: Diagnostic[];
  suppressedDiagnostics: Diagnostic[];
  baselineSummary?: BaselineSummary;
  cache: DoctorCache;
  /** Digest of the Project Inventory and Rule config every cached result depends on. */
  contextKey: string;
  /** Identifies a Rule implementation and the context it ran in. */
  ruleKeys: Map<DoctorRule, string>;
  ruleInputs: RuleInputs;
  helpers: DoctorHelpers;
  enabledRules: DoctorRule[];
  coversConfiguredPresets: boolean;
  ruleScopes: Map<string, ReadonlySet<string>>;
  ruleReplacements: ReadonlyMap<string, readonly string[]>;
  workspaceActivations: WorkspacePackageActivation[];
  rulePacks: RulePackActivation[];
  evidenceSources: EvidenceSourceRun[];
  ruleConfigs: Map<string, ResolvedRuleConfig>;
  ruleOverrides: ResolvedRuleOverride[];
  /** Rules that run only on the files an override turns them on for. */
  overrideOnlyRules: ReadonlySet<string>;
  /** Matching overrides per root-relative path, so each file resolves its overrides once. */
  overrideMatches: Map<string, ResolvedRuleOverride[]>;
  timings: Record<string, number>;
  phases: Record<string, number>;
  ruleTimings: Map<string, RuleTiming>;
  /** File Rules that ran on each file holding a `doctor-disable` directive, so a directive can be proven unused. */
  fileRuleRuns: Map<string, Set<string>>;
  /** Worker threads running cacheable file Rules for this run, when it starts any. */
  fileRuleWorkers?: FileRuleWorkers;
}

export interface RuleTiming {
  ms: number;
  files: number;
}

export interface ResolvedRuleConfig {
  enabled: boolean;
  severity?: DoctorSeverity;
  options?: unknown;
}

export interface ResolvedRuleOverride {
  files: string[];
  rules: Map<string, ResolvedRuleConfig>;
  /** Rules the override's `extends` selects for its files. */
  selects: ReadonlySet<string>;
}

export async function createScanSession(options: DoctorRunOptions): Promise<ScanSession> {
  const root = resolve(options.root ?? options.project?.root ?? process.cwd());
  const timings: Record<string, number> = {};
  const phases: Record<string, number> = {};

  let started = performance.now();
  let config = mergeDoctorConfig(DEFAULT_CONFIG, options.config);
  const sessionBase = { root, options, config, timings };
  markSession(sessionBase, "config", started);

  started = performance.now();
  // Runs reassign `inventory` and `evidenceGaps` on the project, so a shared inventory is copied first.
  const project = options.project
    ? { ...options.project }
    : await detectProject(root, options.framework ?? "auto", options.runtimeTarget);
  config = resolveProjectDoctorConfig(project, options.config);
  sessionBase.config = config;
  const fromConfig = config.extensions === options.config?.extensions;
  const registry = await collectRulePacks(
    [...(fromConfig ? [] : (config.extensions ?? [])), ...(options.extensions ?? [])],
    fromConfig ? config.extensions : undefined,
  );
  // A source's evidence is stored under its name, next to what contributors return. Only a source
  // the run reads can clash, so an Extension may still contribute evidence under a builtin name.
  assertUniqueContributors(
    [
      ...registry.runtimeEvidenceContributors,
      ...registry.sources.filter(
        ({ name }) =>
          options.sources &&
          Object.hasOwn(options.sources, name) &&
          options.sources[name] !== undefined,
      ),
    ],
    "Runtime Evidence",
  );
  const requestedSources = await validateEvidenceSources(registry.sources, options.sources);
  await applyProjectInventory(project, registry);
  const evidenceSources = await collectEvidenceSources(
    project,
    requestedSources,
    () => applyRuntimeEvidence(project, registry),
    options.fetch,
    options.evidenceSourceCliFlags,
  );
  const registeredRules = new Map(registry.rules.map((rule) => [rule.meta.id, rule]));
  const ruleConfigs = resolveRuleConfigs(registeredRules, config.rules);
  const activations = resolveRulePackActivations(registry.packs, project);
  const ruleOverrides = resolveRuleOverrides(config, registry, registeredRules);
  const selection = selectRules(
    registry,
    ruleConfigs,
    ruleOverrides,
    options,
    config,
    project,
    activations,
  );
  markSession(sessionBase, "project", started);

  started = performance.now();
  const cache = new DoctorCache(root, cacheDirectory(root, config), options.cache !== false);
  const sourceInventory = await selectSourceInventory(root, config, options, project, {
    memo: cache,
    testFiles: runsFileRules(options) && selection.rules.some(analyzesTestFiles),
  });
  if (sourceInventory.git?.status === "unavailable") {
    throw new GitChangeUnavailableError(sourceInventory.git);
  }
  const files = sourceInventory.files;
  markSession(sessionBase, "files", started);

  const helpers = createHelpers();
  const handlesByPath = new Map<string, SourceFileHandle>();
  const context = contextKey(project, config, options);
  const ruleReplacements = collectRuleReplacements(selection.rules);
  const ruleInputs = new RuleInputs(
    root,
    (path) => handlesByPath.get(path)?.text,
    cacheDirectory(root, config),
  );
  cache.bindInputs(ruleInputs, (path) => handlesByPath.get(path)?.hash);
  const session: ScanSession = {
    ...sessionBase,
    registry,
    project,
    evidenceSources,
    files,
    testFiles: sourceInventory.testFiles,
    hasGitIgnoredSources: sourceInventory.hasGitIgnoredSources,
    gitChanges: sourceInventory.git,
    scopedReport: Boolean(sourceInventory.git || options.affectedFiles),
    handles: [],
    testHandles: [],
    handlesByPath,
    sourceTexts: new Map(),
    facts: [],
    diagnostics: [],
    suppressedDiagnostics: [],
    cache,
    contextKey: context,
    ruleKeys: ruleKeys(registry, selection.rules, context, ruleReplacements),
    ruleInputs,
    helpers,
    enabledRules: selection.rules,
    coversConfiguredPresets: selection.coversConfiguredPresets,
    ruleScopes: selection.scopes,
    ruleReplacements,
    workspaceActivations: workspacePackageActivations(project, activations),
    rulePacks: registry.packs
      .map((pack) => ({
        name: pack.name,
        selected: selection.packs.has(pack),
        activatedBy: activations.get(pack) ?? [],
      }))
      .filter((pack) => pack.selected || pack.activatedBy.length),
    ruleConfigs,
    ruleOverrides,
    overrideOnlyRules: selection.overrideOnly,
    overrideMatches: new Map(),
    phases,
    ruleTimings: new Map(),
    fileRuleRuns: new Map(),
  };
  // Only opted-in Rules read test files, so a test file none of them runs on stays unparsed and
  // uncounted, the same as an excluded file.
  const testRules = selection.rules.filter(analyzesTestFiles);
  session.testFiles = session.testFiles.filter((file) =>
    testRules.some((rule) => runsRuleOnTestFile(session, rule, file)),
  );
  return session;
}

function runsRuleOnTestFile(session: ScanSession, rule: DoctorRule, file: ScanFileEntry): boolean {
  if (rule.meta.sourceKinds && !rule.meta.sourceKinds.includes(file.sourceKind)) return false;
  if (fileRuleConfig(session, rule.meta.id, file.path).enabled) return true;
  return rule.meta.reportScope === "project" && ruleInScope(session, rule.meta.id, file.path);
}

/** `--analyses` without `--rules` runs no file Rules. */
export function runsFileRules(options: DoctorRunOptions): boolean {
  return !options.analyses || Boolean(options.rules);
}

export function analyzesTestFiles(rule: DoctorRule): boolean {
  return (rule.meta.execution ?? "file") === "file" && rule.meta.includeTestFiles === true;
}

export function markSession(
  session: { options: DoctorRunOptions; timings: Record<string, number> },
  name: string,
  start: number,
): void {
  if (session.options.profile) session.timings[name] = Math.round(performance.now() - start);
}

export function recordRuleTiming(
  session: ScanSession,
  ruleId: string,
  started: number,
  files: number,
): void {
  const timing = session.ruleTimings.get(ruleId) ?? { ms: 0, files: 0 };
  timing.ms += performance.now() - started;
  timing.files += files;
  session.ruleTimings.set(ruleId, timing);
}

export async function runPhase(
  session: ScanSession,
  name: string,
  run: () => Promise<void> | void,
): Promise<void> {
  const started = performance.now();
  await run();
  session.phases[name] = Math.round(performance.now() - started);
}

export function persistScanCache(session: ScanSession): void {
  const { options } = session;
  // Scoped-report runs and Rule subset runs skip work, so they keep the results they did not touch.
  const subset = Boolean(options.rules) || Boolean(options.analyses) || session.scopedReport;
  session.cache.persist({
    files: session.files.length + session.testFiles.length,
    activeRuleKeys: subset
      ? new Set(
          session.scopedReport || (options.analyses && !options.rules)
            ? []
            : session.ruleKeys.values(),
        )
      : undefined,
  });
}

export function cacheDirectory(root: string, config?: DoctorConfig): string {
  return resolve(root, config?.cache?.dir ?? ".vite-doctor/cache");
}

export function cleanCache(root = process.cwd(), config?: DoctorConfig): void {
  cleanCacheDirectory(root, cacheDirectory(root, config));
}

export function cacheStatus(root = process.cwd(), config?: DoctorConfig): CacheStatus {
  return readCacheStatus(resolve(root), cacheDirectory(root, config));
}

function mergeDoctorConfig(defaults: DoctorConfig, config: DoctorConfig = {}): DoctorConfig {
  for (const overrides of [defaults.overrides, config.overrides]) {
    if (overrides !== undefined && !Array.isArray(overrides))
      throw doctorInternalDiagnostics.DOC0035({ reason: "`overrides` must be an array." });
  }
  return {
    ...defaults,
    ...config,
    cache: { ...defaults.cache, ...config.cache },
    rules: { ...defaults.rules, ...config.rules },
    overrides: [...(defaults.overrides ?? []), ...(config.overrides ?? [])],
    score: {
      ...defaults.score,
      ...config.score,
      weights: { ...defaults.score?.weights, ...config.score?.weights },
    },
  };
}

export function resolveProjectDoctorConfig(
  project: ProjectInfo,
  config?: DoctorConfig,
): DoctorConfig {
  const defaults =
    project.framework === "nuxt"
      ? mergeDoctorConfig(DEFAULT_CONFIG, { cache: { dir: ".nuxt/doctor/cache" } })
      : DEFAULT_CONFIG;
  return mergeDoctorConfig(mergeDoctorConfig(defaults, project.nuxt?.doctorConfig), config);
}

export async function resolveDoctorExtensions(
  inputs: readonly DoctorExtensionInput[],
): Promise<DoctorExtension[]> {
  return (await resolveExtensionRegistrations(inputs, [])).map(({ extension }) => extension);
}

export async function resolveExtensionRegistrations(
  inputs: readonly DoctorExtensionInput[],
  configInputs: readonly DoctorExtensionInput[],
) {
  const loaded = await Promise.all(
    [...configInputs, ...inputs].map(async (input, index) => {
      const fromConfig = index < configInputs.length;
      try {
        if (typeof input !== "function") return { extension: input, fromConfig };
        const value = await input();
        return { extension: "default" in value ? value.default : value, fromConfig };
      } catch (error) {
        throw attributePackError(error, fromConfig);
      }
    }),
  );
  const names = new Set<string>();
  return loaded.filter(({ extension }) => {
    if (names.has(extension.name)) return false;
    names.add(extension.name);
    return true;
  });
}

function attributePackError(error: unknown, fromConfig: boolean): unknown {
  return fromConfig && error instanceof RemovedRuntimeEvidenceActivationError
    ? new RemovedRuntimeEvidenceActivationError(error.message, true, { cause: error })
    : error;
}

export async function collectRulePacks(
  inputs: readonly DoctorExtensionInput[],
  configInputs: readonly DoctorExtensionInput[] = [],
): Promise<RuleRegistry> {
  const extensions = await resolveExtensionRegistrations(inputs, configInputs);
  const registeredPacks: Array<{ pack: RulePack; fromConfig: boolean }> = [];
  const inventoryContributors: ProjectInventoryContributor[] = [];
  const runtimeEvidenceContributors: RuntimeEvidenceContributor[] = [];
  for (const { extension, fromConfig } of extensions) {
    try {
      await extension.setup?.({
        registerRulePack(pack) {
          registeredPacks.push({ pack, fromConfig });
        },
        registerProjectInventoryContributor(contributor) {
          inventoryContributors.push({
            name: contributor.name,
            contribute: contributor.contribute.bind(contributor),
          });
        },
        registerRuntimeEvidenceContributor(contributor) {
          runtimeEvidenceContributors.push({
            name: contributor.name,
            contribute: contributor.contribute.bind(contributor),
          });
        },
      });
    } catch (error) {
      throw attributePackError(error, fromConfig);
    }
  }
  const packs = [
    ...extensions.flatMap(({ extension, fromConfig }) =>
      (extension.rulePacks ?? []).map((pack) => ({ pack, fromConfig })),
    ),
    ...registeredPacks,
  ].map(({ pack, fromConfig }) => {
    try {
      return defineRulePack(pack);
    } catch (error) {
      throw attributePackError(error, fromConfig);
    }
  });
  const names = new Set<string>();
  const codes = new Set<string>();
  for (const pack of packs) {
    if (names.has(pack.name)) throw doctorInternalDiagnostics.DOC0023({ pack: pack.name });
    names.add(pack.name);
    for (const code of Object.keys(pack.diagnostics?.docsByCode ?? {})) {
      if (codes.has(code)) throw doctorInternalDiagnostics.DOC0012({ code });
      codes.add(code);
    }
  }
  assertUniqueContributors(inventoryContributors, "Project Inventory");
  const sources = extensions.flatMap(({ extension }) => extension.sources ?? []);
  assertEvidenceSourceNames(sources);
  assertUniqueContributors(sources, "Runtime Evidence");
  assertUniqueContributors(runtimeEvidenceContributors, "Runtime Evidence");
  return {
    packs,
    rules: packs.flatMap((pack) => pack.rules),
    inventoryContributors,
    runtimeEvidenceContributors,
    sources,
  };
}

function assertUniqueContributors(
  contributors: Array<{ name: string }>,
  kind: "Project Inventory" | "Runtime Evidence",
): void {
  const names = new Set<string>();
  for (const contributor of contributors) {
    if (names.has(contributor.name)) {
      throw doctorInternalDiagnostics.DOC0026({ kind, name: contributor.name });
    }
    names.add(contributor.name);
  }
}

async function applyProjectInventory(project: ProjectInfo, registry: RuleRegistry): Promise<void> {
  for (const contributor of registry.inventoryContributors) {
    const contribution = await contributor.contribute(project);
    project.inventory = { ...project.inventory, [contributor.name]: contribution };
  }
}

async function applyRuntimeEvidence(project: ProjectInfo, registry: RuleRegistry): Promise<void> {
  for (const contributor of registry.runtimeEvidenceContributors) {
    const contribution = await contributor.contribute(project);
    project.runtimeEvidence = { ...project.runtimeEvidence, [contributor.name]: contribution };
  }
}

/** The top-level config of a Rule, before overrides. */
export function topLevelRuleConfig(session: ScanSession, ruleId: string): ResolvedRuleConfig {
  return resolvedConfig(session.ruleConfigs, ruleId);
}

const RULE_OFF: ResolvedRuleConfig = { enabled: false };

/**
 * The config of a Rule for one file: the top-level config, then each override whose `files`
 * match, in order, within the Rule's workspace Activation scope.
 */
export function fileRuleConfig(
  session: ScanSession,
  ruleId: string,
  file: string,
): ResolvedRuleConfig {
  const config = configuredFileRule(session, ruleId, file);
  if (config.enabled && hasFileRuleReplacement(session, ruleId, file))
    return { ...config, enabled: false };
  return config;
}

export function hasFileRuleReplacement(
  session: ScanSession,
  ruleId: string,
  file: string,
): boolean {
  return (
    session.ruleReplacements
      .get(ruleId)
      ?.some((replacement) => configuredFileRule(session, replacement, file).enabled) ?? false
  );
}

function configuredFileRule(
  session: ScanSession,
  ruleId: string,
  file: string,
): ResolvedRuleConfig {
  if (!ruleInScope(session, ruleId, file)) return RULE_OFF;
  let config = resolvedConfig(session.ruleConfigs, ruleId);
  if (!session.ruleOverrides.length) return config;
  let selected = !session.overrideOnlyRules.has(ruleId);
  for (const override of matchingOverrides(session, file)) {
    if (override.selects.has(ruleId)) {
      selected = true;
      if (!config.enabled) config = { ...config, enabled: true };
    }
    const entry = override.rules.get(ruleId);
    if (!entry) continue;
    if (entry.enabled) selected = true;
    // Changing severity or turning off reports does not replace analysis options.
    config =
      entry.options === undefined && config.options !== undefined
        ? { ...entry, options: config.options }
        : entry;
  }
  return selected ? config : RULE_OFF;
}

export function ruleInScope(session: ScanSession, ruleId: string, file: string): boolean {
  const scope = session.ruleScopes.get(ruleId);
  return (
    !scope ||
    scope.has(
      owningWorkspacePackage(
        projectWorkspacePackages(session.project),
        relative(session.root, resolve(session.root, file)),
      ),
    )
  );
}

function matchingOverrides(session: ScanSession, file: string): ResolvedRuleOverride[] {
  const path = relative(session.root, resolve(session.root, file));
  let matched = session.overrideMatches.get(path);
  if (!matched) {
    matched = session.ruleOverrides.filter((override) =>
      override.files.some((pattern) => matchesGlob(path, pattern)),
    );
    session.overrideMatches.set(path, matched);
  }
  return matched;
}

/**
 * Rule results depend on the whole Project Inventory and Rule config, overrides included, so any
 * change to them invalidates every result.
 */
export function contextKey(
  project: ProjectInfo,
  config: DoctorConfig,
  options: DoctorRunOptions,
): string {
  try {
    return sha256(
      JSON.stringify(
        {
          project,
          rules: config.rules ?? {},
          overrides: config.overrides ?? [],
          extends: options.extends ?? config.extends,
        },
        (_key, value: unknown) =>
          value instanceof Map ? [...value] : value instanceof Set ? [...value] : value,
      ),
    );
  } catch {
    // Inventory Doctor cannot serialize cannot prove a cached result still applies.
    return randomUUID();
  }
}

export function ruleKeys(
  registry: RuleRegistry,
  rules: readonly DoctorRule[],
  context: string,
  replacements: ScanSession["ruleReplacements"],
): Map<DoctorRule, string> {
  const packs = new Map<DoctorRule, RulePack>();
  for (const pack of registry.packs) for (const rule of pack.rules) packs.set(rule, pack);
  return new Map(
    rules.map((rule) => {
      const pack = packs.get(rule);
      return [
        rule,
        sha256(
          [
            context,
            JSON.stringify(rule.meta),
            pack?.name ?? "",
            pack?.version ?? "",
            rule.create.toString(),
            ...(replacements.get(rule.meta.id) ?? []),
          ].join("\0"),
        ).slice(0, 32),
      ];
    }),
  );
}
