import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getLayerDirectories, resolvePath } from "nuxt/kit";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "pathe";
import type { Import } from "unimport";
import type { DoctorConfig, NuxtDoctorManifest, NuxtModuleSource } from "../../../core/index.js";
import { doctorInternalDiagnostics } from "../../../core/internal-diagnostic-handles.js";
import { autoRegisteredNuxtLayers } from "../../../core/internal/nuxt-config.js";
import { nitroStorageInputs } from "../../../core/internal/nuxt-inventory.js";
import { parseScriptSync } from "../../../core/internal/script.js";
import {
  mergeAutoImportEntries,
  normalizeAutoImports,
  scanImportDirs,
  serializeImportTransform,
  serializeKeyedComposables,
} from "./auto-imports.js";
import type { NuxtDoctorEvidence, NuxtManifestHost } from "./evidence.js";
import { nitroPluginEvidence } from "./nitro.js";
import {
  clientOnlyRoutePages,
  flattenPages,
  hasRootPageRouter,
  serializeMiddleware,
} from "./pages.js";
import {
  asNuxt,
  isRegistrationMode,
  normalizeDirs,
  normalizePluginFiles,
  readKey,
  readText,
  toArray,
} from "./shared.js";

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
    cssFiles: cssFiles(nuxt.options.css, nuxt.options.alias, rootDir),
    appScanRoots: [srcDir],
    sharedScanRoots: [
      resolve(rootDir, "shared/utils"),
      resolve(rootDir, "shared/types"),
      ...normalizeDirs(rootDir, toArray(nitroImports ? nitroImports.dirs : undefined)),
    ],
  };
}

const lastManifestWrite: { path: string; signature: string; generatedAt?: string } = {
  path: "",
  signature: "",
};

function nuxtConfigModifiedAt(root: string): number | undefined {
  for (const extension of ["ts", "mts", "js", "mjs", "cjs", "cts"]) {
    const file = join(root, `nuxt.config.${extension}`);
    if (existsSync(file)) return statSync(file).mtimeMs;
  }
  return undefined;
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

export async function collectModuleSources(nuxt: NuxtManifestHost): Promise<NuxtModuleSource[]> {
  const sources: NuxtModuleSource[] = [];
  await nuxt.callHook?.("doctor:extendSources", sources);
  return sources;
}

export async function collectExtensionEntries(nuxt: NuxtManifestHost): Promise<string[]> {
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

// Aliased entries such as `~/assets/main.css` become paths; package specifiers stay as written.
function cssFiles(
  css: ReadonlyArray<unknown> | undefined,
  aliases: Record<string, string | undefined> | undefined,
  rootDir: string,
): string[] {
  return (css ?? []).flatMap((entry) => {
    if (typeof entry !== "string") return [];
    const alias = Object.keys(aliases ?? {})
      .filter((name) => entry === name || entry.startsWith(`${name}/`))
      .toSorted((left, right) => right.length - left.length)[0];
    const target = alias && aliases?.[alias];
    return [target ? resolve(rootDir, target, `.${entry.slice(alias.length)}`) : entry];
  });
}
