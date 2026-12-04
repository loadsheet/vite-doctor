import type {
  DoctorConfig,
  DoctorExtensionInput,
  DoctorRunOptions,
  DoctorSerializableConfig,
} from "./core/index.js";
import type { Plugin } from "vite";
import {
  buildAppHandler,
  buildEnd,
  buildStart,
  configResolved,
  generateBundle,
  newBuildReports,
  outputOptions,
  type PluginState,
} from "./plugin-build.js";
import { resolveId, type CachedResolution } from "./plugin-build-imports.js";
import { ServeDoctorRun } from "./plugin-serve.js";
import { hookEnvironment, shouldRun } from "./plugin-surface.js";
import { wantsBuildEvidence } from "./rule-packs/vite/rules/build-evidence.js";

export interface ViteDoctorSurfaceOptions {
  enabled?: boolean;
  run?: "build" | "serve" | "both";
  mode?: "warn" | "error";
  root?: string;
  framework?: "auto" | "vite" | "vue" | "nitro" | "nuxt";
  /** Doctor config for this plugin. When unset, the plugin uses the `doctor` key of the Vite config. */
  config?: DoctorConfig;
  extends?: DoctorRunOptions["extends"];
  /** Explicit Doctor Extensions. Extensions exposed by other Vite plugins through `api.doctor` attach automatically. */
  extensions?: DoctorExtensionInput[];
  rules?: string;
  /** Report only Diagnostics on lines changed since the merge base with this Git ref, like `--since`. */
  since?: string;
  /** Report only Diagnostics on lines changed against `HEAD`, untracked files included, like `--changed`. */
  changed?: boolean;
  severity?: "error" | "warn" | "info";
  maxWarnings?: number;
  cache?: boolean;
  format?: DoctorRunOptions["format"];
  /**
   * Report Budget of the text or agent report in characters, 8,000 when unset. `Infinity` prints
   * the whole report.
   */
  maxChars?: number;
}

// vite-plus types its defineConfig() against its own copy of Vite, so the key only type-checks
// there when the project's `vite` resolves to that copy. tests/packed-cli.mjs covers both.
declare module "vite" {
  interface UserConfig {
    /**
     * Doctor config for this project. The `vite-doctor` CLI reads it without running vite.config,
     * so keep it a literal, optionally wrapped in `defineDoctorConfig()`. The `doctor()` plugin
     * uses it when its own `config` option is not set.
     */
    doctor?: DoctorSerializableConfig;
  }
}

export function doctor(options: ViteDoctorSurfaceOptions = {}): Plugin {
  if ("mcp" in options) {
    throw new Error(
      "The Vite Doctor plugin's mcp option was removed. Remove it from doctor() and run `npx is-mcp-ok <url>` to check a running MCP server.",
    );
  }
  const state: PluginState = {
    options,
    inspectBuild:
      options.enabled !== false &&
      shouldRun(options.run ?? "build", "build") &&
      wantsBuildEvidence(options.rules),
    config: undefined,
    ran: false,
    serveRun: undefined,
    buildReports: newBuildReports(),
    watchReports: new WeakMap(),
    privateMaps: new WeakSet(),
    stubResolutions: new WeakMap(),
    buildImports: new WeakMap(),
    checkedTargets: new WeakSet(),
    warningBudgets: new WeakMap(),
  };

  const buildApp = {
    order: "post",
    handler(builder): Promise<void> {
      return buildAppHandler(state, this, builder, plugin, buildApp);
    },
  } satisfies NonNullable<Plugin["buildApp"]>;

  const plugin: Plugin = {
    name: "vite-doctor",
    sharedDuringBuild: options.maxWarnings !== undefined,
    configResolved(resolved) {
      return configResolved(state, resolved, plugin);
    },
    configureServer(server) {
      if (options.enabled === false || !shouldRun(options.run ?? "build", "serve")) return;
      // Nuxt's serial dev builds pair the client dev server with an SSR-only companion server.
      if (server.config.build.ssr) return;
      state.serveRun?.cancel();
      state.serveRun = new ServeDoctorRun(server, options);
    },
    buildStart() {
      return buildStart(state, this);
    },
    buildEnd(error) {
      return buildEnd(state, this, error);
    },
    shouldTransformCachedModule({
      id,
      resolvedSources,
    }: {
      id: string;
      resolvedSources?: Record<string, CachedResolution>;
    }) {
      const key = hookEnvironment(this) ?? state.config;
      const imports = key && state.buildImports.get(key);
      if (imports && resolvedSources) imports.set(id, new Map(Object.entries(resolvedSources)));
    },
    resolveId: {
      order: "pre",
      handler(source, importer, context) {
        return resolveId(state, this, source, importer, context);
      },
    },
    outputOptions: {
      order: "post",
      handler(output) {
        return outputOptions(state, this, output, plugin);
      },
    },
    generateBundle: {
      order: "post",
      handler(output, bundle) {
        return generateBundle(state, this, output, bundle);
      },
    },
    buildApp,
    closeBundle() {
      if (
        state.serveRun &&
        (hookEnvironment(this)?.getTopLevelConfig() ?? state.config) ===
          state.serveRun.server.config
      ) {
        state.serveRun.cancel();
        state.serveRun = undefined;
      }
    },
  };
  return plugin;
}
