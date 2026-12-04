import { existsSync, readFileSync, statSync } from "node:fs";
import { getCallSites } from "node:util";
import { getLayerDirectories, resolveIgnorePatterns } from "nuxt/kit";
import type { Nuxt, NuxtApp, NuxtPage, TSReference } from "nuxt/schema";
import { isAbsolute, join, relative, resolve } from "pathe";
import { resolveAlias as resolveNitroAlias } from "pathe/utils";
import type { DoctorConfig } from "../../../core/index.js";
import { nuxtAppInputSignature } from "../../../core/internal/nuxt-app-inputs.js";
import { nuxtServerInventory } from "../../../core/internal/runtime-graph.js";
import { sha256 } from "../../../core/internal/utils.js";
import type { NuxtAppInventoryInputs } from "../../../core/primitives.js";
import { appRegistration } from "./app-registration.js";
import type {
  NitroHandler,
  NitroInstanceView,
  ResolvedPageSource,
  SetupState,
} from "./evidence.js";
import { collectExtensionEntries, collectModuleSources, writeManifest } from "./manifest.js";
import { captureCssRegistrationInputs } from "./css-evidence.js";
import {
  captureNitroAutoImports,
  createNitroRegistrationResolver,
  nitroTaskEvidencePlugin,
} from "./nitro.js";
import {
  capturePageInputs,
  captureRouteDiscoveryInputs,
  clientOnlyRouteInputs,
  dynamicRouteFields,
  flattenPages,
  flattenResolvedPages,
  pageDiscoveryPatterns,
  serializeRoutes,
} from "./pages.js";
import { toArray } from "./shared.js";

export async function setupNuxtDoctor(options: DoctorConfig, nuxt: Nuxt) {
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
    for (const route of ctx.routes) evidence.prerenderRoutes.add(route);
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
  const { nuxt, host, evidence } = state;
  evidence.clientOnlyRouteInputs = clientOnlyRouteInputs(host);
  evidence.cssRegistrationInputs = captureCssRegistrationInputs(nuxt.options, nuxt.options.rootDir);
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
  if ((nitro.meta?.majorVersion ?? 2) >= 3) {
    nitro.hooks.hook("build:config", captureHandlers);
  } else {
    nitro.hooks.hook("rollup:before", async (_nitro, config) => {
      evidence.nitroTaskHandlers = undefined;
      if (
        config &&
        nitro.options.experimental?.tasks &&
        evidence.nitroAutoImports?.nitroAutoImportEnabled
      ) {
        (config.plugins ??= []).push(nitroTaskEvidencePlugin(evidence));
      }
      await captureHandlers();
    });
  }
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
