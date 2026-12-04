import { getCallSites } from "node:util";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import type { Expression } from "oxc-parser";
import { nuxtAppInputSignature } from "../../core/internal/nuxt-app-inputs.js";
import { captureClientOnlyRouteInputs } from "../../core/internal/nuxt-route-inputs.js";
import { walkAstFacts } from "../../core/internal/facts.js";
import { langFromFile, parseScriptResult, parseScriptSync } from "../../core/internal/script.js";
import { parseSfcFile, parseVueScriptsResult } from "../../core/internal/sfc.js";
import type { NuxtAppInventoryInputs } from "../../core/primitives.js";
import { nitroStorageInputs, nuxtIgnoreFileHash } from "../../core/internal/nuxt-inventory.js";
import { nuxtServerInventory, resolveRuntimeGraph } from "../../core/internal/runtime-graph.js";
import { autoRegisteredNuxtLayers } from "../../core/internal/nuxt-config.js";
import {
  captureNitroAutoImportScan,
  loadNitroScanner,
  resolveNitroScanner,
} from "../../core/internal/nitro-auto-import-scan.js";
import {
  createIsIgnored,
  defineNuxtModule,
  getLayerDirectories,
  importModule,
  resolveAlias,
  resolveFiles,
  resolveIgnorePatterns,
  resolvePath,
} from "nuxt/kit";
import type {
  ComponentsOptions,
  Nuxt,
  NuxtApp,
  NuxtMiddleware,
  NuxtModule,
  NuxtPage,
  TSReference,
} from "nuxt/schema";
import type { Import, UnimportOptions } from "unimport";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "pathe";
import { resolveAlias as resolveNitroAlias } from "pathe/utils";
import type {
  DoctorConfig,
  NuxtDoctorManifest,
  NuxtModuleSource,
  NuxtResolvedMiddleware,
  NuxtResolvedRoute,
} from "../../core/index.js";
import { doctorInternalDiagnostics } from "../../core/internal-diagnostic-handles.js";
import { isRecord, sha256 } from "../../core/internal/utils.js";
import type { NuxtAppRegistrationDirectory } from "../../core/primitives.js";
import {
  isNodeOf,
  propertyKey,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../core/ast.js";
export type { NuxtDoctorManifest, NuxtModuleSource } from "../../core/index.js";

export type NuxtDoctorModuleOptions = DoctorConfig;

type HookResult = void | Promise<void>;
type ResolvedPageSource = { hash: string; dynamic: string[] };

export interface NuxtDoctorHooks {
  /**
   * Register Doctor Extension entry modules. Push an absolute path, a `file:` URL, or a module
   * specifier resolvable from the Nuxt root. The entry's default export must be a Doctor Extension.
   * The Nuxt 4 Bridge records entries in Project Inventory, and the Nuxt Doctor Command loads them.
   */
  "doctor:extendExtensions": (entries: string[]) => HookResult;
  /** Add Nuxt module source directories to the Doctor Run source inventory. */
  "doctor:extendSources": (sources: NuxtModuleSource[]) => HookResult;
  /** Inspect or amend the Nuxt manifest before the Nuxt 4 Bridge writes it. */
  "doctor:context": (context: { nuxt: Nuxt; manifest: NuxtDoctorManifest }) => HookResult;
}

declare module "nuxt/schema" {
  interface NuxtHooks extends NuxtDoctorHooks {}
}

type EvidenceBuildManifest = {
  hasBuildManifest: boolean;
  chunks: Array<{ file?: string; src?: string; isEntry?: boolean; isDynamicEntry?: boolean }>;
};

type NuxtAutoImportContext = {
  getImports?: () => Promise<Import[]> | Import[];
  getImportMap?: () => Promise<Map<string, Import>> | Map<string, Import>;
  getInternalContext?: () => { options?: { resolveId?: unknown } };
};

type NitroAutoImportEvidence = Pick<
  NuxtDoctorManifest,
  | "nitroAutoImportEnabled"
  | "nitroAutoImports"
  | "nitroScanDirs"
  | "nitroAliases"
  | "nitroAutoImportCustomResolver"
  | "nitroAutoImportScan"
  | "nitroAutoImportTransform"
>;

type PatternList = string | RegExp | Array<string | RegExp>;

type NitroHandler = {
  handler: string;
  route?: string;
  method?: string;
  middleware?: boolean;
  env?: string | string[];
};

// The Nitro options Doctor reads. Nitro 2 and 3 both fit, so this does not name either version.
type NitroOptions = {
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

// The part of the `nitro:init` instance Doctor reads. `unimport` is only on Nitro 2.
type NitroInstanceView = {
  meta?: { majorVersion?: number };
  options: NitroOptions;
  scannedHandlers: Array<Partial<NitroHandler>>;
  hooks: { hook(name: string, callback: () => Promise<void>): unknown };
  unimport?: unknown;
};

type NitroUnimport = {
  version?: string;
  getImportMap?: () => Promise<Map<string, Import>>;
};

type NuxtDoctorEvidence = {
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
  componentDirs?: ComponentsOptions["dirs"];
  importDirs?: Array<string | { path?: string }>;
  autoImportContext?: NuxtAutoImportContext;
  autoImportEntries?: Import[];
  nitroAutoImports?: NitroAutoImportEvidence;
  composableScan?: { dirs: string; entries: Promise<Import[]> };
  moduleSources?: NuxtModuleSource[];
  extensions?: string[];
  app?: { middleware?: NuxtMiddleware[] };
  routes?: NuxtResolvedRoute[];
  routerOptions?: { files?: Array<{ path: string; optional?: boolean }> };
  clientOnlyRouteInputs?: NuxtDoctorManifest["clientOnlyRouteInputs"];
};

// A recursive partial that keeps functions whole. The depth cap stops TypeScript from unfolding
// Nuxt's self-referencing types forever; past it the original type stays.
type DeepPartial<T, Depth extends unknown[] = []> = Depth["length"] extends 7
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
type NuxtManifestHost = Omit<DeepPartial<Nuxt>, "options" | "callHook"> & {
  // Method syntax keeps the parameters bivariant, so a host `callHook` typed for one payload fits.
  callHook?(name: string, payload: unknown): unknown;
  options: Omit<DeepPartial<Nuxt["options"]>, "future" | "vue"> & {
    doctor?: DoctorConfig;
    // Hosts that predate the 4 | 5 union hand over a plain number.
    future?: { compatibilityVersion?: number };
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
type SetupState = {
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

async function setupNuxtDoctor(options: NuxtDoctorModuleOptions, nuxt: Nuxt) {
  const state: SetupState = {
    nuxt,
    host: nuxt,
    evidence: {
      nitroHandlerResolutionIncomplete: false,
      prerenderRoutes: new Set<string>(),
      componentDirs: [],
      importDirs: [],
    },
    resolvedPageSources: new WeakMap(),
    publishedPageResolution: undefined,
    nuxtRuntimeUrl: import.meta.resolve("nuxt"),
    callHook: nuxt.callHook,
  };
  const { host, evidence } = state;
  host.options.doctor = options;

  // Nuxt removes every hook when it starts closing, so the final manifest write cannot call them.
  host.hook?.("modules:done", () => captureModuleInputs(state));

  host.hook?.("nitro:init", (nitro: NitroInstanceView) => captureNitroInit(state, nitro));

  host.hook?.("imports:context", (context) => {
    evidence.autoImportContext = context;
  });

  host.hook?.("imports:extend", (imports) => {
    evidence.autoImportEntries = Array.isArray(imports) ? imports : [];
    // Nuxt calls this hook right after it rescans its import directories, so rescan with it.
    evidence.composableScan = undefined;
  });

  host.hook?.("pages:resolved", (pages) => capturePagesResolved(state, pages));

  host.hook?.("app:templates", (app) => {
    evidence.app = app;
  });

  // Modules registered after this one push their files into the same context.
  host.hook?.("pages:routerOptions", (context) => {
    evidence.routerOptions = context;
  });

  host.hook?.("prerender:routes", (ctx) => {
    // `toArray` reads a Set as an empty list, so this adds nothing; `[...ctx.routes]` would.
    for (const route of toArray(ctx.routes)) evidence.prerenderRoutes.add(String(route));
  });

  host.hook?.("build:manifest", (manifest) => {
    evidence.buildManifest = {
      hasBuildManifest: true,
      chunks: Object.values(manifest).map((chunk) => ({
        file: chunk.file,
        src: chunk.src,
        isEntry: chunk.isEntry,
        isDynamicEntry: chunk.isDynamicEntry,
      })),
    };
  });

  if (host.callHook) installCallHookWrapper(state);

  host.hook?.("components:dirs", (dirs) => {
    evidence.componentDirs = dirs;
  });

  host.hook?.("builder:generateApp", async () => {
    await writeManifest(nuxt, evidence);
  });

  host.hook?.("prepare:types", async (options?: { references: TSReference[] }) => {
    // Types `defineOptions({ doctor })`, the Component Contract design-system Rules read.
    options?.references.push({ types: "vite-doctor/component-contract" });
    await writeManifest(nuxt, evidence);
  });

  host.hook?.("app:templatesGenerated", (app) => captureGeneratedApp(state, app));

  host.hook?.("close", async () => {
    await writeManifest(nuxt, evidence);
  });
}

async function captureModuleInputs(state: SetupState) {
  const { host, evidence } = state;
  evidence.clientOnlyRouteInputs = clientOnlyRouteInputs(host);
  evidence.moduleSources = await collectModuleSources(host);
  evidence.extensions = await collectExtensionEntries(host);
}

async function captureNitroInit(state: SetupState, nitro: NitroInstanceView) {
  const { nuxt, host, evidence } = state;
  evidence.nitroOptions = nitro.options;
  evidence.resolveNitroRegistration = createNitroRegistrationResolver(nuxt.options.rootDir);
  if (!evidence.routeRulePageMtimes) capturePageInputs(host, evidence);
  evidence.nitroAutoImports = await captureNitroAutoImports(nitro, nuxt);
  const captureHandlers = () => captureNitroHandlers(state, nitro);
  await captureHandlers();
  // Nitro 3 renamed `rollup:before` to `build:config`, and skips the old name for builders other than Rollup and Vite.
  nitro.hooks.hook(
    (nitro.meta?.majorVersion ?? 2) >= 3 ? "build:config" : "rollup:before",
    captureHandlers,
  );
  nitro.hooks.hook("compiled", captureHandlers);
}

async function captureNitroHandlers(state: SetupState, nitro: NitroInstanceView) {
  const { nuxt, host, evidence } = state;
  evidence.nitroHandlerResolutionIncomplete = false;
  const environments = new Set<string | undefined>([
    nitro.options.dev ? "dev" : "prod",
    nitro.options.preset,
    ...(nitro.options.preset === "nitro-prerender" ? ["prerender"] : []),
  ]);
  evidence.serverDispatchCaptured =
    (nitro.meta?.majorVersion ?? 2) < 3 &&
    (!nitro.options.baseURL || nitro.options.baseURL === "/") &&
    !Object.keys(nitro.options.routes ?? {}).length &&
    (!nitro.options.dev || !toArray(nitro.options.devHandlers).length);
  evidence.resolvedServerHandlers = [...nitro.scannedHandlers, ...nitro.options.handlers]
    .filter((handler): handler is NitroHandler => {
      if (handler.handler === undefined) return false;
      const environmentsForHandler = [handler.env].flat().filter(Boolean);
      return (
        !environmentsForHandler.length ||
        environmentsForHandler.some((env) => environments.has(env))
      );
    })
    .map((handler) => {
      const path = resolveNitroAlias(handler.handler, nitro.options.alias ?? {});
      const file = evidence.resolveNitroRegistration?.(path);
      if (!file && isAbsolute(path)) evidence.nitroHandlerResolutionIncomplete = true;
      return {
        file: relative(nuxt.options.rootDir, file ?? handler.handler),
        route: handler.route,
        method: handler.method,
        middleware: handler.middleware,
      };
    });
  // Nitro expands wildcard handlers for cached route rules in its virtual handlers module.
  const rules = Object.entries(nitro.options.routeRules ?? {});
  const wildcard = /\/\*\*.*$/;
  for (const [path, rule] of rules) {
    if (
      !rule.cache &&
      !rules.some(
        ([route, parent]) =>
          parent.cache &&
          wildcard.test(route) &&
          path.startsWith(`${route.replace(wildcard, "")}/`),
      )
    )
      continue;
    if (
      evidence.resolvedServerHandlers.some(
        (handler) => !handler.middleware && handler.route === path,
      )
    )
      continue;
    const matching = evidence.resolvedServerHandlers
      .map((handler, index) => ({ handler, index }))
      .find(
        ({ handler }) =>
          !handler.middleware &&
          handler.route &&
          wildcard.test(handler.route) &&
          path.startsWith(`${handler.route.replace(wildcard, "")}/`),
      );
    if (matching)
      evidence.resolvedServerHandlers.splice(matching.index, 0, {
        ...matching.handler,
        route: path,
        synthetic: true,
      });
  }
  const directories = new Set<string>([
    resolve(nuxt.options.rootDir, host.options.serverDir ?? "server"),
    ...(host.options._layers ? getLayerDirectories(nuxt).map((layer) => layer.server) : []),
    ...toArray(nitro.options.scanDirs).map((directory) => resolve(String(directory))),
    ...evidence.resolvedServerHandlers.map((handler) =>
      resolve(nuxt.options.rootDir, handler.file, ".."),
    ),
  ]);
  evidence.serverHandlerMtimes = Object.fromEntries(
    evidence.resolvedServerHandlers.flatMap((handler) => {
      const file = resolve(nuxt.options.rootDir, handler.file);
      return existsSync(file) ? [[file, statSync(file).mtimeMs]] : [];
    }),
  );
  evidence.serverInventory = Object.fromEntries(
    [...directories].map((directory) => [directory, nuxtServerInventory(directory)]),
  );
  await writeManifest(nuxt, evidence);
}

async function capturePagesResolved(state: SetupState, pages: NuxtPage[]) {
  const { nuxt, host, evidence, resolvedPageSources } = state;
  evidence.pages = flattenPages(pages).map((page) => ({
    path: page.path,
    file: page.file,
    name: page.name,
    mode: page.mode,
  }));
  capturePageInputs(host, evidence);
  if (!nuxt.options.experimental.scanPageMeta) return;
  const rootDir = nuxt.options.rootDir;
  const inputs = captureRouteDiscoveryInputs(nuxt, evidence.pages);
  const sources = new Map<string, ResolvedPageSource>();
  const scans: Promise<void>[] = [];
  for (const page of evidence.pages) {
    if (typeof page.file !== "string") continue;
    const file = resolve(rootDir, page.file);
    if (sources.has(file)) continue;
    try {
      const source = readFileSync(file, "utf8");
      const entry: ResolvedPageSource = { hash: sha256(source), dynamic: [] };
      sources.set(file, entry);
      scans.push(
        dynamicRouteFields(file, nuxt.vfs[file] ?? source).then((fields) => {
          entry.dynamic = fields;
        }),
      );
    } catch {
      continue;
    }
  }
  await Promise.all(scans);
  resolvedPageSources.set(pages, { sources, inputs });
}

function installCallHookWrapper(state: SetupState) {
  const { nuxt, evidence, resolvedPageSources, nuxtRuntimeUrl } = state;
  Object.defineProperty(nuxt, "callHook", {
    configurable: true,
    enumerable: true,
    get() {
      // Bind at Nuxt's method lookup, before decorators can add frames or await.
      // Public callers (including nested hooks) still receive the current delegate.
      const delegate = state.callHook;
      if (getCallSites(2, { sourceMap: false }).at(1)?.scriptName !== nuxtRuntimeUrl)
        return delegate;
      return async function (this: unknown, name: string, ...args: unknown[]) {
        const result: unknown = await Reflect.apply(delegate, this, [name, ...args]);
        if (name === "imports:dirs")
          evidence.importDirs = Array.isArray(args[0]) ? [...args[0]] : [];
        if (name === "app:templates") {
          // Nuxt calls this hook with the app it is about to template; the wrapper only sees `unknown[]`.
          const pages = (args.at(0) as NuxtApp | undefined)?.pages;
          const resolution = pages && resolvedPageSources.get(pages);
          if (resolution !== state.publishedPageResolution) {
            evidence.routes =
              pages && resolution
                ? serializeRoutes(nuxt.options.rootDir, pages, resolution.sources)
                : undefined;
            evidence.routeDiscoveryInputs = resolution?.inputs;
            state.publishedPageResolution = resolution;
            await writeManifest(nuxt, evidence);
          }
        }
        return result;
      };
    },
    set(delegate) {
      state.callHook = delegate;
    },
  });
}

async function captureGeneratedApp(state: SetupState, app: NuxtApp) {
  const { nuxt, host, evidence } = state;
  const pagesResolved =
    Array.isArray(app.pages) ||
    nuxt.options.pages === false ||
    (typeof nuxt.options.pages === "object" && nuxt.options.pages.enabled === false);
  evidence.pages = pagesResolved ? await flattenResolvedPages(app.pages, nuxt) : undefined;
  evidence.resolvedApp = {
    mainComponent: app.mainComponent ?? undefined,
    layouts: Object.fromEntries(
      Object.entries(app.layouts).map(([name, layout]) => [name, layout.file]),
    ),
    pagesResolved,
  };
  const layers = getLayerDirectories(nuxt);
  const root = nuxt.options.rootDir;
  const extensionPattern = `**/*{${nuxt.options.extensions.join(",")}}`;
  const pagePatterns = pageDiscoveryPatterns(nuxt);
  const ignore = {
    roots: layers.map((layer) => relative(root, layer.root)),
    patterns: resolveIgnorePatterns(),
    options: nuxt.options.ignoreOptions,
  };
  const ignoreFiles = layers.map((layer) => join(layer.root, ".nuxtignore"));
  const capture = (
    candidates: (string | undefined)[],
    directories: NuxtAppInventoryInputs["directories"] = [],
  ) => captureAppInventory(root, ignore, ignoreFiles, candidates, directories);
  evidence.resolvedApp.inputs = {
    pages: capture(
      [
        ...(evidence.pages?.map((page) => page.file) ?? []),
        ...entryCandidates(nuxt, layers, "router.options"),
      ],
      layers.map((layer) => ({
        directory: relative(root, layer.appPages),
        patterns: pagePatterns,
      })),
    ),
    layouts: capture(
      Object.values(evidence.resolvedApp.layouts),
      layers.map((layer) => ({
        directory: relative(root, layer.appLayouts),
        patterns: [extensionPattern],
      })),
    ),
    mainComponent: capture([
      app.mainComponent ?? undefined,
      ...entryCandidates(nuxt, layers, "App", "app"),
    ]),
  };
  Object.assign(evidence, await appRegistration(nuxt, evidence.componentDirs));
  const moduleExtensions = `{${nuxt.options.extensions.join(",")}}`;
  evidence.pluginRegistrationInputs = capture(
    [
      ...layers.map((layer) => join(layer.root, ".nuxtrc")),
      ...(host.options._installedModules ?? []).map(({ entryPath }) => entryPath),
    ],
    nuxt.options._layers.map(({ config }) => ({
      directory: relative(
        root,
        resolve(
          config.srcDir,
          (config.rootDir === root ? host.options.dir : config.dir)?.modules || "modules",
        ),
      ),
      patterns: [`*${moduleExtensions}`, `*/index${moduleExtensions}`],
    })),
  );
  await writeManifest(nuxt, evidence);
}

function entryCandidates(
  nuxt: Nuxt,
  layers: ReturnType<typeof getLayerDirectories>,
  ...names: string[]
) {
  return layers.flatMap((layer) =>
    names.flatMap((name) =>
      nuxt.options.extensions.map((extension) => join(layer.app, name + extension)),
    ),
  );
}

function captureAppInventory(
  root: string,
  ignore: NuxtAppInventoryInputs["ignore"],
  ignoreFiles: string[],
  candidates: (string | undefined)[],
  directories: NuxtAppInventoryInputs["directories"],
) {
  const files = [...new Set([...ignoreFiles, ...candidates])]
    .filter((file): file is string => typeof file === "string" && isAbsolute(file))
    .map((file) => relative(root, file));
  const inputs = { directories, files, ignore };
  const signature = nuxtAppInputSignature(root, inputs);
  return signature ? { ...inputs, signature } : undefined;
}

const nuxtDoctorModule: NuxtModule<NuxtDoctorModuleOptions> = defineNuxtModule({
  meta: {
    name: "vite-doctor",
    configKey: "doctor",
    compatibility: { nuxt: ">=4.1.0" },
    docs: "https://vite-doctor.onmax.me/nuxt",
  },
  setup: setupNuxtDoctor,
});

export default nuxtDoctorModule;

// What each manifest section reads: the host, the evidence, and the directories every section shares.
type ManifestContext = {
  nuxt: NuxtManifestHost;
  evidence: NuxtDoctorEvidence | undefined;
  rootDir: string;
  srcDir: string;
  buildDir: string;
  app: NonNullable<NuxtManifestHost["apps"]>["default"] | undefined;
};

export async function writeManifest(
  nuxt: NuxtManifestHost,
  evidence?: NuxtDoctorEvidence,
): Promise<NuxtDoctorManifest> {
  const rootDir = resolve(nuxt.options.rootDir ?? process.cwd());
  const buildDir = resolve(rootDir, nuxt.options.buildDir ?? ".nuxt");
  const srcDir = resolve(rootDir, nuxt.options.srcDir ?? ".");
  const context: ManifestContext = {
    nuxt,
    evidence,
    rootDir,
    srcDir,
    buildDir,
    app: nuxt.apps?.default,
  };
  const moduleSources = evidence?.moduleSources ?? (await collectModuleSources(nuxt));
  const extensions = evidence?.extensions ?? (await collectExtensionEntries(nuxt));
  // The sections run in the order of the manifest's keys, so the written JSON keeps its key order.
  const manifest: NuxtDoctorManifest = {
    ...environmentSection(context),
    ...(await autoImportSection(context)),
    ...componentSection(context),
    ...layerSection(context),
    ...routeRuleSection(context),
    ...serverHandlerSection(context),
    ...pageSection(context),
    ...moduleSection(context, moduleSources, extensions),
    ...(await registrationSection(context)),
  };
  await nuxt.callHook?.("doctor:context", { nuxt: asNuxt(nuxt), manifest });
  return persistManifest(buildDir, manifest);
}

// Writes the manifest unless the last write already holds the same content, then returns it
// stamped with the time of the write that holds it.
function persistManifest(buildDir: string, manifest: NuxtDoctorManifest): NuxtDoctorManifest {
  const manifestPath = join(buildDir, "doctor.manifest.json");
  const signature = JSON.stringify(manifest);
  if (
    !existsSync(manifestPath) ||
    lastManifestWrite.path !== manifestPath ||
    lastManifestWrite.signature !== signature
  ) {
    manifest.generatedAt = new Date().toISOString();
    const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    mkdirSync(buildDir, { recursive: true });
    writeFileSync(manifestPath, serialized);
    lastManifestWrite.path = manifestPath;
    lastManifestWrite.signature = signature;
    lastManifestWrite.generatedAt = manifest.generatedAt;
  } else {
    manifest.generatedAt = lastManifestWrite.generatedAt;
  }
  return manifest;
}

function environmentSection({ nuxt, rootDir, srcDir, buildDir }: ManifestContext) {
  return {
    nuxtConfigMtimeMs: nuxtConfigModifiedAt(rootDir),
    autoRegisteredLayers: autoRegisteredNuxtLayers(rootDir),
    nuxtVersion: nuxt._version ?? "4",
    vueVersion: nuxt.options.vue?.version ?? "3.5",
    compatibilityVersion: nuxt.options.future?.compatibilityVersion,
    rootDir,
    srcDir,
    appDir: srcDir,
    buildDir,
    compilerScan: nuxt.options.compiler?.scan !== false,
  };
}

async function autoImportSection(context: ManifestContext) {
  const { nuxt, evidence, rootDir, srcDir } = context;
  const resolvedAutoImports = evidence?.autoImportContext?.getImports
    ? await evidence.autoImportContext.getImports()
    : toArray(nuxt.options.imports?.imports);
  const importOptions = evidence?.autoImportContext?.getInternalContext?.().options;
  const autoImports = mergeAutoImportEntries(
    normalizeAutoImports(resolvedAutoImports),
    normalizeAutoImports(evidence?.autoImportEntries ?? []),
  );
  const composableScanRoots = new Set<string>(
    nuxt.options.imports?.scan === false
      ? []
      : (nuxt.options._layers ?? [{ config: { srcDir } }]).flatMap(({ config }) =>
          config?.srcDir && config.imports?.scan !== false
            ? [resolve(rootDir, config.srcDir, "composables")]
            : [],
        ),
  );
  const scannedAutoImportEntries = await scanComposableEntries(context, composableScanRoots);
  return {
    autoImportEnabled: nuxt.options.imports?.autoImport !== false,
    autoImportCommentsDisable: nuxt.options.imports?.commentsDisable ?? [
      "@unimport-disable",
      "@imports-disable",
    ],
    autoImportHasResolver:
      typeof nuxt.options.imports?.resolveId === "function" ||
      (importOptions ? typeof importOptions.resolveId === "function" : undefined),
    autoImportTransform: serializeImportTransform(nuxt.options.imports?.transform),
    ...evidence?.nitroAutoImports,
    componentTransformExclude: serializeImportTransform(
      readKey(nuxt.options.components, "transform"),
    ).exclude,
    lazyHydration: nuxt.options.experimental?.lazyHydration,
    compilerComponentResolution: nuxt.options.experimental?.compilerComponentResolution,
    scannedComposableFiles:
      scannedAutoImportEntries === undefined
        ? undefined
        : [
            ...new Set(
              normalizeAutoImports(scannedAutoImportEntries)
                .filter((entry) => !entry.type && composableScanRoots.has(dirname(entry.from)))
                .map((entry) => relative(rootDir, entry.from)),
            ),
          ].sort(),
    autoImports,
    runtimeAutoImports: evidence?.autoImportContext?.getImportMap
      ? normalizeAutoImports([...(await evidence.autoImportContext.getImportMap()).values()])
      : undefined,
  };
}

// Scans the composable directories once per set of import directories, and shares the scan with
// the writes that follow it.
async function scanComposableEntries(
  { nuxt, evidence }: ManifestContext,
  composableScanRoots: Set<string>,
): Promise<Import[] | undefined> {
  if (!evidence?.autoImportContext) return undefined;
  let scannedAutoImportEntries: Import[] = [];
  if (composableScanRoots.size && evidence.importDirs?.length) {
    const dirs = evidence.importDirs.map(String);
    const key = JSON.stringify(dirs);
    if (evidence.composableScan?.dirs !== key)
      evidence.composableScan = { dirs: key, entries: scanImportDirs(nuxt, dirs) };
    const scan = evidence.composableScan;
    try {
      scannedAutoImportEntries = await scan.entries;
    } catch (error) {
      if (evidence.composableScan === scan) evidence.composableScan = undefined;
      throw error;
    }
  }
  return scannedAutoImportEntries;
}

function componentSection({
  nuxt,
  evidence,
  srcDir,
  app,
}: ManifestContext): Pick<
  NuxtDoctorManifest,
  | "appRegistration"
  | "appRegistrationIgnore"
  | "pluginRegistrationInputs"
  | "hasServerPageIslands"
  | "components"
  | "resolvedComponents"
  | "componentIslands"
> {
  const componentIslands = nuxt.options.experimental?.componentIslands;
  return {
    appRegistration: evidence?.appRegistration,
    appRegistrationIgnore: evidence?.appRegistrationIgnore,
    pluginRegistrationInputs: evidence?.pluginRegistrationInputs,
    hasServerPageIslands: evidence?.appRegistration?.pages
      ? Boolean(app?.pages?.some((page) => page.mode === "server" && page.file && page.name))
      : undefined,
    components: toArray(nuxt.options.components),
    resolvedComponents: Array.isArray(app?.components)
      ? app.components.flatMap((component) =>
          typeof component.pascalName === "string" &&
          typeof component.filePath === "string" &&
          isRegistrationMode(component.mode)
            ? [
                {
                  name: component.pascalName,
                  file: resolve(srcDir, component.filePath),
                  mode: component._raw ? "all" : component.mode,
                  ...(component.global && { global: true }),
                },
              ]
            : [],
        )
      : undefined,
    componentIslands:
      componentIslands === undefined || componentIslands === "auto"
        ? componentIslands
        : Boolean(componentIslands),
  };
}

function layerSection({ nuxt, rootDir, srcDir }: ManifestContext) {
  const layerDirectories = nuxt.options._layers ? getLayerDirectories(asNuxt(nuxt)) : [];
  return {
    layers: (nuxt.options._layers ?? [{ cwd: rootDir }]).map((layer, index) => {
      const directories = layerDirectories.at(index);
      return {
        root: resolve(layer.cwd ?? layer.config?.rootDir ?? rootDir),
        nuxtConfigMtimeMs:
          nuxtConfigModifiedAt(resolve(layer.cwd ?? layer.config?.rootDir ?? rootDir)) ?? null,
        srcDir: resolve(layer.cwd ?? rootDir, layer.config?.srcDir ?? "."),
        appMiddlewareDir: resolve(
          directories?.appMiddleware ??
            resolve(srcDir, nuxt.options.dir?.middleware || "middleware"),
        ),
        serverDir: resolve(
          directories?.server ?? resolve(layer.cwd ?? rootDir, layer.config?.serverDir ?? "server"),
        ),
        sharedDir: directories?.shared ? resolve(directories.shared) : undefined,
        publicDir: directories?.public ? resolve(directories.public) : undefined,
        aliases: Object.fromEntries(
          Object.entries(layer.config?.alias ?? {}).map(([key, value]) => [key, String(value)]),
        ),
        compilerScan: layer.config?.compiler?.scan !== false,
        name: readText(layer.config, "name"),
        priority: index,
      };
    }),
    localLayerAliases: nuxt.options.experimental?.localLayerAliases !== false,
    productionBuildCache: nuxt.options.dev
      ? undefined
      : nuxt.options.experimental?.buildCache === true,
    granularCachedData: nuxt.options.experimental?.granularCachedData === true,
    asyncContext: nuxt.options.experimental?.asyncContext === true,
    aliases: Object.fromEntries(
      Object.entries(nuxt.options.alias ?? {}).map(([key, value]) => [key, String(value)]),
    ),
  };
}

function routeRuleSection({ nuxt, evidence, rootDir }: ManifestContext) {
  return {
    routeRules: nuxt.options.routeRules ?? {},
    // Nitro's options merge nuxt.config, `nitro.routeRules`, Nuxt's own rules and inline
    // `defineRouteRules`, normalized the way Nitro's runtime matches them.
    resolvedRouteRules: evidence?.nitroOptions?.routeRules
      ? JSON.parse(JSON.stringify(evidence.nitroOptions.routeRules))
      : undefined,
    inlineRouteRules: nuxt.options.experimental?.inlineRouteRules === true,
    routeRulePageMtimes: evidence?.routeRulePageMtimes,
    routeRulePageInventory: evidence?.routeRulePageInventory,
    nitroPreset: !evidence?.nitroOptions?.dev ? evidence?.nitroOptions?.preset : undefined,
    // Read at write time, so what modules add in their own `nitro:init` hooks counts too.
    nitroScanDirs: evidence?.nitroOptions
      ? toArray(evidence.nitroOptions.scanDirs).map((dir) => resolve(dir))
      : undefined,
    ...(evidence?.nitroOptions && nitroPluginEvidence(evidence, evidence.nitroOptions, rootDir)),
    // A dev build mounts dev-only storage and skips production mounts, like `nitroPreset`.
    nitroStorage:
      evidence?.nitroOptions && !evidence.nitroOptions.dev
        ? {
            storage: Object.keys(evidence.nitroOptions.kv ?? evidence.nitroOptions.storage ?? {}),
            devStorage: Object.keys(evidence.nitroOptions.devStorage ?? {}),
            bundledStorage: toArray(evidence.nitroOptions.bundledStorage),
            inputs: nitroStorageInputs(rootDir),
          }
        : undefined,
  };
}

function serverHandlerSection({ nuxt, evidence, rootDir }: ManifestContext) {
  return {
    ssr: nuxt.options.ssr !== false,
    serverHandlers: toArray(nuxt.options.serverHandlers).map((handler) => ({
      route: handler.route,
      file: handler.handler ? relative(rootDir, handler.handler) : "",
      method: handler.method,
      middleware: handler.middleware,
    })),
    resolvedServerHandlers: evidence?.resolvedServerHandlers,
    serverDispatchCaptured: evidence?.serverDispatchCaptured,
    serverInventory: evidence?.serverInventory,
    serverHandlerMtimes: evidence?.serverHandlerMtimes,
  };
}

function pageSection({ nuxt, evidence, rootDir, srcDir, app }: ManifestContext) {
  return {
    pages: evidence?.resolvedApp?.pagesResolved
      ? (evidence.pages ?? [])
      : Array.isArray(app?.pages)
        ? flattenPages(app.pages).map((page) => ({
            path: page.path,
            file: page.file,
            name: page.name,
            mode: page.mode,
          }))
        : (evidence?.pages ?? []),
    middleware: evidence?.app ? serializeMiddleware(rootDir, evidence.app.middleware) : undefined,
    routes: Object.hasOwn(nuxt.options.router?.options ?? {}, "routes")
      ? undefined
      : evidence?.routes,
    rootPageRouter: hasRootPageRouter(nuxt, evidence),
    routerOptionsFiles: evidence?.routerOptions
      ? toArray(evidence.routerOptions.files).flatMap(({ path }) =>
          typeof path === "string" ? [resolve(rootDir, path)] : [],
        )
      : undefined,
    routeDiscoveryInputs: evidence?.routeDiscoveryInputs,
    clientOnlyRoutePages: clientOnlyRoutePages(nuxt, evidence, srcDir),
    clientOnlyRouteInputs: evidence?.clientOnlyRouteInputs,
    resolvedApp: evidence?.resolvedApp,
    prerenderRoutes: [
      ...new Set([
        ...toArray(nuxt.options.nitro?.prerender?.routes).map(String),
        ...[...(evidence?.prerenderRoutes ?? [])].map(String),
      ]),
    ].sort(),
    buildManifest: evidence?.buildManifest ?? { hasBuildManifest: false, chunks: [] },
  };
}

function moduleSection(
  { nuxt }: ManifestContext,
  moduleSources: NuxtModuleSource[],
  extensions: string[],
) {
  const modules = toArray(nuxt.options.modules).map((entry) => ({
    name:
      typeof entry === "string"
        ? entry
        : (readText(readKey(entry, "meta"), "name") ??
          readText(entry, "name") ??
          "anonymous-module"),
    version: readText(readKey(entry, "meta"), "version"),
    doctorPlugin: readText(readKey(entry, "doctor"), "plugin"),
  }));
  return {
    modules,
    installedModules: nuxt.options._installedModules?.flatMap(({ meta }) =>
      !meta?.disabled && meta?.name ? [meta.name] : [],
    ),
    moduleSources: moduleSources.map(normalizeModuleSource),
    extensions: extensions.length ? extensions : undefined,
    doctorConfig: serializableDoctorConfig(nuxt.options.doctor),
    runtimeConfig: redactRuntimeConfig(nuxt.options.runtimeConfig),
  };
}

async function registrationSection({ nuxt, evidence, rootDir, srcDir, app }: ManifestContext) {
  const nitroImports = nuxt.options.nitro?.imports;
  return {
    keyedComposables: await serializeKeyedComposables(nuxt, rootDir),
    importsDirs: normalizeDirs(rootDir, [
      ...toArray(nuxt.options.imports?.dirs),
      ...toArray(evidence?.importDirs),
    ]),
    pluginFiles: normalizePluginFiles(rootDir, toArray(nuxt.options.plugins)),
    serverAppEntryFiles: serverAppEntryFiles(rootDir, nuxt.vfs, evidence?.pages),
    resolvedPlugins: Array.isArray(app?.plugins)
      ? app.plugins.flatMap((plugin) =>
          typeof plugin.src === "string" && isRegistrationMode(plugin.mode)
            ? [{ file: resolve(rootDir, plugin.src), mode: plugin.mode }]
            : [],
        )
      : undefined,
    resolvedMiddleware: app?.middleware?.map(({ path }) => resolve(rootDir, path ?? "")),
    appScanRoots: [srcDir],
    sharedScanRoots: [
      resolve(rootDir, "shared/utils"),
      resolve(rootDir, "shared/types"),
      ...normalizeDirs(rootDir, toArray(nitroImports ? nitroImports.dirs : undefined)),
    ],
  };
}

function hasRootPageRouter(nuxt: NuxtManifestHost, evidence: NuxtDoctorEvidence | undefined) {
  const { app, experimental, router, runtimeConfig } = nuxt.options;
  const options = router?.options ?? {};
  return (
    app?.baseURL === "/" &&
    runtimeConfig?.app.baseURL === "/" &&
    !experimental?.defaults?.nuxtLink?.trailingSlash &&
    !options.hashMode &&
    !Object.hasOwn(options, "history") &&
    !Object.hasOwn(options, "routes") &&
    usesBuiltInRouterOptions(nuxt, evidence)
  );
}

function usesBuiltInRouterOptions(
  nuxt: NuxtManifestHost,
  evidence: NuxtDoctorEvidence | undefined,
) {
  const builtInDir = resolve(nuxt.options.appDir ?? "", "../pages/runtime");
  return (
    evidence?.routerOptions?.files?.every(
      (file) =>
        file.optional === true &&
        typeof file.path === "string" &&
        dirname(file.path) === builtInDir &&
        /^router\.options\.[cm]?[jt]s$/.test(posix.basename(file.path)),
    ) === true
  );
}

function clientOnlyRoutePages(
  nuxt: NuxtManifestHost,
  evidence: NuxtDoctorEvidence | undefined,
  srcDir: string,
): string[] | undefined {
  const pages = nuxt.options._spaOnlyPageSources;
  if (
    !Array.isArray(pages) ||
    !evidence?.routes ||
    !usesBuiltInRouterOptions(nuxt, evidence) ||
    Object.hasOwn(nuxt.options.router?.options ?? {}, "routes")
  )
    return;
  return pages.map((page) => resolve(srcDir, page));
}

function clientOnlyRouteInputs(nuxt: NuxtManifestHost) {
  const { _layers, _installedModules } = nuxt.options;
  if (_layers?.length !== 1 || !_installedModules) return;
  if (
    _installedModules.some(
      ({ meta, entryPath }) =>
        meta?.name !== "vite-doctor" &&
        !(
          entryPath &&
          entryPath === meta?.name &&
          ["@nuxt/devtools", "@nuxt/devtools-onboard", "@nuxt/telemetry"].includes(entryPath)
        ) &&
        (entryPath || !meta?.name?.startsWith("nuxt:")),
    )
  )
    return;
  // A Nuxt with layers is a real instance, so the options below exist.
  const { rootDir, srcDir, dir, extensions } = asNuxt(nuxt).options;
  return captureClientOnlyRouteInputs(
    rootDir,
    resolve(srcDir, dir.modules || "modules"),
    extensions,
  );
}

const lastManifestWrite: { path: string; signature: string; generatedAt?: string } = {
  path: "",
  signature: "",
};

// Use Nuxt's scanner without the public dynamic-import list, which modules can mutate.
async function scanImportDirs(nuxt: NuxtManifestHost, dirs: string[]): Promise<Import[]> {
  const { scanDirExports } = await importModule<{
    scanDirExports: (
      dirs: string[],
      options: { fileFilter: (file: string) => boolean },
    ) => Promise<Import[]>;
  }>("unimport", { url: new URL(import.meta.resolve("nuxt")) });
  const isIgnored = createIsIgnored(asNuxt(nuxt));
  return scanDirExports(dirs, { fileFilter: (file) => !isIgnored(file) });
}

function nuxtConfigModifiedAt(root: string): number | undefined {
  for (const extension of ["ts", "mts", "js", "mjs", "cjs", "cts"]) {
    const file = join(root, `nuxt.config.${extension}`);
    if (existsSync(file)) return statSync(file).mtimeMs;
  }
  return undefined;
}

// Nuxt injects keys per name and source, so keep the source a registration resolves to.
async function serializeKeyedComposables(nuxt: NuxtManifestHost, rootDir: string) {
  const entries: Array<{ name: string; source?: string }> = [];
  for (const entry of toArray<unknown>(nuxt.options.optimization?.keyedComposables)) {
    const name = typeof entry === "string" ? entry : readText(entry, "name");
    if (name === undefined) continue;
    const source = readText(entry, "source");
    const path = source
      ? await resolvePath(source, {
          cwd: rootDir,
          alias: nuxt.options.alias ?? {},
          fallbackToOriginal: true,
        }).catch(() => undefined)
      : undefined;
    entries.push(path && isAbsolute(path) ? { name, source: relative(rootDir, path) } : { name });
  }
  return entries;
}

async function flattenResolvedPages(
  pages: NuxtApp["pages"],
  nuxt: Nuxt,
  parentFile: string | null = null,
  parentPath: string | null = "",
): Promise<NonNullable<NuxtDoctorManifest["pages"]>> {
  const flattened: NonNullable<NuxtDoctorManifest["pages"]> = [];
  for (const page of toArray(pages)) {
    const { path, file, name, mode } = page;
    const override = file ? await runtimePathOverride(file, nuxt) : undefined;
    const effectivePath = override === null ? null : (override ?? path);
    const fullPath =
      effectivePath === null || (!effectivePath.startsWith("/") && parentPath === null)
        ? null
        : effectivePath.startsWith("/") || !parentPath
          ? effectivePath
          : `${parentPath}${effectivePath && !parentPath.endsWith("/") ? "/" : ""}${effectivePath}`;
    flattened.push({ path, fullPath: fullPath ?? undefined, file, name, mode, parentFile });
    flattened.push(
      ...(await flattenResolvedPages(page.children, nuxt, file ?? parentFile, fullPath)),
    );
  }
  return flattened;
}

function isDefinePageMetaCall(node: Node | null | undefined): node is NodeOf<"CallExpression"> {
  return (
    node?.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "definePageMeta"
  );
}

async function runtimePathOverride(file: string, nuxt: Nuxt): Promise<string | null | undefined> {
  try {
    const source = nuxt.vfs[file] ?? readFileSync(file, "utf8");
    const program = await parsePageMetaScript(file, source);
    if (!program) return program;
    const calls = program.body
      .filter((statement) => statement.type === "ExpressionStatement")
      .map((statement) => unwrapExpression(statement.expression, TYPE_AND_PARENS))
      .filter(isDefinePageMetaCall);
    if (calls.length !== 1) return null;
    const meta = unwrapExpression(calls.at(0)?.arguments.at(0), TYPE_AND_PARENS);
    if (meta?.type !== "ObjectExpression") return null;
    let override: string | null | undefined;
    for (const property of meta.properties) {
      if (property.type !== "Property" || property.computed) {
        override = null;
      } else if (propertyKey(property.key, false) === "path") {
        const value = unwrapExpression(property.value, TYPE_AND_PARENS);
        if (value.type !== "Literal") override = null;
        else if (value.value === null) override = undefined;
        else if (typeof value.value !== "string") override = null;
        else override = nuxt.options.experimental.scanPageMeta ? undefined : value.value;
      }
    }
    return override;
  } catch {
    return null;
  }
}

async function parsePageMetaScript(file: string, source: string) {
  let result: ReturnType<typeof parseScriptResult>;
  if (file.endsWith(".vue")) {
    if (!/\bdefinePageMeta\b|<script\b[^>]*\bsrc\s*=/.test(source)) return undefined;
    const { descriptor, errors } = await parseSfcFile(file, source);
    if (errors.length || descriptor.script?.src || descriptor.scriptSetup?.src) return null;
    result = parseVueScriptsResult(file, descriptor, source);
  } else {
    if (!/\.[cm]?[jt]sx?$/.test(file)) return null;
    if (!/\bdefinePageMeta\b/.test(source)) return undefined;
    result = parseScriptResult(file, source);
  }
  return result.errors.length ? null : result.ast;
}

const routeFields = new Set(["path", "name", "alias", "redirect"]);

async function dynamicRouteFields(file: string, source: string): Promise<string[]> {
  try {
    const program = await parsePageMetaScript(file, source);
    if (program === undefined) return [];
    if (!program) return [...routeFields];
    const dynamic = new Set<string>();
    walkAstFacts(program, (node) => {
      if (!isDefinePageMetaCall(node)) return;
      const meta = unwrapExpression(node.arguments.at(0), TYPE_AND_PARENS);
      if (meta?.type !== "ObjectExpression") {
        for (const key of routeFields) dynamic.add(key);
        return;
      }
      for (const property of meta.properties) {
        if (property.type !== "Property") {
          for (const key of routeFields) dynamic.add(key);
          continue;
        }
        const key = unwrapExpression(property.key, TYPE_AND_PARENS);
        if (property.computed && key.type !== "Literal") {
          for (const field of routeFields) dynamic.add(field);
          continue;
        }
        const name = propertyKey(key, property.computed);
        if (
          name !== undefined &&
          routeFields.has(name) &&
          (property.computed || !isSerializablePageMeta(property.value))
        )
          dynamic.add(name);
      }
    });
    return [...dynamic];
  } catch {
    return [...routeFields];
  }
}

function isSerializablePageMeta(expression: Node | null | undefined): boolean {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  switch (node?.type) {
    case "Literal":
      return node.value === null || ["string", "number", "boolean"].includes(typeof node.value);
    case "UnaryExpression":
      return (
        ["+", "-"].includes(node.operator) &&
        isNodeOf(node.argument, "Literal") &&
        typeof node.argument.value === "number"
      );
    case "ArrayExpression":
      return node.elements.every((element) => isSerializablePageMeta(element));
    case "ObjectExpression":
      return node.properties.every(
        (property) =>
          property.type === "Property" &&
          !property.computed &&
          property.kind === "init" &&
          !property.method &&
          isSerializablePageMeta(property.value),
      );
    default:
      return false;
  }
}

function serverAppEntryFiles(
  root: string,
  templates: Record<string, string> | undefined,
  pages: NuxtDoctorManifest["pages"],
) {
  const entries = new Set(
    pages?.flatMap(({ file, mode }) =>
      file && mode !== "client" ? [relative(root, resolve(root, file))] : [],
    ),
  );
  for (const file of [
    "plugins.server.mjs",
    "app-component.mjs",
    "root-component.mjs",
    "error-component.mjs",
  ]) {
    const source = templates?.[`#build/${file}`];
    if (typeof source !== "string") continue;
    const { program, errors } = parseScriptSync(file, source, { sourceType: "module" });
    if (errors.length) continue;
    for (const statement of program.body) {
      if (statement.type !== "ImportDeclaration" && statement.type !== "ExportNamedDeclaration")
        continue;
      const path = statement.source?.value;
      if (path && isAbsolute(path)) entries.add(relative(root, path));
    }
  }
  return entries.size ? [...entries].sort() : undefined;
}

function serializeMiddleware(
  rootDir: string,
  middleware: NuxtMiddleware[] = [],
): NuxtResolvedMiddleware[] {
  return middleware.flatMap((entry) =>
    typeof entry.name === "string" && typeof entry.path === "string"
      ? [{ name: entry.name, path: resolve(rootDir, entry.path), global: entry.global === true }]
      : [],
  );
}

// vue-router joins a relative child path onto its parent's full path.
function serializeRoutes(
  rootDir: string,
  pages: NuxtPage[],
  sources: Map<string, ResolvedPageSource>,
  parentPath?: string,
  parentFiles: string[] = [],
): NuxtResolvedRoute[] {
  return pages.flatMap((page) => {
    const own = typeof page.path === "string" ? page.path : "";
    const path =
      parentPath === undefined || own.startsWith("/")
        ? own
        : parentPath + (own && (parentPath.endsWith("/") ? "" : "/") + own);
    let dynamic: string[] = [];
    const alias = [page.alias].flat().filter(Boolean);
    const route: NuxtResolvedRoute = { path, parentFiles };
    if (typeof page.name === "string") route.name = page.name;
    if (typeof page.file === "string") {
      route.file = resolve(rootDir, page.file);
      const source = sources.get(route.file);
      route.sourceHash = source?.hash;
      dynamic = source?.dynamic ?? [];
    }
    if (page.redirect !== undefined) route.redirect = page.redirect;
    if (alias.length) route.alias = alias;
    if (dynamic.length) route.dynamic = [...dynamic];
    const ancestors = route.file ? [...parentFiles, route.file] : parentFiles;
    return [route, ...serializeRoutes(rootDir, page.children ?? [], sources, path, ancestors)];
  });
}

async function appRegistration(
  nuxt: Nuxt,
  componentDirs: ComponentsOptions["dirs"],
): Promise<Pick<NuxtDoctorEvidence, "appRegistration" | "appRegistrationIgnore">> {
  // Nuxt types `apps.default` as always present, but a build without an app has none.
  const app = nuxt.apps.default as NuxtApp | undefined;
  if (!app) return {};
  const { rootDir, srcDir, alias, extensions, pages } = nuxt.options;
  const layers = getLayerDirectories(nuxt);
  const patterns = (prefix: string, exts = extensions) =>
    exts.map((ext) => `${prefix}.${ext.replace(/^\./, "")}`);
  const pageOptions = typeof pages === "object" ? pages : undefined;
  const files = (paths: Array<string | undefined>, base = rootDir) =>
    paths.flatMap((path) => (path ? [resolve(base, path)] : []));
  const snapshot = async (
    directories: NuxtAppRegistrationDirectory[],
    paths: string[],
    moduleInputs?: NuxtAppInventoryInputs,
  ) => {
    try {
      return {
        directories: await Promise.all(
          directories.map(async (dir) => ({
            ...dir,
            entries: (await resolveFiles(dir.path, dir.patterns, { ignore: dir.ignore }))
              .map((file) => relative(dir.path, file))
              .sort(),
          })),
        ),
        files: [...new Set(paths.filter((file) => existsSync(file)))].sort(),
        ...(moduleInputs && { moduleInputs }),
      };
    } catch {
      return undefined;
    }
  };
  const appRegistrationIgnore = {
    patterns: resolveIgnorePatterns(),
    layerRoots: layers.map(({ root }) => root).sort((left, right) => right.length - left.length),
    options: nuxt.options.ignoreOptions,
    fileHash: nuxtIgnoreFileHash(rootDir),
  };
  const appRegistration = {
    components: Array.isArray(app.components)
      ? await snapshot(
          componentDirs.flatMap((entry) => {
            const dir = typeof entry === "string" ? { path: entry } : entry;
            if (!dir.path) return [];
            return [
              {
                path: resolve(srcDir, resolveAlias(dir.path, alias)),
                patterns: dir.pattern ? [dir.pattern].flat() : patterns("**/*", dir.extensions),
                ignore: [
                  "**/*{M,.m,-m}ixin.{js,ts,jsx,tsx}",
                  "**/*.d.{ts,mts,cts,vue.ts,vue.mts,vue.cts}",
                  ...(dir.ignore ?? []),
                ],
              },
            ];
          }),
          files(
            app.components.map(({ filePath }) => filePath),
            srcDir,
          ),
          await componentRegistrationModuleInputs(nuxt, layers),
        )
      : undefined,
    pages: await snapshot(
      layers.map(({ appPages }) => ({
        path: appPages,
        patterns: pageOptions?.pattern ? [pageOptions.pattern].flat() : patterns("**/*"),
      })),
      files(flattenPages(app.pages ?? []).map(({ file }) => file)),
    ),
    plugins: Array.isArray(app.plugins)
      ? await snapshot(
          layers.map(({ appPlugins }) => ({
            path: appPlugins,
            patterns: [...patterns("*"), ...patterns("*/index")],
          })),
          files(app.plugins.map(({ src }) => src)),
        )
      : undefined,
    middleware: Array.isArray(app.middleware)
      ? await snapshot(
          layers.map(({ appMiddleware }) => ({
            path: appMiddleware,
            patterns: [...patterns("*"), ...patterns("*/index")],
          })),
          files(app.middleware.map(({ path }) => path)),
        )
      : undefined,
  };
  return { appRegistration, appRegistrationIgnore };
}

async function componentRegistrationModuleInputs(
  nuxt: Nuxt,
  layers: ReturnType<typeof getLayerDirectories>,
): Promise<NuxtAppInventoryInputs | undefined> {
  const { rootDir }: Pick<Nuxt["options"], "rootDir"> = nuxt.options;
  // Nuxt types `_installedModules` as always present, but a host that has not installed modules yet has none.
  const _installedModules = nuxt.options._installedModules as
    | Nuxt["options"]["_installedModules"]
    | undefined;
  if (!_installedModules) return;
  const files = [];
  for (const { entryPath } of _installedModules) {
    if (!entryPath || (!isAbsolute(entryPath) && !entryPath.startsWith("."))) continue;
    const file = await resolvePath(entryPath, { cwd: rootDir }).catch(() => undefined);
    if (!file || !existsSync(file)) return;
    files.push(file);
  }
  const inputs = {
    directories: layers.map(({ modules }) => ({ directory: modules, patterns: ["**/*"] })),
    files: [...new Set(files)].sort(),
    ignore: { patterns: [], roots: [] },
  };
  const signature = nuxtAppInputSignature(rootDir, inputs);
  if (signature) return { ...inputs, signature };
}

function flattenPages<Page extends { children?: readonly Page[] }>(pages: readonly Page[]): Page[] {
  return pages.flatMap((page) => [page, ...flattenPages(page.children ?? [])]);
}

function capturePageInputs(nuxt: NuxtManifestHost, evidence: NuxtDoctorEvidence) {
  const root = nuxt.options.rootDir ?? process.cwd();
  evidence.routeRulePageMtimes = Object.fromEntries(
    (evidence.pages ?? []).flatMap(({ file }) => {
      if (!file) return [];
      const path = resolve(root, file);
      return [[relative(root, path), statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null]];
    }),
  );
  const pageDirectories = nuxt.options._layers
    ? getLayerDirectories(asNuxt(nuxt)).map(({ appPages }) => appPages)
    : [];
  evidence.routeRulePageInventory = Object.fromEntries(
    pageDirectories.map((directory) => [relative(root, directory), nuxtServerInventory(directory)]),
  );
}

function pageDiscoveryPatterns(nuxt: Nuxt): string[] {
  return [
    (typeof nuxt.options.pages === "object" ? nuxt.options.pages.pattern : undefined) ??
      `**/*{${nuxt.options.extensions.join(",")}}`,
  ].flat();
}

function captureRouteDiscoveryInputs(nuxt: Nuxt, pages: NonNullable<NuxtDoctorManifest["pages"]>) {
  const root = nuxt.options.rootDir;
  const layers = getLayerDirectories(nuxt);
  const extensions = nuxt.options.extensions;
  const patterns = pageDiscoveryPatterns(nuxt);
  const routerEntries = new Set([
    ...layers.map(({ app }) => join(app, "router.options")),
    ...nuxt.options._layers.map(({ config }) =>
      resolve(config.srcDir, config.dir?.app || "app", "router.options"),
    ),
  ]);
  const files = new Set([
    ...layers.map(({ root }) => join(root, ".nuxtignore")),
    ...pages.flatMap(({ file }) => (file ? [resolve(root, file)] : [])),
    ...[...routerEntries].flatMap((entry) => [
      entry,
      ...extensions.flatMap((extension) => [entry + extension, join(entry, "index" + extension)]),
    ]),
  ]);
  const inputs = {
    directories: layers.map(({ appPages }) => ({ directory: relative(root, appPages), patterns })),
    files: [...files].map((file) => relative(root, file)),
    ignore: {
      roots: layers.map((layer) => relative(root, layer.root)),
      patterns: resolveIgnorePatterns(),
      options: nuxt.options.ignoreOptions,
    },
  };
  const signature = nuxtAppInputSignature(root, inputs);
  return signature ? { ...inputs, signature } : undefined;
}

function toArray<T>(value: readonly T[] | Record<string, T> | undefined | null): T[];
function toArray(value: unknown): unknown[];
function toArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return [...value];
  if (isRecord(value)) return Object.values(value);
  return [];
}

// Reads a property off a value that may be an object or a function, such as a Nuxt module entry.
function readKey(value: unknown, key: string): unknown {
  return (typeof value === "object" && value !== null) || typeof value === "function"
    ? Reflect.get(value, key)
    : undefined;
}

function readText(value: unknown, key: string): string | undefined {
  const found = readKey(value, key);
  return typeof found === "string" ? found : undefined;
}

function isRegistrationMode(mode: unknown): mode is "client" | "server" | "all" {
  return mode === "client" || mode === "server" || mode === "all";
}

// Kit functions want the whole Nuxt, and only read the fields a real instance always has.
function asNuxt(host: NuxtManifestHost): Nuxt {
  return host as Nuxt;
}

function normalizeDirs(
  rootDir: string,
  dirs: ReadonlyArray<string | { path?: string } | null | undefined>,
): string[] {
  return dirs.flatMap((dir) => {
    const path = typeof dir === "string" ? dir : dir?.path;
    return path ? [resolve(rootDir, path)] : [];
  });
}

function normalizeAutoImports(imports: ReadonlyArray<DeepPartial<Import>>) {
  return imports.flatMap((entry) =>
    entry.name && entry.from && entry.disabled !== true
      ? [
          {
            name: entry.name,
            as: entry.as,
            from: entry.from,
            type: entry.type === true || undefined,
            priority: typeof entry.priority === "number" ? entry.priority : undefined,
          },
        ]
      : [],
  );
}

function mergeAutoImportEntries(
  resolved: ReturnType<typeof normalizeAutoImports>,
  raw: ReturnType<typeof normalizeAutoImports>,
) {
  if (!raw.length) return resolved;
  const resolvedEntries = new Map(resolved.map((entry) => [autoImportKey(entry), entry] as const));
  const merged = raw.filter(
    (entry) =>
      autoImportIdentity(entry) !==
      autoImportIdentity(resolvedEntries.get(autoImportKey(entry)) ?? {}),
  );
  return [...merged, ...resolved];
}

function autoImportKey(entry: { name?: string; as?: string }) {
  return entry.as ?? entry.name;
}

function autoImportIdentity(entry: {
  name?: string;
  as?: string;
  from?: string;
  type?: boolean;
  priority?: number;
}) {
  return JSON.stringify([entry.name, entry.as, entry.from, entry.type === true, entry.priority]);
}

// `unimport` is Nitro 2's auto-import context; Nitro 3 has none.
function isNitroUnimport(value: unknown): value is NitroUnimport {
  return isRecord(value);
}

async function captureNitroAutoImports(
  nitro: NitroInstanceView,
  nuxt: Nuxt,
): Promise<NitroAutoImportEvidence> {
  const root = nuxt.options.rootDir;
  const imports = nitro.options.imports || undefined;
  const unimport = isNitroUnimport(nitro.unimport) ? nitro.unimport : undefined;
  const enabled = imports !== undefined && imports.autoImport !== false;
  const evidence: NitroAutoImportEvidence = {
    nitroAutoImportEnabled: enabled,
    nitroAliases: nitro.options.alias,
    nitroAutoImportCustomResolver: typeof imports?.resolveId === "function",
  };
  // Nitro 3 has no unimport context. Nuxt's Nitro 3 server builder scans and injects server
  // auto-imports itself and publishes the resolved list on `nuxt.serverBuild`.
  // Nuxt types `serverBuild` as always present, but a Nuxt without a server builder has none.
  const serverBuild = nuxt.serverBuild as Nuxt["serverBuild"] | undefined;
  const serverBuildImports = unimport ? undefined : serverBuild?.imports;
  if (!imports || !enabled || !(unimport?.getImportMap || typeof serverBuildImports === "function"))
    return evidence;

  const map: Map<string, Import> = unimport?.getImportMap
    ? await unimport.getImportMap()
    : new Map(
        (await serverBuildImports?.())
          ?.filter((entry) => !entry.type)
          .map((entry) => [entry.as ?? entry.name, entry]),
      );
  evidence.nitroAutoImports = normalizeAutoImports([...map.values()]).map((entry) => ({
    ...entry,
    from: resolveNitroAlias(entry.from, nitro.options.alias ?? {}),
  }));
  const nitroPackage = resolveRuntimeGraph(root, "nuxt").packages.nitro?.packageJsonPath;
  const installed = resolveNitroScanner(nitroPackage);
  // Without Nitro's own context there is no version to compare; the scan is kept only when the
  // installed scanner reproduces the server builder's registry.
  if (installed && (!unimport || installed.version === unimport.version)) {
    const isIgnored = unimport ? undefined : createIsIgnored(nuxt);
    evidence.nitroAutoImportScan = await captureNitroAutoImportScan(
      await loadNitroScanner(installed.entry),
      installed.version,
      isIgnored
        ? { ...imports, dirsScanOptions: { fileFilter: (file: string) => !isIgnored(file) } }
        : imports,
      map,
    );
  }

  if (!unimport) {
    // Mirrors the Nitro 3 builder's transform filter: script files, string excludes matched as
    // substrings, and its own bundled output skipped.
    const buildDir = resolve(root, nitro.options.buildDir ?? nuxt.options.buildDir);
    evidence.nitroAutoImportTransform = {
      include: [{ source: String.raw`\.[cm]?[jt]sx?$`, flags: "" }],
      exclude: [
        ...(Array.isArray(imports.exclude) ? imports.exclude : []).map((pattern) =>
          typeof pattern === "string"
            ? { source: escapeRegExp(pattern), flags: "" }
            : { source: pattern.source, flags: pattern.flags },
        ),
        ...["vite/services", "dist/server"].map((dir) => ({
          source: `^${escapeRegExp(join(buildDir, dir))}/`,
          flags: "",
        })),
      ],
      commentsDisable: ["@unimport-disable", "@imports-disable"],
    };
    return evidence;
  }

  const serialize = (value: PatternList | null | undefined) =>
    (Array.isArray(value) ? value : value == null ? [] : [value]).map((pattern) => {
      if (typeof pattern !== "string") return { source: pattern.source, flags: pattern.flags };
      const glob = pattern.replaceAll("\\", "/");
      if (isAbsolute(glob) || glob.startsWith("**")) return { glob };
      const base = normalize(process.cwd()).replace(/[-^$*+?.()|[\]{}]/g, "\\$&");
      return { glob: posix.join(base, glob) };
    });
  const include = serialize(imports.include);
  evidence.nitroAutoImportTransform = {
    include: include.length
      ? include
      : serialize([/\.[jt]sx?$/, /\.vue$/, /\.vue\?vue/, /\.svelte$/]),
    exclude: serialize(imports.exclude ?? [/[\\/]node_modules[\\/]/, /[\\/]\.git[\\/]/]),
    commentsDisable: imports.commentsDisable ?? ["@unimport-disable", "@imports-disable"],
  };
  return evidence;
}

function escapeRegExp(value: string) {
  return value.replace(/[\\^$.*+?()[\]{}|-]/g, "\\$&");
}

function serializeImportTransform(transform: unknown) {
  const serialize = (patterns: unknown[]) =>
    patterns
      .filter((pattern): pattern is RegExp => pattern instanceof RegExp)
      .map(({ source, flags }) => ({ source, flags }));
  return {
    include: serialize(toArray(readKey(transform, "include"))),
    exclude: serialize(toArray(readKey(transform, "exclude"))),
  };
}

function createNitroRegistrationResolver(rootDir: string) {
  const nitro = resolveRuntimeGraph(rootDir, "nuxt").packages.nitro;
  let resolveLocal:
    | ((path: string, options: { extensions: string[]; preserveSymlinks: boolean }) => string)
    | undefined;
  if (nitro?.version?.startsWith("2.") && nitro.packageJsonPath) {
    try {
      const require = createRequire(nitro.packageJsonPath);
      const requireFromNodeResolve = createRequire(require.resolve("@rollup/plugin-node-resolve"));
      resolveLocal = requireFromNodeResolve("resolve").sync;
    } catch {
      // Nitro's node-resolve is not installed where expected: fall back to the file check below.
    }
  }
  return (path: string): string | undefined => {
    if (!isAbsolute(path)) return;
    try {
      if (resolveLocal) {
        return normalize(
          resolveLocal(path, {
            extensions: [".ts", ".mjs", ".js", ".json", ".node", ".tsx", ".jsx"],
            preserveSymlinks: false,
          }),
        );
      }
      if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
    } catch {
      return;
    }
  };
}

function nitroPluginEvidence(
  evidence: NuxtDoctorEvidence,
  options: NitroOptions,
  rootDir: string,
): Pick<
  NuxtDoctorManifest,
  "nitroPlugins" | "nitroVirtualPluginMounts" | "nitroRegistrationResolutionIncomplete"
> {
  let incomplete = evidence.nitroHandlerResolutionIncomplete;
  const files: string[] = [];
  const assessments: NonNullable<NuxtDoctorManifest["nitroVirtualPluginMounts"]> =
    Object.create(null);
  const virtual = options.virtual ?? {};
  const entries = Object.entries(virtual);
  const nitro2 =
    entries.length > 0 &&
    resolveRuntimeGraph(rootDir, "nuxt").packages.nitro?.version?.startsWith("2.");
  const resolved = new Map<string, unknown>();
  if (nitro2) {
    for (const [id, source] of entries) {
      resolved.set(id, source);
      resolved.set(resolve(id), source);
    }
  }
  for (const id of toArray(options.plugins)) {
    const key = Object.hasOwn(virtual, id)
      ? id
      : nitro2
        ? resolve("#nitro-internal-virtual", id)
        : undefined;
    if (key !== undefined && (nitro2 ? resolved.has(key) : Object.hasOwn(virtual, key))) {
      assessments[id] = assessVirtualPlugin(id, nitro2 ? resolved.get(key) : virtual[key]);
    } else {
      const path = resolveNitroAlias(id, options.alias ?? {});
      const file = evidence.resolveNitroRegistration?.(path);
      if (!file && isAbsolute(path)) incomplete = true;
      files.push(file ?? resolve(rootDir, id));
    }
  }
  return {
    nitroPlugins: files,
    nitroRegistrationResolutionIncomplete: incomplete || undefined,
    nitroVirtualPluginMounts: Object.keys(assessments).length ? assessments : undefined,
  };
}

function assessVirtualPlugin(id: string, source: unknown): "no-mounts" | "unknown" {
  if (typeof source !== "string") return "unknown";
  try {
    const { program, errors } = parseScriptSync(id, source, {
      lang: langFromFile(id),
      sourceType: "module",
    });
    if (errors.length) return "unknown";
    let hasPlugin = false;
    for (const statement of program.body) {
      if (statement.type === "EmptyStatement") continue;
      if (statement.type === "ExportDefaultDeclaration") {
        const plugin = statement.declaration;
        if (
          (plugin.type !== "FunctionDeclaration" &&
            plugin.type !== "ArrowFunctionExpression" &&
            plugin.type !== "FunctionExpression") ||
          plugin.params.length ||
          plugin.body?.type !== "BlockStatement" ||
          plugin.body.body.length
        )
          return "unknown";
        hasPlugin = true;
        continue;
      }
      if (statement.type !== "ExpressionStatement") return "unknown";
      const assignment = statement.expression;
      if (assignment.type !== "AssignmentExpression" || assignment.operator !== "=")
        return "unknown";
      const { left, right } = assignment;
      if (
        left.type !== "MemberExpression" ||
        left.object.type !== "Identifier" ||
        left.object.name !== "globalThis" ||
        (left.computed && !isStaticVirtualPluginKey(left.property))
      )
        return "unknown";
      if (right.type !== "Identifier" || right.name !== "undefined") {
        JSON.parse(source.slice(right.start, right.end));
      }
    }
    return hasPlugin ? "no-mounts" : "unknown";
  } catch {
    return "unknown";
  }
}

function isStaticVirtualPluginKey(key: Expression): boolean {
  if (key.type === "Literal") return typeof key.value === "string";
  if (key.type !== "CallExpression" || key.optional || key.arguments.length !== 1) return false;
  const {
    callee,
    arguments: [name],
  } = key;
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    !callee.optional &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Symbol" &&
    callee.property.type === "Identifier" &&
    callee.property.name === "for" &&
    name.type === "Literal" &&
    typeof name.value === "string"
  );
}

function normalizePluginFiles(
  rootDir: string,
  plugins: ReadonlyArray<string | { src?: string; file?: string }>,
): string[] {
  return plugins.flatMap((plugin) => {
    const file = typeof plugin === "string" ? plugin : (plugin.src ?? plugin.file);
    return file ? [resolve(rootDir, file)] : [];
  });
}

async function collectModuleSources(nuxt: NuxtManifestHost): Promise<NuxtModuleSource[]> {
  const sources: NuxtModuleSource[] = [];
  await nuxt.callHook?.("doctor:extendSources", sources);
  return sources;
}

async function collectExtensionEntries(nuxt: NuxtManifestHost): Promise<string[]> {
  // The hook is typed `string[]`, but hosts may also push `URL` objects.
  const entries: Array<string | URL> = [];
  await nuxt.callHook?.("doctor:extendExtensions", entries);
  const rootDir = resolve(nuxt.options.rootDir ?? process.cwd());
  const resolved: string[] = [];
  for (const entry of entries) {
    const value = entry instanceof URL ? entry.href : String(entry);
    let normalized: string;
    try {
      const path = await resolvePath(value.startsWith("file:") ? fileURLToPath(value) : value, {
        cwd: rootDir,
        alias: nuxt.options.alias ?? {},
        extensions: [".mjs", ".js", ".mts", ".ts"],
        fallbackToOriginal: true,
      });
      if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
        throw new Error("host entries must resolve to an existing absolute module file.");
      }
      normalized = normalize(path);
    } catch (error) {
      throw doctorInternalDiagnostics.DOC0029({
        entry: value,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    if (!resolved.includes(normalized)) resolved.push(normalized);
  }
  return resolved;
}

function normalizeModuleSource(source: NuxtModuleSource): NuxtModuleSource {
  return {
    ...source,
    root: resolve(source.root),
    packageDir: source.packageDir ? resolve(source.packageDir) : undefined,
    runtimeDirs: source.runtimeDirs?.map((dir) => resolve(dir)),
    appDirs: source.appDirs?.map((dir) => resolve(dir)),
  };
}

function serializableDoctorConfig(config: DoctorConfig = {}): DoctorConfig | undefined {
  const payload: DoctorConfig = {};
  if (config.extends !== undefined) payload.extends = config.extends;
  if (config.include !== undefined) payload.include = config.include;
  if (config.exclude !== undefined) payload.exclude = config.exclude;
  if (config.rules !== undefined) payload.rules = config.rules;
  if (config.overrides !== undefined) payload.overrides = config.overrides;
  if (config.suppressions !== undefined) payload.suppressions = config.suppressions;
  if (config.cache !== undefined) payload.cache = config.cache;
  if (config.score !== undefined) payload.score = config.score;
  return Object.keys(payload).length ? payload : undefined;
}

function redactRuntimeConfig(config: unknown): unknown {
  if (!config || typeof config !== "object") return config;
  return JSON.parse(
    JSON.stringify(config, (_key, value) => {
      if (typeof value === "string" && value.length > 0) return "<redacted>";
      return value;
    }),
  );
}
