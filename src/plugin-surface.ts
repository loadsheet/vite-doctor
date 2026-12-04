import { isAbsolute, resolve } from "pathe";
import type {
  BuildEnvironment,
  DevEnvironment,
  Environment,
  ResolvedConfig,
  ViteDevServer,
} from "vite";
import type { DoctorConfig, DoctorExtensionInput, DoctorPluginApi } from "./core/index.js";
import { selectDoctorPresentation } from "./core/internal/agent-runtime.js";
import type { ViteDoctorSurfaceOptions } from "./plugin.js";
import type { SurfaceReportInput, SurfaceRunInput } from "./plugin-run.js";
import type { ViteBuildEvidence } from "./rule-packs/vite/rules/build-evidence.js";

export type BuildTarget = Pick<BuildEnvironment, "name" | "config">;

type HookEnvironmentOptions = Pick<BuildTarget["config"], "consumer" | "define"> & {
  resolve: Pick<BuildTarget["config"]["resolve"], "extensions">;
  build?: Partial<Pick<BuildTarget["config"]["build"], "ssr">>;
};

/**
 * The Vite config as the hooks may receive it. Vite before 6 resolves no `environments`, and a host
 * that calls the hooks itself may pass little more than `root`, `command`, and `logger`.
 */
export type HookConfig = Pick<ResolvedConfig, "root" | "command" | "logger"> &
  Partial<Omit<ResolvedConfig, "resolve" | "build" | "environments">> & {
    resolve?: Partial<Pick<ResolvedConfig["resolve"], "alias" | "extensions">>;
    build?: Partial<Pick<ResolvedConfig["build"], "ssr">>;
    environments?: Record<string, HookEnvironmentOptions>;
  };

/** The hook context's environment, which Vite before 6 does not set. */
export function hookEnvironment(context: { environment?: Environment }): Environment | undefined {
  return context.environment;
}

/** The dev server's environments, which Vite before 6 does not have. */
export function devEnvironments(server: {
  environments?: ViteDevServer["environments"];
}): DevEnvironment[] {
  return Object.values(server.environments ?? {});
}

function environmentOptions(config: HookConfig, name: string): HookEnvironmentOptions | undefined {
  return config.environments?.[name];
}

const nuxtAppSources = new WeakMap<HookConfig, { root: string; appDir: string }>();

export async function withHostPresentation(input: SurfaceRunInput): Promise<SurfaceReportInput> {
  const { format, reader } = selectDoctorPresentation(input.options.format);
  return { ...input, presentation: { format, reader } };
}

export function surfaceRoot(config: HookConfig, options: ViteDoctorSurfaceOptions) {
  return options.root ? resolve(config.root, options.root) : config.root;
}

export function surfaceConfig(
  config: HookConfig,
  options: ViteDoctorSurfaceOptions,
): DoctorConfig | undefined {
  return options.config ?? config.doctor;
}

export function surfaceRunInput(
  config: HookConfig,
  options: ViteDoctorSurfaceOptions,
  targets?: BuildTarget[],
  build?: ViteBuildEvidence,
) {
  return {
    options: {
      root: surfaceRoot(config, options),
      framework: options.framework ?? "auto",
      config: surfaceConfig(config, options),
      extends: options.extends,
      rules: options.rules,
      since: options.since,
      changed: options.changed,
      severity: options.severity,
      maxWarnings: options.maxWarnings,
      cache: options.cache ?? true,
      format: options.format,
      maxChars: options.maxChars,
    },
    vite: {
      inventory: viteInventory(config),
      evidence: { ...viteRuntimeEvidence(config, targets), ...(build ? { build } : {}) },
    },
  } satisfies SurfaceRunInput;
}

export function surfaceExtensions(
  config: HookConfig,
  options: ViteDoctorSurfaceOptions,
): DoctorExtensionInput[] {
  return [...(options.extensions ?? []), ...hostPluginExtensions(config)];
}

function hostPluginExtensions(config: HookConfig): DoctorExtensionInput[] {
  return (config.plugins ?? []).flatMap((plugin) => {
    // Vite types a plugin's api as any; other plugins may expose a Doctor API there.
    const api = (plugin.api as { doctor?: Partial<DoctorPluginApi> } | undefined)?.doctor;
    return Array.isArray(api?.extensions) ? api.extensions : [];
  });
}

function viteInventory(config: HookConfig) {
  return {
    root: config.root,
    command: config.command,
    mode: config.mode,
    base: config.base,
    publicDir: config.publicDir,
    envDir: config.envDir,
    aliases: (config.resolve?.alias ?? []).map(({ find, replacement }) => ({ find, replacement })),
    plugins: config.plugins?.map((plugin) => plugin.name).filter(Boolean) ?? [],
  };
}

export async function captureNuxtAppSource(config: HookConfig) {
  if (!config.plugins?.some(({ name }) => name === "nuxt:environments")) return;
  try {
    const { tryUseNuxt } = await import("nuxt/kit");
    const options = tryUseNuxt()?.options;
    if (options && isAbsolute(options.rootDir) && isAbsolute(options.srcDir)) {
      nuxtAppSources.set(config, {
        root: resolve(options.rootDir),
        appDir: resolve(options.srcDir),
      });
    }
  } catch {
    return;
  }
}

function viteRuntimeEvidence(config: HookConfig, targets?: BuildTarget[]) {
  const prefixes = config.envPrefix ?? "VITE_";
  const namedEnvironments = Object.entries(config.environments ?? {});
  const environments = namedEnvironments.map(([, environment]) => environment);
  // Another plugin can clear an environment's resolved consumer; exposure evidence then stays off.
  const consumers: Array<string | undefined> = environments.map(({ consumer }) => consumer);
  const hasResolvedConsumers = consumers.every(
    (consumer) => consumer === "client" || consumer === "server",
  );
  const defineKeys = [
    ...new Set([
      ...Object.keys(config.define ?? {}),
      ...environments
        .filter(({ consumer }) => consumer === "client")
        .flatMap((environment) => Object.keys(environment.define ?? {})),
    ]),
  ];
  const importEnvironments = targets
    ? targets.map(({ name, config }) => [name, config] as const)
    : namedEnvironments;
  const importResolution = Object.fromEntries(
    importEnvironments.map(([name, { consumer, resolve }]) => [
      name,
      { consumer, extensions: resolve.extensions },
    ]),
  );
  const extensions = config.resolve?.extensions;
  if (!importEnvironments.length && extensions) {
    if (config.command === "serve" || !config.build?.ssr) {
      importResolution.client = { consumer: "client", extensions };
    }
    if (config.command === "serve" || config.build?.ssr) {
      importResolution.ssr = { consumer: "server", extensions };
    }
  }
  const client = environmentOptions(config, "client");
  return {
    buildSsr: Boolean(config.build?.ssr),
    nuxtAppSource: nuxtAppSources.get(config),
    clientEnvAvailable:
      !config.build?.ssr || (client?.consumer === "client" && client.build?.ssr === false),
    clientHmr:
      config.command === "serve" && config.server
        ? { root: config.root, enabled: config.server.hmr !== false }
        : undefined,
    ssrExternal: config.ssr?.external ?? [],
    ssrNoExternal: config.ssr?.noExternal ?? [],
    importResolution: {
      root: config.root,
      environments: importResolution,
      aliases: config.resolve?.alias?.map(({ find, replacement, customResolver }) => ({
        find: typeof find === "string" ? find : { source: find.source, flags: find.flags },
        replacement: customResolver ? undefined : replacement,
      })),
    },
    envExposure: hasResolvedConsumers
      ? {
          root: config.root,
          prefixes: typeof prefixes === "string" ? [prefixes] : [...prefixes],
          defineKeys: defineKeys
            .filter((key) => key.startsWith("import.meta.env."))
            .map((key) => key.slice("import.meta.env.".length)),
          hasObjectDefine:
            defineKeys.includes("import.meta.env") || defineKeys.includes("import.meta"),
        }
      : undefined,
  };
}

export function shouldRun(
  run: NonNullable<ViteDoctorSurfaceOptions["run"]>,
  command: "build" | "serve",
) {
  if (run === "both") return true;
  return run === command;
}
