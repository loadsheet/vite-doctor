import { relative } from "pathe";
import type { HookHandler, Plugin, ViteBuilder } from "vite";
import type { ViteDoctorSurfaceOptions } from "./plugin.js";
import type { HostImportResolver } from "./core/internal/host-imports.js";
import {
  buildImportResolver,
  type BuildContext,
  type BuildImports,
} from "./plugin-build-imports.js";
import type { SurfaceRunOutcome } from "./plugin-run.js";
import type { ServeDoctorRun } from "./plugin-serve.js";
import {
  captureNuxtAppSource,
  hookEnvironment,
  shouldRun,
  surfaceExtensions,
  surfaceRoot,
  surfaceRunInput,
  withHostPresentation,
  type BuildTarget,
  type HookConfig,
} from "./plugin-surface.js";
import {
  buildDiagnosticFingerprint,
  buildModuleFile,
} from "./rule-packs/vite/rules/build-evidence.js";

export interface PluginState {
  readonly options: ViteDoctorSurfaceOptions;
  readonly inspectBuild: boolean;
  config: HookConfig | undefined;
  ran: boolean;
  serveRun: ServeDoctorRun | undefined;
  buildReports: BuildReports;
  readonly watchReports: WeakMap<BuildTarget, BuildReports>;
  privateMaps: WeakSet<object>;
  stubResolutions: WeakMap<object, Map<string, string>>;
  buildImports: WeakMap<object, BuildImports>;
  readonly checkedTargets: WeakSet<BuildTarget>;
  readonly warningBudgets: WeakMap<Plugin, Set<string>>;
}

type BuildReports = ReturnType<typeof newBuildReports>;

export function newBuildReports() {
  return {
    pending: Promise.resolve(),
    reported: new Set<string>(),
    warnings: new Set<string>(),
  };
}

type Hook<Name extends keyof Plugin> = HookHandler<NonNullable<Plugin[Name]>>;
export type HookContext<Name extends keyof Plugin> = ThisParameterType<Hook<Name>>;
export type HookParameters<Name extends keyof Plugin> = Parameters<Hook<Name>>;

function sessionPlugin(state: PluginState, resolved: HookConfig) {
  return (
    resolved.environments &&
    resolved.plugins?.find((candidate) => state.warningBudgets.has(candidate))
  );
}

async function runBuild(
  state: PluginState,
  resolved: HookConfig,
  targets?: BuildTarget[],
  resolveImport?: HostImportResolver,
) {
  const { runSurfaceDoctor } = await import("./plugin-run.js");
  return runSurfaceDoctor(
    await withHostPresentation(surfaceRunInput(resolved, state.options, targets)),
    surfaceExtensions(resolved, state.options),
    resolveImport,
  );
}

function reportBuild(
  state: PluginState,
  resolved: HookConfig,
  outcome: SurfaceRunOutcome,
  fail: (message: string) => never,
  warnings?: Set<string>,
) {
  const { options } = state;
  const maxWarnings = options.maxWarnings;
  const session = maxWarnings === undefined ? undefined : sessionPlugin(state, resolved);
  const sessionWarnings = warnings ?? (session && state.warningBudgets.get(session));
  if (sessionWarnings) for (const warning of outcome.warningKeys) sessionWarnings.add(warning);
  const overBudget =
    sessionWarnings && maxWarnings !== undefined && sessionWarnings.size > maxWarnings;
  if ((outcome.shouldFail || overBudget) && (options.mode ?? "error") === "error") {
    fail(outcome.report || "Vite Doctor checks failed.");
  } else if (outcome.report) {
    if (outcome.hasFindings) resolved.logger.warn(outcome.report);
    else resolved.logger.info(outcome.report);
  }
}

export async function buildAppHandler(
  state: PluginState,
  context: HookContext<"buildApp">,
  builder: ViteBuilder,
  plugin: Plugin,
  buildApp: Plugin["buildApp"],
) {
  const { options } = state;
  if (options.enabled === false || !shouldRun(options.run ?? "build", "build")) return;
  const targets = Object.values(builder.environments);
  const configuredPlugin = sessionPlugin(state, builder.config) ?? plugin;
  if (
    targets.length === 0 ||
    targets.some(
      (target) =>
        target.config.build.watch ||
        target.isBuilt !== false ||
        !target.plugins.includes(configuredPlugin),
    ) ||
    builder.config.plugins.some((plugin) => plugin.buildApp && plugin.buildApp !== buildApp)
  )
    return;
  const outcome = await runBuild(state, builder.config, targets);
  if (outcome.needsHostImportResolution) return;
  reportBuild(state, builder.config, outcome, (message) => context.error(message));
  for (const target of targets) state.checkedTargets.add(target);
}

export async function configResolved(state: PluginState, resolved: HookConfig, plugin: Plugin) {
  const { options } = state;
  state.config = resolved;
  await captureNuxtAppSource(resolved);
  state.ran = false;
  state.buildReports = newBuildReports();
  state.privateMaps = new WeakSet();
  state.stubResolutions = new WeakMap();
  state.buildImports = new WeakMap();
  const { plugins } = resolved;
  if (
    resolved.command !== "build" ||
    options.maxWarnings === undefined ||
    !resolved.environments ||
    !plugins
  )
    return;
  const index = plugins.indexOf(plugin);
  if (index < 0) return;
  const session: Plugin = { ...plugin };
  state.warningBudgets.set(session, new Set());
  // Vite types the resolved plugins readonly; the build reads this array, so the swap must be in place.
  (plugins as Plugin[])[index] = session;
}

export async function buildStart(state: PluginState, context: HookContext<"buildStart">) {
  const { options } = state;
  const target = hookEnvironment(context);
  if (options.enabled === false) return;
  const resolved = target?.getTopLevelConfig() ?? state.config;
  if (!resolved || !shouldRun(options.run ?? "build", resolved.command)) return;

  if (resolved.command === "serve") {
    const run = state.serveRun;
    if (state.ran || run?.server.config !== resolved) return;
    state.ran = true;
    run.startAfterListening();
    return;
  }
  const watch = target && context.meta.watchMode ? newBuildReports() : undefined;
  if (target && watch) state.watchReports.set(target, watch);
  if (!watch && (target ? state.checkedTargets.has(target) : state.ran)) return;
  const outcome = await runBuild(state, resolved, target ? [target] : undefined);
  if (outcome.needsHostImportResolution && typeof context.getModuleInfo === "function") {
    state.buildImports.set(target ?? resolved, new Map());
  } else {
    reportBuild(state, resolved, outcome, (message) => context.error(message), watch?.warnings);
  }
  if (watch) return;
  if (target) state.checkedTargets.add(target);
  else state.ran = true;
}

export async function buildEnd(
  state: PluginState,
  context: BuildContext,
  error: Error | undefined,
) {
  const target = hookEnvironment(context);
  const resolved = target?.getTopLevelConfig() ?? state.config;
  if (resolved?.command !== "build") return;
  const key = target ?? resolved;
  const imports = state.buildImports.get(key);
  if (!imports) return;
  state.buildImports.delete(key);
  if (error) return;
  const outcome = await runBuild(
    state,
    resolved,
    target ? [target] : undefined,
    buildImportResolver(context, imports),
  );
  reportBuild(
    state,
    resolved,
    outcome,
    (message) => context.error(message),
    target && state.watchReports.get(target)?.warnings,
  );
}

export function outputOptions(
  state: PluginState,
  context: HookContext<"outputOptions">,
  output: HookParameters<"outputOptions">[0],
  plugin: Plugin,
): ReturnType<Hook<"outputOptions">> {
  const env = hookEnvironment(context);
  if (
    !state.inspectBuild ||
    !context.meta.rolldownVersion ||
    context.meta.watchMode ||
    env?.config.consumer !== "client" ||
    output.sourcemap ||
    (output.plugins && !(Array.isArray(output.plugins) && output.plugins.length === 0)) ||
    env.plugins.findLast(
      ({ outputOptions }) => typeof outputOptions === "object" && outputOptions.order === "post",
    )?.outputOptions !== plugin.outputOptions
  )
    return;
  state.privateMaps.add(env);
  return { ...output, sourcemap: "hidden" };
}

export async function generateBundle(
  state: PluginState,
  context: HookContext<"generateBundle">,
  output: HookParameters<"generateBundle">[0],
  bundle: HookParameters<"generateBundle">[1],
) {
  const { options } = state;
  if (!state.inspectBuild || !context.meta.rolldownVersion) return;
  const env = hookEnvironment(context);
  if (env?.config.consumer !== "client") return;
  const resolved = env.getTopLevelConfig();
  const { collectBuildEnvironment } = await import("./plugin-build-evidence.js");
  const { environment, missingMapIds } = collectBuildEnvironment(
    context,
    output,
    bundle,
    resolved.root,
    env.name,
    state.privateMaps.delete(env) && output.sourcemap === "hidden",
    state.stubResolutions.get(env),
  );
  if (!environment.browserStubReads.length && !missingMapIds.size) return;

  const watch = state.watchReports.get(env);
  const reports = watch ?? state.buildReports;
  return (reports.pending = reports.pending.then(async () => {
    const evidence = { root: resolved.root, environments: [environment] };
    const extensions = surfaceExtensions(resolved, options);
    const { hasEnabledBuildEvidenceCandidate, runBuildEvidenceDoctor } =
      await import("./plugin-run.js");
    if (
      missingMapIds.size &&
      (await hasEnabledBuildEvidenceCandidate(
        surfaceRunInput(resolved, options, undefined, evidence),
        extensions,
        missingMapIds,
      ))
    ) {
      resolved.logger.warnOnce(
        `[vite-doctor] VITE0033 verification skipped for client output in ${env.name}: ` +
          'source maps are unavailable. Set build.sourcemap: "hidden" to enable verification.',
      );
    }
    const doctorRoot = surfaceRoot(resolved, options);
    environment.browserStubReads = environment.browserStubReads.filter(({ id }) => {
      const file = buildModuleFile(evidence, id);
      return (
        file &&
        !reports.reported.has(buildDiagnosticFingerprint(relative(doctorRoot, file), env.name))
      );
    });
    if (!environment.browserStubReads.length) return;
    const outcome = await runBuildEvidenceDoctor(
      await withHostPresentation(surfaceRunInput(resolved, options, undefined, evidence)),
      extensions,
    );
    if (!outcome.diagnostics.length) return;
    for (const diagnostic of outcome.diagnostics) reports.reported.add(diagnostic.id);
    reportBuild(state, resolved, outcome, (message) => context.error(message), watch?.warnings);
  }));
}
