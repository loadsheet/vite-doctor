import { isAbsolute, resolve } from "pathe";
import type { BuildEnvironment, ResolvedConfig } from "vite";
import type { DoctorConfig, DoctorExtensionInput, DoctorPluginApi } from "./core/index.js";
import { selectDoctorPresentation } from "./core/internal/agent-runtime.js";
import type { ViteDoctorSurfaceOptions } from "./plugin.js";
import type { SurfaceReportInput, SurfaceRunInput } from "./plugin-run.js";
import type { ViteBuildEvidence } from "./rule-packs/vite/rules/build-evidence.js";

export type BuildTarget = Pick<BuildEnvironment, "name" | "config">;

const nuxtAppSources = new WeakMap<ResolvedConfig, { root: string; appDir: string }>();

export async function withHostPresentation(input: SurfaceRunInput): Promise<SurfaceReportInput> {
  const { format, reader } = selectDoctorPresentation(input.options.format);
  return { ...input, presentation: { format, reader } };
}

export function surfaceRoot(config: ResolvedConfig, options: ViteDoctorSurfaceOptions) {
  return options.root ? resolve(config.root, options.root) : config.root;
}

export function surfaceConfig(
  config: ResolvedConfig,
  options: ViteDoctorSurfaceOptions,
): DoctorConfig | undefined {
  return options.config ?? config.doctor;
}

export function surfaceRunInput(
  config: ResolvedConfig,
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
  config: ResolvedConfig,
  options: ViteDoctorSurfaceOptions,
): DoctorExtensionInput[] {
  return [...(options.extensions ?? []), ...hostPluginExtensions(config)];
}

function hostPluginExtensions(config: ResolvedConfig): DoctorExtensionInput[] {
  return (config.plugins ?? []).flatMap((plugin) => {
    // Vite types a plugin's api as any; other plugins may expose a Doctor API there.
    const api = (plugin.api as { doctor?: Partial<DoctorPluginApi> } | undefined)?.doctor;
    return Array.isArray(api?.extensions) ? api.extensions : [];
  });
}

function viteInventory(config: ResolvedConfig) {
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

export async function captureNuxtAppSource(config: ResolvedConfig) {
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

function viteRuntimeEvidence(config: ResolvedConfig, targets?: BuildTarget[]) {
  const prefixes = config.envPrefix ?? "VITE_";
  const namedEnvironments = Object.entries(config.environments ?? {});
  const environments = namedEnvironments.map(([, environment]) => environment);
  const hasResolvedConsumers = environments.every(
    ({ consumer }) => consumer === "client" || consumer === "server",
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
  return {
    buildSsr: Boolean(config.build?.ssr),
    nuxtAppSource: nuxtAppSources.get(config),
    clientEnvAvailable:
      !config.build?.ssr ||
      (config.environments?.client?.consumer === "client" &&
        config.environments.client.build?.ssr === false),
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
