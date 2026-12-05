import type { Diagnostic as NosticsDiagnostic } from "nostics";
import { assertExtensionDiagnosticCode, type DoctorDiagnosticRegistry } from "./diagnostics.js";
import { doctorInternalDiagnostics } from "./internal-diagnostic-handles.js";
export { RESERVED_DIAGNOSTIC_CODE_PREFIXES } from "./diagnostic-constants.js";
import type {
  NuxtProjectInfo,
  ProjectInfo,
  RulePackActivation,
  WorkspacePackageActivation,
} from "./project-info.js";
import type {
  ComponentUsageGraph,
  ExportFact,
  FileFacts,
  ImportGraph,
  ImportGraphEdge,
} from "./file-facts.js";
import type {
  ScriptAstNode,
  ScriptProgram,
  ScriptVisitor,
  SfcHandle,
  TemplateElementNode,
  TemplateExpressionNode,
  TemplateRootNode,
  TemplateVisitor,
} from "./syntax-types.js";
export type * from "./project-info.js";
export type * from "./file-facts.js";
export type * from "./syntax-types.js";

export type DoctorSeverity = "blocker" | "error" | "warn" | "info";
export type DoctorReportFormat = "text" | "json" | "sarif" | "agent";
export type DoctorRuleConfig = "off" | DoctorSeverity | [DoctorSeverity, unknown];
/**
 * Rule config for the files that match `files`. Overrides apply in order after the top-level
 * config, so a later matching override wins.
 */
export interface DoctorConfigOverride {
  /** Globs relative to the Doctor root, matched like `include` and `exclude`. */
  files: string[];
  /** `pack/preset` entries whose Rules also run on the matched files. */
  extends?: string[];
  rules?: Record<string, DoctorRuleConfig>;
}
/**
 * `"auto"` selects the Recommended Preset of every activated Rule Pack, `"strict"` its Strict
 * Preset (or the Recommended Preset when it has none). A list names `pack/preset` entries and can
 * include `"auto"` or `"strict"`.
 */
export type DoctorExtends = "auto" | "strict" | string[];
export interface DoctorSerializableConfig {
  extends?: DoctorExtends;
  include?: string[];
  exclude?: string[];
  rules?: Record<string, DoctorRuleConfig>;
  overrides?: DoctorConfigOverride[];
  suppressions?: Array<{ ruleId?: string; fingerprint?: string; file?: string; reason: string }>;
  cache?: { dir?: string; strategy?: "content-hash" };
  score?: { weights?: Partial<Record<"blocker" | "error" | "warn" | "info", number>> };
}
export type FixSafety = "safe" | "unsafe" | "suggestion" | "structural-review";
export type DoctorFramework = "vue" | "nuxt" | "vite" | "nitro";
export type ProjectLanguage = "typescript" | "javascript";
export type RuntimePackageName = "nuxt" | "nitro" | "h3" | "vue";
export type ApplicabilityState = "active" | "inactive" | "unknown";
type ExecutionKind = "file" | "manifest" | "workspace" | "graph" | "duplication" | "health";
type RuleCost = "tiny" | "small" | "medium" | "large" | "xlarge";
type CacheScope = "none" | "file-text" | "sfc-block" | "workspace-graph" | "run";
type Determinism = "deterministic" | "env-dependent" | "runtime-dependent";
type EvidenceKind =
  | "facts"
  | "ast"
  | "graph"
  | "types"
  | "manifest"
  | "coverage"
  | "git"
  | "runtime";
export type Confidence =
  | "proven"
  | "type-backed"
  | "manifest-backed"
  | "runtime-backed"
  | "heuristic-high"
  | "heuristic-medium"
  | "heuristic-low";

export interface SourceRange {
  start: number;
  end: number;
  line: number;
  column: number;
}

export interface FixEdit {
  range: { start: number; end: number };
  text: string;
}

interface Fix {
  kind: FixSafety;
  message?: string;
  edits: FixEdit[];
}

export interface Diagnostic {
  diagnostic: NosticsDiagnostic;
  code: string;
  why: string;
  docs?: string;
  sources?: string[];
  ruleId: string;
  severity: DoctorSeverity;
  category: string;
  message: string;
  file: string;
  range?: SourceRange;
  suggestion?: string;
  fix?: Fix | null;
  related?: Array<{ file: string; range?: SourceRange; message: string }>;
  tags?: string[];
  fingerprint?: string;
  /** Distinguishes findings with identical text and source locations. */
  instanceKey?: string;
  suppressed?: boolean;
  suppressionReason?: string;
  confidence?: Confidence;
  evidence?: DiagnosticEvidence[];
  /**
   * Plain JSON the Rule attaches for agents, such as the MCP tool behind the message. The Rule owns its shape and its Diagnostic Code docs describe it. Reports emit it
   * as is, and the cache stores it as JSON. `ctx.report` validates and copies the payload.
   */
  data?: Record<string, unknown>;
  /**
   * What the Diagnostic is about when it has no source location. Reports show it in place of the
   * project root.
   */
  subject?: string;
  /** The Rule's one-line summary of this Diagnostic, shown on its row in a Progressive Report. */
  brief?: string;
  /**
   * Where Doctor saw the problem, as opposed to `file` and `range`, which say where to fix it.
   * Without it, Doctor found the problem in the source at `file`.
   */
  origin?: DiagnosticOrigin;
  fixGroupId?: string;
  analysisPhase?: ExecutionKind;
  cacheHit?: boolean;
}

/**
 * Where a Diagnostic came from. A live target, such as a deployed MCP server, can show a problem
 * the source no longer has, so the remedy depends on both.
 */
export interface DiagnosticOrigin {
  /**
   * What the source shows: `found` when the matched definition has the problem, `passes` when
   * it doesn't (without inferring why the live target differs), `not-checked` when the source
   * wasn't checked or couldn't establish the answer, and `no-definition` when no unique
   * definition was matched.
   */
  code: "found" | "passes" | "not-checked" | "no-definition";
  /** The live targets that showed the problem during this Doctor Run. */
  live?: DiagnosticLiveOrigin[];
}

interface DiagnosticLiveOrigin {
  /** What read the target, such as `mcp`. */
  source: string;
  /** The target as reports show it, without credentials, such as `https://nuxt.com`. */
  target: string;
}

export interface DiagnosticEvidence {
  kind: EvidenceKind;
  summary: string;
  file?: string;
  range?: SourceRange;
  relatedId?: string;
}

export interface RuleMeta {
  id: string;
  title: string;
  description?: string;
  why?: string;
  recommendedReplacement?: string;
  examples?: RuleExample[];
  category: string;
  severity: DoctorSeverity;
  /**
   * How far the Rule's Diagnostics can be trusted, from the evidence it actually reads: `proven`
   * for syntax facts, `type-backed`, `manifest-backed`, or `runtime-backed` when that evidence
   * decides the finding, a heuristic level otherwise. `ctx.report` can override it per Diagnostic.
   * Without either, Diagnostics carry no confidence.
   */
  confidence?: Confidence;
  fixable?: FixSafety | false;
  docsUrl?: string;
  diagnosticCodes?: string[];
  /**
   * Ids of Rules from other Rule Packs that this Rule replaces where it is selected and enabled,
   * after workspace Activation and file overrides. Unknown ids are ignored.
   */
  supersedes?: string[];
  version?: string;
  requiresContext?: Array<"manifest" | "cross-file" | "template" | "script">;
  frameworkVersions?: {
    vue?: string;
    nuxt?: string;
  };
  applicability?: {
    runtimes?: Partial<Record<RuntimePackageName, string>>;
    nuxtCompatibility?: string;
    includePrerelease?: boolean;
  };
  aiGeneratedCodeRisk?: "low" | "medium" | "high";
  requires?: {
    sfc?: boolean;
    template?: boolean;
    script?: boolean;
    vue?: boolean;
    nitro?: boolean;
    nuxt?: boolean;
    crossFile?: boolean;
  };
  supports?: {
    vue?: string;
    nuxt?: string;
    node?: string;
  };
  /**
   * Skips a file Rule, including `create()`, on files that cannot match. The Rule runs when the
   * file has any listed signal, so list every entry point the Rule reports from.
   */
  prefilter?: RulePrefilter;
  /**
   * Where a file Rule's Diagnostics can land. `"file"` (the default) means only the file being
   * analyzed, `file` and `related` locations included, and Doctor enforces it. `"project"` lets
   * the Rule report on any file. Manifest and workspace Rules are always project-scoped.
   */
  reportScope?: "file" | "project";
  /**
   * Which files an activated Rule Pack runs this Rule on. `"package"` (the default) means the
   * files of the workspace packages that activate the pack. `"workspace"` means every workspace
   * package once any of them activates it, for Rules about integration code, such as a Vite
   * plugin that registers Nitro handlers, which lives outside the packages that run the framework.
   */
  activationScope?: "package" | "workspace";
  /**
   * Also runs this file Rule on authored test code: files in `test`, `tests`, `__tests__`, and
   * `test-utils` directories, and `*.test.*` or `*.spec.*` files. Doctor excludes them for every
   * other Rule and analysis. Fixtures, snapshots, type tests, and paths the user excluded stay
   * excluded. Ignored by manifest and workspace Rules.
   */
  includeTestFiles?: boolean;
  sourceKinds?: Array<"app" | "layer" | "module">;
  execution?: ExecutionKind;
  cost?: RuleCost;
  cacheScope?: CacheScope;
  determinism?: Determinism;
  parallelSafe?: boolean;
  producesEvidence?: EvidenceKind[];
  consumesEvidence?: EvidenceKind[];
}

export interface RulePrefilter {
  /** Callee names as in `FileFacts.calls`, such as `useFetch` or `Math.random`. */
  calls?: readonly string[];
  /** Import sources as in `FileFacts.imports`, such as `h3`. */
  imports?: readonly string[];
  /** Names the file text could spell, escape sequences included, for aliases and non-call uses. */
  names?: readonly string[];
}

/** Project Inventory derived from the Doctor Run's source files. */
interface RuleInventory {
  /** Available to workspace and manifest Rules, and to uncached file Rules with cross-file context. */
  componentUsage(): Promise<ComponentUsageGraph>;
  /** Also available to uncached file Rules that require cross-file context. */
  importGraph(): Promise<ImportGraph>;
  /** Authored files selected by the run. Uncached cross-file Rules may request HTML paths. */
  sourcePaths(kind?: "html"): Promise<readonly string[]>;
}

export interface GraphEdge {
  from: number;
  to?: number;
  specifier?: string;
  autoImportBundle?: ImportGraphEdge["autoImportBundle"];
  kind:
    | "import"
    | "type-import"
    | "dynamic-import"
    | "export"
    | "re-export"
    | "type-re-export"
    | "auto-import"
    | "virtual-root";
}

export interface VirtualRootNode {
  id: string;
  file?: string;
  fileId?: number;
  kind:
    | "package"
    | "nuxt-page"
    | "nuxt-plugin"
    | "nuxt-server"
    | "nuxt-component"
    | "nuxt-auto-import"
    | "nuxt-layer"
    | "nuxt-module"
    | "config";
  evidence: string;
}

export interface WorkspaceGraph {
  files: Map<number, FileFacts>;
  fileIdsByPath: Map<string, number>;
  importEdges: GraphEdge[];
  exportEdges: GraphEdge[];
  virtualRoots: VirtualRootNode[];
  reverseIndex: {
    importersByFile: Map<number, number[]>;
    refsByExport: Map<string, Array<{ fileId: number; range?: SourceRange }>>;
    exportsByName: Map<string, ExportFact[]>;
  };
  sccs: number[][];
}

export interface RuleCache {
  get<T = unknown>(key: string): T | undefined;
  set<T = unknown>(key: string, value: T): void;
}

export interface RuleFileStat {
  isFile(): boolean;
  isDirectory(): boolean;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface RuleDirEntry {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/**
 * Read-only file access for Rules. Relative paths resolve from the project root, and missing or
 * unreadable paths return `undefined` instead of throwing.
 */
export interface RuleFileSystem {
  readText(path: string): string | undefined;
  /** Parsed JSON, or `undefined` when the file is missing or is not valid JSON. Validate it before use. */
  readJson(path: string): unknown;
  exists(path: string): boolean;
  /** Follows symbolic links, like `fs.statSync`. */
  stat(path: string): RuleFileStat | undefined;
  readDir(path: string): RuleDirEntry[] | undefined;
  /** Paths relative to `path`, breadth-first, like `fs.readdirSync(path, { recursive: true })`. */
  readDirRecursive(path: string): string[] | undefined;
  realpath(path: string): string | undefined;
  /** Absolute paths matching a glob pattern, like `fs.globSync`. `cwd` defaults to the project root. */
  glob(pattern: string, options?: { cwd?: string; exclude?: readonly string[] }): string[];
}

export interface DoctorHelpers {
  rangeFromOffsets(file: string, source: string, start: number, end?: number): SourceRange;
  isInSetupLikeContext(node: unknown): boolean;
  isClientOnlyExecutionContext(
    node: unknown,
    source: string,
    options?:
      | NuxtProjectInfo
      | {
          nuxt?: NuxtProjectInfo;
          vueSfc?: boolean;
          initialRender?: boolean;
          emptyOnServer?: (node: unknown, initialRender?: boolean) => boolean;
        },
  ): boolean;
  isTypeOnlyContext(node: unknown): boolean;
  /**
   * Whether the identifier names a binding declared in an enclosing scope (parameter, variable,
   * function, class, import, destructured name, catch parameter) instead of a global.
   */
  hasLocalBinding(node: unknown): boolean;
  isTypeofOperand(node: unknown): boolean;
  getNodeName(node: unknown): string | null;
  getCalleeName(node: unknown): string | null;
  isCall(node: unknown, name?: string): boolean;
  report(
    ctx: RuleContext,
    node: unknown,
    diagnostic: NosticsDiagnostic,
    metadata: DoctorDiagnosticMetadata & {
      file?: string;
      range?: SourceRange;
    },
  ): void;
  /** Whether the element has `v-<name>`, or `v-<name>:<argument>` with a static argument. */
  hasVueDirective(element: TemplateElementNode, name: string, argument?: string): boolean;
  /** Whether the element has a static attribute such as `alt` or `alt="..."`. */
  hasVueAttribute(element: TemplateElementNode, name: string): boolean;
  getStaticVueAttributeValue(element: TemplateElementNode, name: string): string | null;
  /**
   * Parses a template expression with oxc on first use. Node offsets are SFC offsets and the
   * result is shared by every Rule. Returns `null` for static or invalid expressions and for
   * values that are not one expression: a whole `v-for` (parse `forParseResult.source` instead),
   * `v-slot` parameters, or a `v-on` handler with several statements.
   */
  parseTemplateExpression(expression: TemplateExpressionNode): ScriptAstNode | null;
  isNuxtServerFile(relativePath: string): boolean;
  isLikelyEventHandler(text: string, offset: number): boolean;
}

type DoctorDiagnosticMetadata = Omit<
  Diagnostic,
  "diagnostic" | "code" | "why" | "docs" | "sources" | "message" | "file" | "range" | "data"
> & {
  file?: string;
  range?: SourceRange;
  /** Plain JSON; `ctx.report` rejects anything else at runtime. Interfaces need no index signature. */
  data?: object;
};

export interface SourceFileHandle {
  path: string;
  relativePath: string;
  sourceKind: "app" | "layer" | "module";
  moduleName?: string;
  text: string;
  hash: string;
  isVueSfc: boolean;
  scriptAst?: ScriptProgram | null;
  templateAst?: TemplateRootNode | null;
  sfc?: SfcHandle;
  project: ProjectInfo;
  facts?: FileFacts;
  matches(pattern: string): boolean;
  inAppDir(dir: string): boolean;
  isModuleSource(): boolean;
}

/** `ruleId`, `severity`, and `category` default to the reporting Rule's meta. */
export type RuleReportMetadata = Omit<
  DoctorDiagnosticMetadata,
  "ruleId" | "severity" | "category"
> &
  Partial<Pick<DoctorDiagnosticMetadata, "ruleId" | "severity" | "category">> & {
    /** A workspace-rule finding with no source owner; anchored at the project root. */
    projectLevel?: boolean;
  };

export interface RuleContext {
  project: ProjectInfo;
  file: SourceFileHandle;
  sfc?: SfcHandle;
  severity: DoctorSeverity;
  options: unknown;
  report(diagnostic: NosticsDiagnostic, metadata?: RuleReportMetadata): void;
  /** The only file system a Rule may read. Doctor records every read as a Rule input. */
  fs: RuleFileSystem;
  /** Run-scoped memory shared by all Rules. Entries carry the Rule inputs read to compute them. */
  cache: RuleCache;
  /** Project Inventory derived from the run's source files. Results that read it are not cached. */
  inventory: RuleInventory;
  helpers: DoctorHelpers;
  range(nodeOrStart: unknown, end?: number): SourceRange | undefined;
}

interface RuleExample {
  title?: string;
  language?: string;
  invalid?: string;
  valid?: string;
}

/**
 * File rules share read-only ASTs. For each file, all create() calls finish in enabled-rule
 * order, then all SFC hooks finish in that order. Script nodes (DFS, enter then exit), then
 * template nodes (DFS, enter then exit), dispatch to visitors in rule order per node. Script
 * parents are fully linked before script dispatch. Traversal is snapshotted; AST mutation is
 * unsupported. Cross-rule state must not depend on another rule completing its traversal first.
 */
export interface RuleLifecycleHooks {
  onWorkspaceStart?(): void | Promise<void>;
  onProjectStart?(project: ProjectInfo): void | Promise<void>;
  SFC?(sfc: SfcHandle): void | Promise<void>;
  NuxtManifest?(manifest: NuxtProjectInfo): void;
  onProjectEnd?(project: ProjectInfo): void | Promise<void>;
  onWorkspaceEnd?(): void | Promise<void>;
}

export type RuleVisitor = RuleLifecycleHooks &
  ScriptVisitor & {
    /** Visitors for the Vue SFC `<template>`, keyed by compiler-dom node kind. */
    template?: TemplateVisitor;
  };

export interface DoctorRule {
  meta: RuleMeta;
  /** Validate an explicit rule configuration before selecting or scanning files. */
  validateOptions?(options: unknown): void;
  create(ctx: RuleContext): RuleVisitor | void | Promise<RuleVisitor | void>;
}

export interface RulePack {
  name: string;
  version: string;
  rules: DoctorRule[];
  /** Diagnostic Codes owned by this Rule Pack, created with `defineDoctorDiagnostics`. */
  diagnostics?: Pick<DoctorDiagnosticRegistry, "codesByRuleIdAll" | "docsByCode">;
  presets: { recommended: string[]; strict?: string[] } & Record<string, string[] | undefined>;
  activation?:
    | false
    | {
        frameworks?: DoctorFramework[];
        languages?: ProjectLanguage[];
        packages?: string[];
        modules?: string[];
        /**
         * Runtimes a workspace package must run: declared in its package.json, or provided by its
         * framework, as Nitro and Nuxt provide `h3`.
         */
        runtimes?: RuntimePackageName[];
        nuxt?: string;
      };
}

/**
 * How much of the analyzed code a count read. `partial` means a file the count reads did not
 * parse. `none` means the run did not read what the count needs, and its `value` is `null`.
 */
export type MetricCoverage = "complete" | "partial" | "none";

/** A raw count, with the scope mode and evidence coverage of the run that measured it. */
export interface Metric {
  value: number | null;
  scope: DoctorRunResult["scope"]["mode"];
  coverage: MetricCoverage;
  /** Where the longest function starts. */
  at?: { path: string; line: number; name: string };
}

export interface PackageMetrics {
  /** Path relative to the Doctor Run root; `.` is the workspace root. */
  root: string;
  name?: string;
  /** Source files the package's counts read. */
  files: number;
  any: Metric;
  anyAliasUses: Metric;
  assertions: Metric;
  nonNull: Metric;
  constantCatches: Metric;
  cloneCopies: Metric;
  moduleMocks: Metric;
  longestFunction: Metric;
}

export interface DoctorMetrics {
  packages: PackageMetrics[];
}

/** One count in a run, the same count in a saved report, and the limit the run gates it on. */
export interface ComparisonRow {
  kind: "code" | "metric";
  /** A Diagnostic Code or a metric name. */
  name: string;
  /** Path of the workspace package relative to the Doctor Run root; `.` is the workspace root. */
  package: string;
  value: number | null;
  /** `null` when the saved report did not count it. */
  previous: number | null;
  /** `null` when no configured limit applies to the count. */
  threshold: number | null;
}

/** A run set against a saved JSON report with the same preset, scope and evidence. */
export interface ReportComparison {
  /** The saved report as the caller named it. */
  against: string;
  rows: ComparisonRow[];
  /** Warnings against `--max-warnings`, the only configured limit. */
  warnings: { value: number; previous: number | null; threshold: number | null };
}

export interface DoctorRunResult {
  version: string;
  reportVersion?: 4;
  extends?: DoctorSerializableConfig["extends"];
  /** Digest of the Rule selection and filters that determine which Diagnostics are counted. */
  diagnosticSelection?: string;
  /** The workspace root's own framework. `workspacePackages` lists each package's framework. */
  framework: DoctorFramework;
  root: string;
  scope: {
    /**
     * `changed` reports changed lines from Git (`changed`, `since`); `affected` reports the
     * `affectedFiles` the caller passed. Both analyze the whole project.
     */
    mode: "all" | "changed" | "affected";
    base?: string | null;
    /**
     * Files analyzed, or in a scoped mode, files whose Diagnostics the run reports. Test files
     * count only when an enabled Rule with `meta.includeTestFiles` analyzed them.
     */
    files: number;
    deletedFiles?: number;
  };
  score: number;
  categoryScores: Record<string, number>;
  summary: {
    blocker: number;
    error: number;
    warn: number;
    info: number;
    fixable: number;
  };
  diagnostics: Diagnostic[];
  suppressedDiagnostics?: Diagnostic[];
  /** `meta.title` of each Rule that reported a Diagnostic, keyed by Rule ID. */
  ruleTitles?: Record<string, string>;
  fixes?: {
    files: number;
    edits: number;
    skipped: number;
  };
  timings?: Record<string, number>;
  phases?: Record<string, number>;
  ruleTimings?: Array<{ rule: string; ms: number; files: number }>;
  workspacePackages?: WorkspacePackageActivation[];
  /** Raw counts per workspace package, comparable between runs with the same scope and evidence. */
  metrics?: DoctorMetrics;
  /** Set by `--compare`, and only after the run. */
  comparison?: ReportComparison;
  rulePacks?: RulePackActivation[];
  /** Evidence Sources the run read because it was given an input for them. */
  evidenceSources?: EvidenceSourceRun[];
  graph?: {
    files: number;
    importEdges: number;
    exportEdges: number;
    virtualRoots: number;
    cycles: number;
  };
  project: ProjectInfo;
}

export interface DoctorExtension {
  /** Stable identity. A Doctor Run registers each name once; the first registration wins. */
  name: string;
  version?: string;
  rulePacks?: RulePack[];
  /**
   * Evidence Sources the Extension reads when a Doctor Run passes them an input. They are data,
   * not `setup` registrations, so the CLI can derive their flags without running Extension code.
   */
  sources?: EvidenceSource[];
  setup?(api: DoctorExtensionApi): void | Promise<void>;
}

/**
 * Evidence a Doctor Run reads from outside the source tree, such as a deployed server, only when
 * the run is given an input for it. Without an input Doctor never calls `collect`, so a run sends
 * no request it wasn't asked to send.
 */
export interface EvidenceSource<Input = unknown> {
  /**
   * Names the run input (`sources[name]`), the CLI flags (`--<name>-<option>`), the Runtime
   * Evidence entry Rules read, and the source of its evidence gaps.
   */
  name: string;
  /** What a target is, such as "MCP server". */
  label: string;
  /** CLI flags, keyed by option name in camelCase. */
  options?: Record<string, EvidenceSourceOption>;
  /** Builds the input from CLI flag values, keyed by option name. Throws on a value it can't use. */
  fromOptions?(values: Record<string, string[]>): Input;
  /** The flag values that pass this input again, for the rerun command in reports. */
  toOptions?(input: Input): Record<string, string[]>;
  /** Throws when the input can't be read. Doctor validates every input before it collects any. */
  validate?(input: Input): void | Promise<void>;
  collect(
    input: Input,
    context: EvidenceSourceContext,
  ): Promise<EvidenceSourceResult> | EvidenceSourceResult;
}

export interface EvidenceSourceOption {
  help: string;
  /** Placeholder in `--help`, such as `url`. */
  value?: string;
  repeatable?: boolean;
  /** Another option of the same source this one only applies with. */
  requires?: string;
  /**
   * The value can carry credentials. Reports show `<redacted>` in its place, or what the function
   * returns, such as a header name without its value.
   */
  secret?: boolean | ((value: string, redacted: string) => string);
}

export interface EvidenceSourceContext {
  project: ProjectInfo;
  /** The run's `fetch`, so tests and other runtimes can replace it. */
  fetch: typeof globalThis.fetch;
}

export interface EvidenceSourceResult {
  /** Stored as `project.runtimeEvidence[source.name]`. */
  evidence: Record<string, unknown>;
  /** What was read, as reports may show it: never a credential. */
  targets?: string[];
  /** Targets the source could not read. Each makes the report `incomplete`. */
  gaps?: Array<{ message: string; instanceKey?: string }>;
}

/** Live targets grouped by the name and display label of their source. */
interface LiveTargetGroup {
  name: string;
  label: string;
  targets: string[];
}

/** An Evidence Source a Doctor Run read. */
export interface EvidenceSourceRun extends LiveTargetGroup {
  /** CLI arguments that read the source again, with secret values redacted. */
  args: string[];
}

/** Loads a Doctor Extension only when a Doctor Run needs it. */
export type DoctorExtensionLoader = () =>
  | DoctorExtension
  | { default: DoctorExtension }
  | Promise<DoctorExtension | { default: DoctorExtension }>;

export type DoctorExtensionInput = DoctorExtension | DoctorExtensionLoader;

/**
 * Contract a host plugin exposes as `api.doctor` so Plugin Surfaces in the same host attach
 * its Doctor Extensions automatically.
 */
export interface DoctorPluginApi {
  extensions: DoctorExtensionInput[];
}

export interface DoctorExtensionApi {
  registerRulePack(pack: RulePack): void;
  registerProjectInventoryContributor(contributor: ProjectInventoryContributor): void;
  registerRuntimeEvidenceContributor(contributor: RuntimeEvidenceContributor): void;
}

export interface ProjectInventoryContributor {
  name: string;
  contribute(project: ProjectInfo): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface RuntimeEvidenceContributor {
  name: string;
  contribute(project: ProjectInfo): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export function createRule(rule: DoctorRule): DoctorRule {
  return rule;
}

export class RemovedRuntimeEvidenceActivationError extends Error {
  constructor(
    message: string,
    readonly fromConfig = false,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

// A Rule Pack written in plain JavaScript can leave out `presets`, pass `null`, or omit the
// preset the types require.
function hasRecommendedPreset(presets: Partial<RulePack["presets"]> | null | undefined): boolean {
  return Boolean(presets?.recommended?.length);
}

export function defineRulePack(pack: RulePack): RulePack {
  if (pack.activation && "runtimeEvidence" in pack.activation) {
    throw new RemovedRuntimeEvidenceActivationError(
      `Rule Pack "${pack.name}" uses the removed activation.runtimeEvidence hook. Use Project Inventory activation (such as packages or runtimes) or set activation: false and select a Preset explicitly. To check a running MCP server, run npx is-mcp-ok <url>.`,
    );
  }
  if (!hasRecommendedPreset(pack.presets)) {
    throw doctorInternalDiagnostics.DOC0015({ pack: pack.name });
  }
  for (const code of Object.keys(pack.diagnostics?.docsByCode ?? {})) {
    assertExtensionDiagnosticCode(code, `Rule Pack "${pack.name}"`);
  }
  return pack;
}

export function defineDoctorPluginApi(api: DoctorPluginApi): DoctorPluginApi {
  return api;
}

export function defineDoctorExtension(extension: DoctorExtension): DoctorExtension {
  const names = new Set<string>();
  for (const pack of extension.rulePacks ?? []) {
    defineRulePack(pack);
    if (names.has(pack.name)) throw doctorInternalDiagnostics.DOC0023({ pack: pack.name });
    names.add(pack.name);
  }
  return extension;
}
