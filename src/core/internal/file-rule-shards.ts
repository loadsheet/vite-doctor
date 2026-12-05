import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { DoctorConfig, DoctorRunOptions } from "../config.js";
import type {
  Diagnostic,
  DoctorExtension,
  DoctorExtensionInput,
  DoctorRule,
  ProjectInfo,
} from "../primitives.js";
import { DoctorCache, serializeDiagnostics, type StoredDiagnostic } from "./cache-store.js";
import { createHelpers } from "./doctor-helpers/index.js";
import { parseSourceFiles } from "./facts.js";
import { RuleInputs } from "./rule-inputs.js";
import { runFileRules } from "./rule-execution.js";
import {
  cacheDirectory,
  collectRulePacks,
  contextKey,
  ruleKeys,
  runsFileRules,
  type ResolvedRuleConfig,
  type ResolvedRuleOverride,
  type RuleTiming,
  type ScanSession,
} from "./scan-session.js";
import type { ScanFileEntry } from "./source-inventory.js";

/**
 * A cold Doctor Run spends most of its time in file Rules, one file after another. File Rules
 * that only read their own file can run in worker threads instead: each worker parses a shard of
 * the files and returns the Rule results the main thread would have cached, and the main thread
 * replays them like cache hits. Anything a worker cannot settle runs on the main thread as before.
 */

/** Below this many files, `auto` starts no workers: starting them costs more than they save. */
const MIN_FILES = 300;
const FILES_PER_WORKER = 150;
const MAX_WORKERS = 4;

const workerUrl = new URL("./file-rules-worker.mjs", import.meta.url);
const builtinRules = new WeakSet<DoctorRule>();
const builtinInventoryWriters = new Set([
  "nuxt/routing/no-global-middleware-redirect-loop",
  "nuxt/ssr/no-request-state-in-cached-page",
  "nuxthub/no-personalized-cached-handler",
  "vue/ssr/no-invalid-root-nesting",
]);

export function registerBuiltinFileRules(extensions: readonly DoctorExtension[]): void {
  for (const extension of extensions)
    for (const pack of extension.rulePacks ?? [])
      for (const rule of pack.rules) builtinRules.add(rule);
}

export interface FileRuleWorkerPlan {
  root: string;
  framework?: DoctorRunOptions["framework"];
  profile: boolean;
  project: ProjectInfo;
  config: DoctorConfig;
  extends: DoctorRunOptions["extends"];
  contextKey: string;
  /** Keys of the Rules the main thread offers to the workers. */
  ruleKeys: string[];
  ruleConfigs: Map<string, ResolvedRuleConfig>;
  ruleOverrides: ResolvedRuleOverride[];
  ruleScopes: Map<string, ReadonlySet<string>>;
  ruleReplacements: ScanSession["ruleReplacements"];
  overrideOnlyRules: ReadonlySet<string>;
  files: ScanFileEntry[];
  testFiles: ScanFileEntry[];
}

/** A Rule's result on one file, or `null` when the main thread has to compute it itself. */
type FileRuleWorkerResult = {
  diagnostics: StoredDiagnostic[];
  inputs: Array<[id: string, value: string]>;
} | null;

export interface FileRuleWorkerFile {
  path: string;
  hash: string;
  results: Record<string, FileRuleWorkerResult>;
}

export type FileRuleWorkerMessage =
  | { keys: string[] }
  | { files: FileRuleWorkerFile[]; ruleTimings: Array<[string, RuleTiming]> }
  | { error: string };

export interface FileRuleWorkers {
  count: number;
  /** Keys of the Rules the workers run; empty when they cannot run any. */
  keys: Promise<ReadonlySet<string>>;
  /** Results by file path. A file whose worker failed is missing. */
  results: Promise<Map<string, FileRuleWorkerFile>>;
  ruleTimings: Map<string, RuleTiming>;
  terminate(): void;
}

/**
 * Starts file Rule workers for a cold, full Doctor Run, or returns undefined when the run should
 * keep every file Rule on the main thread.
 */
export function startFileRuleWorkers(session: ScanSession): FileRuleWorkers | undefined {
  if (!runsFileRules(session.options) || session.scopedReport) return undefined;
  const files = [...session.files, ...session.testFiles];
  const count = workerCount(session.options.workers, files.length);
  if (count === 0 || !existsSync(fileURLToPath(workerUrl))) return undefined;
  const fileRules = session.enabledRules.filter(
    (rule) => (rule.meta.execution ?? "file") === "file",
  );
  const needsOriginalRuleOrder = fileRules.some((rule) => !builtinRules.has(rule));
  if (needsOriginalRuleOrder) return undefined;
  const keys = fileRules.flatMap((rule) => {
    const key = session.ruleKeys.get(rule);
    return key && offloadable(rule) ? [key] : [];
  });
  // A warm cache already holds these results, so workers would only parse files again.
  if (!keys.length || keys.some((key) => session.cache.hasRuleResults(key))) return undefined;

  const { extensions: _extensions, ...config } = session.config;
  const plan = {
    root: session.root,
    framework: session.options.framework,
    profile: Boolean(session.options.profile),
    project: session.project,
    config,
    extends: session.options.extends,
    contextKey: session.contextKey,
    ruleKeys: keys,
    ruleConfigs: session.ruleConfigs,
    ruleOverrides: session.ruleOverrides,
    ruleScopes: session.ruleScopes,
    ruleReplacements: session.ruleReplacements,
    overrideOnlyRules: session.overrideOnlyRules,
  } satisfies Omit<FileRuleWorkerPlan, "files" | "testFiles">;
  const shards = Array.from(
    { length: count },
    (): Pick<FileRuleWorkerPlan, "files" | "testFiles"> => ({
      files: [],
      testFiles: [],
    }),
  );
  session.files.forEach((file, index) => shards[index % count].files.push(file));
  session.testFiles.forEach((file, index) => shards[index % count].testFiles.push(file));

  const workers: Worker[] = [];
  try {
    for (const shard of shards)
      workers.push(new Worker(workerUrl, { workerData: { ...plan, ...shard } }));
  } catch {
    // The inventory or config holds something structured clone cannot copy.
    for (const worker of workers) void worker.terminate();
    return undefined;
  }

  const ruleTimings = new Map<string, RuleTiming>();
  const results = new Map<string, FileRuleWorkerFile>();
  const keysReady = Promise.withResolvers<ReadonlySet<string>>();
  const done = Promise.withResolvers<Map<string, FileRuleWorkerFile>>();
  let running = workers.length;
  const settle = () => {
    if (--running > 0) return;
    keysReady.resolve(new Set());
    done.resolve(results);
  };
  for (const worker of workers) {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      settle();
    };
    worker.on("message", (message: FileRuleWorkerMessage) => {
      if ("keys" in message) keysReady.resolve(new Set(message.keys));
      else if ("files" in message) {
        for (const file of message.files) results.set(file.path, file);
        for (const [id, timing] of message.ruleTimings) {
          const total = ruleTimings.get(id) ?? { ms: 0, files: 0 };
          total.ms += timing.ms;
          total.files += timing.files;
          ruleTimings.set(id, total);
        }
        finish();
      } else finish();
    });
    // A worker that fails leaves its files to the main thread.
    worker.on("error", finish);
    worker.on("exit", finish);
  }
  return {
    count,
    keys: keysReady.promise,
    results: done.promise,
    ruleTimings,
    terminate() {
      for (const worker of workers) void worker.terminate();
    },
  };
}

function workerCount(option: DoctorRunOptions["workers"], files: number): number {
  const env = process.env.VITE_DOCTOR_WORKERS?.trim();
  const requested = option ?? (env === "auto" ? "auto" : env ? Number(env) : undefined);
  if (typeof requested === "number" && Number.isInteger(requested) && requested > 0)
    return Math.min(requested, files);
  if (requested !== "auto" || files < MIN_FILES) return 0;
  const count = Math.min(
    MAX_WORKERS,
    availableParallelism() - 1,
    Math.floor(files / FILES_PER_WORKER),
  );
  return count >= 2 ? count : 0;
}

/**
 * A Rule a worker can run: its result depends only on the file it analyzes and the inputs it
 * reads, which is what makes it cacheable, and it reports only into that file.
 */
function offloadable(rule: DoctorRule): boolean {
  return (
    !builtinInventoryWriters.has(rule.meta.id) &&
    rule.meta.cacheScope !== "none" &&
    (rule.meta.determinism ?? "deterministic") === "deterministic" &&
    !rule.meta.requires?.crossFile &&
    rule.meta.reportScope !== "project"
  );
}

/**
 * Runs one shard in a worker. Only Rules whose key matches one the main thread offered run, so a
 * worker never stands in for a Rule implementation or a context the main thread does not have.
 */
export async function runFileRuleShard(
  plan: FileRuleWorkerPlan,
  extensions: readonly DoctorExtensionInput[],
  send: (message: FileRuleWorkerMessage) => void,
): Promise<void> {
  if (contextKey(plan.project, plan.config, { extends: plan.extends }) !== plan.contextKey)
    throw new Error("The Project Inventory changed on its way to the worker.");
  const registry = await collectRulePacks(extensions);
  const offered = new Set(plan.ruleKeys);
  const keys = ruleKeys(registry, registry.rules, plan.contextKey, plan.ruleReplacements);
  // ruleKeys keyed every Rule in registry.rules.
  const rules = registry.rules.filter((rule) => offered.has(keys.get(rule)!));
  send({ keys: rules.map((rule) => keys.get(rule)!) }); // keyed, as above

  const cache = new CapturingCache(plan.root);
  const handlesByPath: ScanSession["handlesByPath"] = new Map();
  const options = { root: plan.root, profile: plan.profile };
  const session: ScanSession = {
    root: plan.root,
    options,
    config: plan.config,
    registry,
    project: plan.project,
    files: plan.files,
    testFiles: plan.testFiles,
    unselectedTestFiles: [],
    scopedReport: false,
    handles: [],
    testHandles: [],
    handlesByPath,
    sourceTexts: new Map(),
    facts: [],
    diagnostics: [],
    suppressedDiagnostics: [],
    cache,
    contextKey: plan.contextKey,
    ruleKeys: keys,
    ruleInputs: new RuleInputs(
      plan.root,
      (path) => handlesByPath.get(path)?.text,
      cacheDirectory(plan.root, plan.config),
    ),
    helpers: createHelpers(),
    enabledRules: rules,
    coversConfiguredPresets: false,
    ruleScopes: plan.ruleScopes,
    ruleReplacements: plan.ruleReplacements,
    workspaceActivations: [],
    rulePacks: [],
    evidenceSources: [],
    ruleConfigs: plan.ruleConfigs,
    ruleOverrides: plan.ruleOverrides,
    overrideOnlyRules: plan.overrideOnlyRules,
    overrideMatches: new Map(),
    timings: {},
    phases: {},
    ruleTimings: new Map(),
    fileRuleRuns: new Map(),
  };
  cache.bindInputs(session.ruleInputs, () => undefined);
  await parseSourceFiles(session);
  await runFileRules(session);
  send({
    files: [...cache.results].map(([path, results]) => ({
      path,
      hash: handlesByPath.get(path)!.hash, // the cache records results only for parsed handles
      results: Object.fromEntries(results),
    })),
    ruleTimings: [...session.ruleTimings],
  });
}

/** A disabled cache that keeps the Rule results a worker computes, to send them back. */
class CapturingCache extends DoctorCache {
  readonly results = new Map<string, Map<string, FileRuleWorkerResult>>();

  constructor(root: string) {
    super(root, cacheDirectory(root), false);
  }

  override recordRuleResult(
    scope: string | undefined,
    ruleKey: string,
    diagnostics: readonly Diagnostic[],
    inputs: readonly string[],
  ): void {
    const stored = serializeDiagnostics(diagnostics);
    this.capture(
      scope,
      ruleKey,
      stored
        ? { diagnostics: stored, inputs: inputs.map((id) => [id, this.ruleInputValue(id)]) }
        : null,
    );
  }

  override recordUncacheable(scope?: string, ruleKey?: string): void {
    this.capture(scope, ruleKey, null);
  }

  private capture(
    scope: string | undefined,
    ruleKey: string | undefined,
    result: FileRuleWorkerResult,
  ) {
    if (scope === undefined || ruleKey === undefined) return;
    const results = this.results.get(scope) ?? new Map<string, FileRuleWorkerResult>();
    results.set(ruleKey, result);
    this.results.set(scope, results);
  }
}
