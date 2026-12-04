// Project, Nuxt manifest, workspace and runtime graph types. `primitives.ts` re-exports them.
import type {
  DoctorFramework,
  DoctorSerializableConfig,
  ProjectLanguage,
  RuntimePackageName,
} from "./primitives.js";

export interface AutoImportEntry {
  name: string;
  as?: string;
  from: string;
  kind: "nuxt" | "vue" | "module" | "app" | "layer";
  sourceLayer?: string;
  type?: boolean;
  priority?: number;
}

export interface NuxtProjectInfo {
  version: string;
  appDir: string;
  resolvedAppDir?: string;
  appRoots: string[];
  autoImportEnabled: boolean;
  autoImportHasResolver?: boolean;
  autoImportHasConfiguredResolver?: boolean;
  autoImportMayOverrideNuxtReady?: boolean;
  autoImportsAuthoritative: boolean;
  autoImports: Map<string, AutoImportEntry>;
  /** All resolved auto-import entries, including names shadowed in the lookup map. */
  autoImportEntries?: AutoImportEntry[];
  runtimeAutoImportEntries?: AutoImportEntry[];
  runtimeAutoImportHasResolver?: boolean;
  /**
   * Nitro's runtime auto-imports for server files, as Nitro resolved them. `entries` is unset when
   * the manifest does not record them, and `authoritative` is false when the manifest is stale.
   */
  nitroAutoImports?: {
    enabled: boolean;
    authoritative: boolean;
    entries?: AutoImportEntry[];
    scanDirs?: string[];
    plugins?: string[];
    taskHandlers?: string[];
    virtualPluginMounts?: NuxtDoctorManifest["nitroVirtualPluginMounts"];
    aliases?: Record<string, string>;
    customResolver?: boolean;
    installedPackageJsonPath?: string;
    scan?: NuxtDoctorManifest["nitroAutoImportScan"];
    transform?: NuxtDoctorManifest["nitroAutoImportTransform"];
  };
  components: Map<
    string,
    {
      name: string;
      file: string;
      mode?: "client" | "server" | "all";
      global?: true;
      sourceLayer?: string;
    }
  >;
  /** Resolved Nuxt component loader exclusions from a current manifest. */
  componentTransformExclude?: RegExp[];
  /** Whether Nuxt enables component lazy hydration. Null means unreadable, undefined means omitted. */
  lazyHydration?: boolean | null;
  /** Whether Nuxt uses the compiler component resolver. Null means unreadable, undefined means omitted. */
  compilerComponentResolution?: boolean | null;
  layers: Array<{
    name?: string;
    root: string;
    srcDir?: string;
    appMiddlewareDir?: string;
    serverDir?: string;
    sharedDir?: string;
    publicDir?: string;
    aliases?: Record<string, string>;
    compilerScan?: boolean;
    priority: number;
  }>;
  localLayerAliases?: boolean;
  /** Production-resolved `experimental.buildCache`; unset for development or old manifests. */
  productionBuildCache?: boolean;
  asyncContext?: boolean;
  /**
   * `experimental.granularCachedData` as the manifest resolved it or nuxt.config sets it
   * statically. Unset when nuxt.config leaves it to the default; `null` when Doctor cannot read it.
   */
  granularCachedData?: { enabled: boolean; source: "manifest" | "config" } | null;
  routeRules?: Record<string, unknown>;
  /** `false` when the Nuxt app disables server-side rendering. */
  ssr?: boolean;
  /** Whether the resolved config or statically known defaults enable SSR for hydration rules. */
  hydrationSsr?: boolean;
  /** Resolved or statically proven app-wide opt-out, not an inconclusive config read. */
  ssrDisabled?: boolean;
  runtimeConfig?: unknown;
  serverDirs: {
    api: string[];
    routes: string[];
    middleware: string[];
    plugins: string[];
  };
  doctorConfig?: DoctorSerializableConfig;
  manifestPath?: string;
  modules?: Array<{ name: string; version?: string; doctorPlugin?: string }>;
  installedModules?: string[];
  moduleSources?: NuxtModuleSource[];
  manifest?: {
    generatedAt?: string;
    compilerScan?: boolean;
    appRegistrationIgnore?: NuxtAppRegistrationIgnore;
    scannedComposableFiles?: string[];
    importsDirs: string[];
    pluginFiles: string[];
    serverAppEntryFiles?: string[];
    resolvedPlugins?: NuxtDoctorManifest["resolvedPlugins"];
    resolvedMiddleware?: NuxtDoctorManifest["resolvedMiddleware"];
    resolvedComponents?: NuxtDoctorManifest["resolvedComponents"];
    componentRegistrationStatus?: "current" | "stale";
    componentRegistrationModuleInputsCurrent?: boolean;
    hasServerPageIslands?: boolean;
    componentIslands?: NuxtDoctorManifest["componentIslands"];
    keyedComposables: NuxtKeyedComposable[];
    aliases: Record<string, string>;
    autoImportCommentsDisable?: string[];
    autoImportTransform?: {
      include: Array<{ source: string; flags: string }>;
      exclude: Array<{ source: string; flags: string }>;
    };
    appScanRoots: string[];
    sharedScanRoots: string[];
    cssFiles?: string[];
    hasManifest: boolean;
    isCurrent: boolean;
    serverHandlers?: NuxtDoctorManifest["serverHandlers"];
    resolvedServerHandlers?: NuxtDoctorManifest["serverHandlers"];
    serverDispatchCaptured?: boolean;
    nitroRegistrationResolutionIncomplete?: boolean;
    resolvedRouteRules?: Record<string, unknown>;
    inlineRouteRules?: boolean;
    routeRulePagesCurrent?: boolean;
    nitroPreset?: string;
    /** Set only when the manifest is current. */
    nitroStorage?: NuxtNitroStorage;
    resolvedApp?: NuxtDoctorManifest["resolvedApp"];
    resolvedAppCurrent?: Record<NuxtAppInventoryKind, boolean>;
    pages?: NuxtDoctorManifest["pages"];
    /** Route middleware Nuxt resolved, with absolute paths. Absent in manifests that predate it. */
    middleware?: NuxtResolvedMiddleware[];
    /** Page routes Nuxt resolved, with absolute files. Absent unless `scanPageMeta` is on. */
    routes?: NuxtResolvedRoute[];
    rootPageRouter?: boolean;
    /** Absolute router.options files Nuxt merges into the router. */
    routerOptionsFiles?: string[];
    routeDiscoveryCurrent?: boolean;
    clientOnlyRoutePages?: string[];
    prerenderRoutes?: string[];
    buildManifest?: {
      hasBuildManifest: boolean;
      chunks: Array<{ file?: string; src?: string; isEntry?: boolean; isDynamicEntry?: boolean }>;
    };
    evidence?: {
      routeGraph: boolean;
      buildManifest: boolean;
      prerenderRoutes: number;
      serverRoutes: number;
    };
  };
}

/** One route middleware from Nuxt's resolved app, global when Nuxt runs it on every navigation. */
export interface NuxtResolvedMiddleware {
  name: string;
  path: string;
  global: boolean;
}

/**
 * One page route record as Nuxt hands it to vue-router, with the full path vue-router matches.
 * `redirect` is the statically extracted value; `dynamic` lists route fields Nuxt reads at runtime.
 */
export interface NuxtResolvedRoute {
  path: string;
  /** Files of parent route records, even for children with absolute paths. */
  parentFiles?: string[];
  name?: string;
  file?: string;
  sourceHash?: string;
  redirect?: unknown;
  alias?: unknown;
  dynamic?: string[];
}

export interface NuxtModuleSource {
  module: string;
  root: string;
  packageDir?: string;
  include?: string[];
  exclude?: string[];
  runtimeDirs?: string[];
  appDirs?: string[];
}

export interface NuxtModuleDefinition {
  /** `package` is a publishable module package; `local` is auto-registered from an app `modules/` directory. */
  kind: "package" | "local";
  entry: string;
  /** Directory that owns module definition code, or the entry itself for single-file local modules. */
  root: string;
  runtimeDir?: string;
  /** The package root is also a Nuxt layer, so Nuxt transforms its files even inside node_modules. */
  layer?: boolean;
}

/**
 * A function Nuxt injects keys into. `source` is the absolute module file Nuxt resolved the
 * registration to; registrations without one match by name alone.
 */
export interface NuxtKeyedComposable {
  name: string;
  source?: string;
}

export type NuxtAppInventoryKind = "pages" | "layouts" | "mainComponent";

export interface NuxtAppInventoryInputs {
  directories: Array<{ directory: string; patterns: string[] }>;
  files: string[];
  ignore: {
    roots: string[];
    patterns: string[];
    options?: { ignorecase?: boolean; ignoreCase?: boolean; allowRelativePaths?: boolean };
  };
  signature: string;
}

export interface NuxtAppRegistrationDirectory {
  path: string;
  patterns: string[];
  ignore?: string[];
}

export interface NuxtAppRegistrationSnapshot {
  directories: Array<NuxtAppRegistrationDirectory & { entries: string[] }>;
  files: string[];
  moduleInputs?: NuxtAppInventoryInputs;
}

export interface NuxtAppRegistrationIgnore {
  patterns: string[];
  layerRoots: string[];
  options?: { ignorecase?: boolean; ignoreCase?: boolean; allowRelativePaths?: boolean };
  fileHash: string | null;
}

export interface NuxtNitroStorage {
  storage: string[];
  devStorage: string[];
  bundledStorage: string[];
  /** `.nuxtrc` and local module files when the manifest was written, relative to the root. */
  inputs: string[];
}

export interface NuxtDoctorManifest {
  scannedComposableFiles?: string[];
  autoRegisteredLayers?: string[];
  generatedAt?: string;
  nuxtConfigMtimeMs?: number;
  nuxtVersion: string;
  vueVersion: string;
  compatibilityVersion?: number;
  rootDir: string;
  srcDir: string;
  appDir: string;
  buildDir: string;
  compilerScan?: boolean;
  autoImportEnabled?: boolean;
  autoImportCommentsDisable?: string[];
  autoImportHasResolver?: boolean;
  autoImportTransform?: {
    include: Array<{ source: string; flags: string }>;
    exclude: Array<{ source: string; flags: string }>;
  };
  autoImports: unknown[];
  /** Runtime winners, separate from raw collision candidates in autoImports. */
  runtimeAutoImports?: unknown[];
  /** Unset when Nitro was not initialized, `false` when server auto-imports are off. */
  nitroAutoImportEnabled?: boolean;
  /** Nitro's resolved runtime auto-imports, with aliases resolved to paths. */
  nitroAutoImports?: unknown[];
  /** Resolved Nitro scan roots, separate from the server handler freshness inventory. */
  nitroScanDirs?: string[];
  nitroPlugins?: string[];
  nitroTaskHandlers?: string[];
  nitroRegistrationResolutionIncomplete?: boolean;
  /** Storage assessments for virtual registrations, keyed by exact Nitro plugin ID. */
  nitroVirtualPluginMounts?: Record<string, "no-mounts" | "unknown">;
  nitroAliases?: Record<string, string>;
  nitroAutoImportCustomResolver?: boolean;
  nitroAutoImportScan?: {
    version: string;
    dirs: Array<string | { glob: string; types?: boolean }>;
    options: { cwd: string; types?: boolean; filePatterns?: string[] };
    decisions?: Array<[file: string, included: boolean]>;
    fingerprint: string;
  };
  nitroAutoImportTransform?: {
    include: Array<{ glob: string } | { source: string; flags: string }>;
    exclude: Array<{ glob: string } | { source: string; flags: string }>;
    commentsDisable: string[];
  };
  components: unknown[];
  resolvedComponents?: Array<{
    name: string;
    file: string;
    mode: "client" | "server" | "all";
    global?: true;
  }>;
  hasServerPageIslands?: boolean;
  appRegistrationIgnore?: NuxtAppRegistrationIgnore;
  appRegistration?: Partial<
    Record<"components" | "pages" | "plugins" | "middleware", NuxtAppRegistrationSnapshot>
  >;
  componentIslands?: boolean | "auto";
  componentTransformExclude?: Array<{ source: string; flags: string }>;
  lazyHydration?: boolean;
  compilerComponentResolution?: boolean;
  layers: Array<{
    root: string;
    nuxtConfigMtimeMs?: number | null;
    srcDir?: string;
    appMiddlewareDir?: string;
    serverDir?: string;
    sharedDir?: string;
    publicDir?: string;
    aliases?: Record<string, string>;
    compilerScan?: boolean;
    name?: string;
    priority: number;
  }>;
  localLayerAliases?: boolean;
  productionBuildCache?: boolean;
  granularCachedData?: boolean;
  asyncContext?: boolean;
  aliases: Record<string, string>;
  routeRules: Record<string, unknown>;
  /** Nitro's resolved `routeRules`; unset when the manifest was written before Nitro started. */
  resolvedRouteRules?: Record<string, unknown>;
  /** Whether Nuxt can merge route rules from resolved pages. */
  inlineRouteRules?: boolean;
  routeRulePageMtimes?: Record<string, number | null>;
  routeRulePageInventory?: Record<string, string[]>;
  nitroPreset?: string;
  /**
   * Storage mount bases in Nitro's resolved options, after every module and layer ran. `storage`
   * holds Nitro 3's `kv`, which Nitro aliases to `storage`.
   */
  nitroStorage?: NuxtNitroStorage;
  ssr?: boolean;
  serverHandlers: Array<{
    route?: string;
    file: string;
    method?: string;
    middleware?: boolean;
    synthetic?: boolean;
  }>;
  resolvedServerHandlers?: NuxtDoctorManifest["serverHandlers"];
  /** Resolved handlers cover the active router, apart from rows marked synthetic. */
  serverDispatchCaptured?: boolean;
  serverInventory?: Record<string, string[]>;
  serverHandlerMtimes?: Record<string, number>;
  pages?: Array<{
    path?: string;
    fullPath?: string;
    file?: string;
    name?: string;
    mode?: "all" | "client" | "server";
    parentFile?: string | null;
  }>;
  resolvedApp?: {
    mainComponent?: string;
    layouts: Record<string, string>;
    pagesResolved?: boolean;
    inputs?: Partial<Record<NuxtAppInventoryKind, NuxtAppInventoryInputs>>;
  };
  middleware?: NuxtResolvedMiddleware[];
  routes?: NuxtResolvedRoute[];
  rootPageRouter?: boolean;
  routerOptionsFiles?: string[];
  routeDiscoveryInputs?: NuxtAppInventoryInputs;
  /** Pages Nuxt stubs out of the server route table because of route rules. */
  clientOnlyRoutePages?: string[];
  clientOnlyRouteInputs?: { configHash: string; modulesDir: string; extensions: string[] };
  prerenderRoutes?: string[];
  buildManifest?: {
    hasBuildManifest: boolean;
    chunks: Array<{ file?: string; src?: string; isEntry?: boolean; isDynamicEntry?: boolean }>;
  };
  modules: Array<{ name: string; version?: string; doctorPlugin?: string }>;
  installedModules?: string[];
  moduleSources?: NuxtModuleSource[];
  /** Absolute Doctor Extension entry modules registered through `doctor:extendExtensions`. */
  extensions?: string[];
  doctorConfig?: DoctorSerializableConfig;
  runtimeConfig?: unknown;
  keyedComposables?: unknown[];
  importsDirs?: string[];
  pluginFiles?: string[];
  /** Nuxt-resolved app entries eligible for server-side rendering, relative to rootDir. */
  serverAppEntryFiles?: string[];
  resolvedPlugins?: Array<{ file: string; mode: "client" | "server" | "all" }>;
  pluginRegistrationInputs?: NuxtAppInventoryInputs;
  resolvedMiddleware?: string[];
  appScanRoots?: string[];
  sharedScanRoots?: string[];
  /** Stylesheets Nuxt loads: `nuxt.options.css` after modules and layers added theirs. */
  cssFiles?: string[];
  cssRegistrationInputs?: NuxtAppInventoryInputs;
}

export interface ProjectInfo {
  root: string;
  framework: DoctorFramework;
  /** Explicit framework selection, as distinct from the detected primary framework. */
  requestedFramework?: DoctorFramework;
  ssr: boolean;
  vueVersion: string;
  nuxtVersion?: string;
  isMonorepo: boolean;
  packageName?: string;
  workspacePackages?: WorkspacePackage[];
  /**
   * Nuxt Project Inventory of Nuxt workspace packages that do not own `nuxt`. Rules read it
   * through `ctx.project` for files those packages own.
   */
  workspaceNuxt?: WorkspaceNuxtInventory[];
  /**
   * Runtime graphs of workspace packages that resolve a runtime themselves instead of through the
   * Doctor Run's framework, such as a Vite or Vue package that declares `h3`, keyed by package root.
   * Rules read the package's runtimes through `ctx.project` for files that package owns.
   */
  workspaceRuntimeGraphs?: Record<string, RuntimeGraph>;
  /** Workspace package that owns the run's runtime graph and, if present, its Nuxt inventory. */
  runtimeGraphRoot?: string;
  tsconfigPath?: string;
  languages?: ProjectLanguage[];
  nuxt?: NuxtProjectInfo;
  nuxtModuleDefinitions?: NuxtModuleDefinition[];
  runtimeGraph?: RuntimeGraph;
  nuxtCompatibility?: NuxtCompatibilityInfo;
  evidenceGaps?: Array<{ source: string; message: string; files: string[]; instanceKey?: string }>;
  /** Runtime Evidence the run read, so a clean report shows what it covered. */
  evidenceUsed?: Array<{ source: string; message: string }>;
  inventory?: Record<string, unknown>;
  runtimeEvidence?: Record<string, unknown>;
}

/**
 * A diagnostic a framework reported at runtime, such as a `nostics` report from the browser
 * during dev. A Plugin Surface contributes them as `{ reports }` under the `frameworkDiagnostics`
 * Runtime Evidence.
 */
export interface RuntimeFrameworkDiagnostic {
  /** The framework's own Diagnostic Code, such as `NUXT_E3004`. */
  code: string;
  why: string;
  fix?: string;
  docs?: string;
  /** Call sites exactly as the runtime reported them. */
  sources: string[];
  /** The source file, and the 1-based position when a source map proves it. */
  location?: { file: string; line?: number; column?: number };
  /** Why the location is missing or has no position. */
  locationGap?: string;
}

export interface WorkspacePackage {
  /** Path relative to the Doctor Run root; `.` is the workspace root. */
  root: string;
  name?: string;
  framework: DoctorFramework;
  /**
   * The package ships a Nuxt module (`@nuxt/kit` or a `./nuxt` export) without being a Nuxt app,
   * so its Vue, Nitro and module code runs inside other Nuxt apps.
   */
  nuxtIntegration?: true;
  packages: Record<string, string>;
  /** Runtimes the package.json declares in any dependency field, peer dependencies included. */
  declaredRuntimes?: RuntimePackageName[];
  /**
   * Why Doctor treats the package's Vue components as server-rendered, such as a `./nuxt` export or
   * a server-rendered workspace package that depends on it. Unset for Nuxt packages, whose own
   * Project Inventory says whether they render on the server, and for packages without evidence.
   */
  ssr?: string;
}

export interface WorkspaceNuxtInventory extends Pick<
  ProjectInfo,
  "nuxtVersion" | "nuxtModuleDefinitions" | "runtimeGraph" | "nuxtCompatibility"
> {
  /** Workspace package root relative to the Doctor Run root. */
  root: string;
  nuxt: NuxtProjectInfo;
}

/** The Rule Packs whose Activation matched one workspace package. */
export interface WorkspacePackageActivation {
  root: string;
  name?: string;
  framework: DoctorFramework;
  nuxtIntegration?: true;
  /** Why Doctor treats the package's Vue components as server-rendered. */
  ssr?: string;
  /**
   * The runtimes the package runs, declared or provided by its framework, as Doctor resolved them
   * for the package's files. Version gates such as `applicability.runtimes.h3` read these.
   */
  runtimes?: Partial<Record<RuntimePackageName, WorkspacePackageRuntime>>;
  rulePacks: string[];
}

interface WorkspacePackageRuntime {
  state: RuntimePackageInstance["state"];
  version?: string;
  owner: RuntimePackageInstance["owner"];
}

/**
 * A Rule Pack in a Doctor Run: whether Config Extends selected its Presets, and the roots of the
 * workspace packages whose Project Inventory activates it.
 */
export interface RulePackActivation {
  name: string;
  selected: boolean;
  activatedBy: string[];
}

export interface RuntimePackageInstance {
  runtime: RuntimePackageName;
  state: "resolved" | "unknown";
  requestedName: string;
  name?: string;
  version?: string;
  packageJsonPath?: string;
  resolvedPath?: string;
  owner: "project" | RuntimePackageName;
  provenance: "node-resolve" | "target";
  declaration?: string;
  identity?: "exact" | "alias" | "unknown";
  reason?: string;
  /** A node_modules symlink for this package whose target no longer exists. */
  danglingLink?: { path: string; target: string };
}

interface RuntimeGraphEdge {
  from: "project" | RuntimePackageName;
  to: RuntimePackageName;
  state: "resolved" | "unknown";
}

export interface RuntimeGraph {
  packages: Partial<Record<RuntimePackageName, RuntimePackageInstance>>;
  directH3?: RuntimePackageInstance;
  nuxtH3MayBeShimmed?: true;
  nuxtServerAutoImports?: "enabled" | "disabled" | "unknown";
  nuxtServerBuilder?: "vite";
  edges: RuntimeGraphEdge[];
}

export interface NuxtCompatibilityInfo {
  state: "resolved" | "unknown";
  version?: number;
  provenance: "manifest" | "config" | "default" | "target";
  reason?: string;
  file?: string;
}

export interface RuntimeTarget {
  nuxt?: string;
  nitro?: string;
  h3?: string;
  vue?: string;
  nuxtCompatibility?: number;
  /** Which H3 copies a migration upgrades. */
  h3Owner?: "project" | "nitro" | "both";
  standaloneNitro?: boolean;
}
