import type { ComponentsOptions, Nuxt, NuxtMiddleware, NuxtPage } from "nuxt/schema";
import type { Import, UnimportOptions } from "unimport";
import type {
  DoctorConfig,
  NuxtDoctorManifest,
  NuxtModuleSource,
  NuxtResolvedRoute,
} from "../../../core/index.js";

export type ResolvedPageSource = { hash: string; dynamic: string[] };

type EvidenceBuildManifest = {
  hasBuildManifest: boolean;
  chunks: Array<{ file?: string; src?: string; isEntry?: boolean; isDynamicEntry?: boolean }>;
};

type NuxtAutoImportContext = {
  getImports?: () => Promise<Import[]> | Import[];
  getImportMap?: () => Promise<Map<string, Import>> | Map<string, Import>;
  getInternalContext?: () => { options?: { resolveId?: unknown } };
};

export type NitroAutoImportEvidence = Pick<
  NuxtDoctorManifest,
  | "nitroAutoImportEnabled"
  | "nitroAutoImports"
  | "nitroScanDirs"
  | "nitroAliases"
  | "nitroAutoImportCustomResolver"
  | "nitroAutoImportScan"
  | "nitroAutoImportTransform"
>;

export type PatternList = string | RegExp | Array<string | RegExp>;

export type NitroHandler = {
  handler: string;
  route?: string;
  method?: string;
  middleware?: boolean;
  env?: string | string[];
};

// The Nitro options Doctor reads. Nitro 2 and 3 both fit, so this does not name either version.
export type NitroOptions = {
  dev?: boolean;
  preset?: string;
  baseURL?: string;
  buildDir?: string;
  routes?: Record<string, unknown>;
  devHandlers?: unknown[];
  handlers: NitroHandler[];
  alias?: Record<string, string>;
  routeRules?: Record<string, { cache?: unknown }>;
  scanDirs?: string[];
  plugins?: string[];
  experimental?: { tasks?: boolean };
  virtual?: Record<string, unknown>;
  storage?: Record<string, unknown>;
  kv?: Record<string, unknown>;
  devStorage?: Record<string, unknown>;
  bundledStorage?: string[];
  imports?:
    | false
    | (Partial<UnimportOptions> & {
        autoImport?: boolean;
        include?: PatternList | null;
        exclude?: PatternList | null;
      });
};

type NitroRollupConfig = {
  plugins?: unknown[];
};

// The part of the `nitro:init` instance Doctor reads. `unimport` is only on Nitro 2.
export type NitroInstanceView = {
  meta?: { majorVersion?: number };
  options: NitroOptions;
  scannedHandlers: Array<Partial<NitroHandler>>;
  hooks: {
    hook(
      name: "rollup:before",
      callback: (nitro: NitroInstanceView, config?: NitroRollupConfig) => Promise<void>,
    ): unknown;
    hook(name: string, callback: () => Promise<void>): unknown;
  };
  unimport?: unknown;
};

export type NitroUnimport = {
  version?: string;
  getImportMap?: () => Promise<Map<string, Import>>;
};

export type ComponentDirs = Array<ComponentsOptions["dirs"][number] | null | undefined>;

export type NuxtDoctorEvidence = {
  nitroOptions?: NitroOptions;
  routeRulePageMtimes?: NuxtDoctorManifest["routeRulePageMtimes"];
  routeRulePageInventory?: NuxtDoctorManifest["routeRulePageInventory"];
  appRegistration?: NuxtDoctorManifest["appRegistration"];
  appRegistrationIgnore?: NuxtDoctorManifest["appRegistrationIgnore"];
  pluginRegistrationInputs?: NuxtDoctorManifest["pluginRegistrationInputs"];
  resolvedServerHandlers?: NuxtDoctorManifest["serverHandlers"];
  serverDispatchCaptured?: boolean;
  nitroHandlerResolutionIncomplete?: boolean;
  resolveNitroRegistration?: (path: string) => string | undefined;
  serverInventory?: Record<string, string[]>;
  serverHandlerMtimes?: Record<string, number>;
  pages?: NuxtDoctorManifest["pages"];
  routeDiscoveryInputs?: NuxtDoctorManifest["routeDiscoveryInputs"];
  resolvedApp?: NuxtDoctorManifest["resolvedApp"];
  prerenderRoutes?: Set<string>;
  buildManifest?: EvidenceBuildManifest;
  componentDirs?: ComponentDirs;
  importDirs?: Array<string | { path?: string }>;
  autoImportContext?: NuxtAutoImportContext;
  autoImportEntries?: Import[];
  nitroAutoImports?: NitroAutoImportEvidence;
  nitroTaskHandlers?: string[];
  composableScan?: { dirs: string; entries: Promise<Import[]> };
  moduleSources?: NuxtModuleSource[];
  cssRegistrationInputs?: NuxtDoctorManifest["cssRegistrationInputs"];
  extensions?: string[];
  app?: { middleware?: NuxtMiddleware[] };
  routes?: NuxtResolvedRoute[];
  routerOptions?: { files?: Array<{ path: string; optional?: boolean }> };
  clientOnlyRouteInputs?: NuxtDoctorManifest["clientOnlyRouteInputs"];
};

// A recursive partial that keeps functions whole. The depth cap stops TypeScript from unfolding
// Nuxt's self-referencing types forever; past it the original type stays.
export type DeepPartial<T, Depth extends unknown[] = []> = Depth["length"] extends 7
  ? T
  : unknown extends T
    ? T
    : T extends
          | string
          | number
          | boolean
          | bigint
          | symbol
          | null
          | undefined
          | ((...args: never[]) => unknown)
      ? T
      : T extends (infer Item)[]
        ? DeepPartial<Item, [...Depth, 0]>[]
        : T extends readonly (infer Item)[]
          ? readonly DeepPartial<Item, [...Depth, 0]>[]
          : string extends keyof T
            ? { [Key in keyof T]: DeepPartial<T[Key], [...Depth, 0]> }
            : { [Key in keyof T]?: DeepPartial<T[Key], [...Depth, 0]> };

// What `writeManifest` and the helpers behind it read. Tests and older hosts hand it a Nuxt that
// lacks most options, so each read keeps its own guard.
export type NuxtManifestHost = Omit<DeepPartial<Nuxt>, "options" | "callHook"> & {
  // Method syntax keeps the parameters bivariant, so a host `callHook` typed for one payload fits.
  callHook?(name: string, payload: unknown): unknown;
  options: Omit<DeepPartial<Nuxt["options"]>, "future" | "runtimeConfig" | "vue"> & {
    doctor?: DoctorConfig;
    // Hosts that predate the 4 | 5 union hand over a plain number.
    future?: { compatibilityVersion?: number };
    runtimeConfig?: Record<string, unknown> & { app?: { baseURL?: string } };
    vue?: DeepPartial<Nuxt["options"]["vue"]> & { version?: string };
  };
};

// The evidence `setupNuxtDoctor` collects: the collections its hooks fill in place always exist.
type SetupEvidence = NuxtDoctorEvidence &
  Required<
    Pick<
      NuxtDoctorEvidence,
      "nitroHandlerResolutionIncomplete" | "prerenderRoutes" | "componentDirs" | "importDirs"
    >
  >;

type PageResolution = {
  sources: Map<string, ResolvedPageSource>;
  inputs: NuxtDoctorManifest["routeDiscoveryInputs"];
};

// Everything the hooks of one `setupNuxtDoctor` call share.
export type SetupState = {
  nuxt: Nuxt;
  // Nuxt hands over a whole instance, but tests drive the module with partial ones.
  host: NuxtManifestHost;
  evidence: SetupEvidence;
  // The page resolution each `pages:resolved` produced, keyed by the page list Nuxt keeps.
  resolvedPageSources: WeakMap<NuxtPage[], PageResolution>;
  // The page resolution the manifest was last written with.
  publishedPageResolution: PageResolution | undefined;
  nuxtRuntimeUrl: string;
  // The `callHook` Nuxt assigned, which the getter installed by `setupNuxtDoctor` delegates to.
  callHook: Nuxt["callHook"];
};
