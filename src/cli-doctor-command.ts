import { readFileSync } from "node:fs";
import type { cac } from "cac";
import { dirname, relative, resolve } from "pathe";
import {
  createReport,
  reportStatus,
  type DoctorReportContext,
  type DoctorReportFormat,
  type DoctorRunOptions,
} from "./core/index.js";
import { selectDoctorPresentation } from "./core/internal/agent-runtime.js";
import { applyDoctorOptions } from "./core/internal/cli.js";
import { evidenceSourceFlags, evidenceSourceInputs } from "./core/internal/evidence-sources.js";
import { githubAnnotations } from "./core/internal/github-annotations.js";
import type { prepareViteDoctorEvidenceSources } from "./doctor.js";
import { DOCTOR_PROCESS_ENV } from "./doctor-process/protocol.js";
import {
  createCliConfigError,
  declarativeConfig,
  isLoadedConfigValidationError,
  loadCliConfig,
} from "./cli-config.js";
import {
  applyHostExtensions,
  formatFlag,
  hostExtensionsHelp,
  isDirectory,
  reportCliError,
  runReportFormats,
  validateCliRunOptions,
  validateReportBudget,
  writeCliError,
  type CliSurfaceOptions,
} from "./cli-options.js";
import { writeStdout } from "./cli-stdout.js";
import { stringOrUndefined } from "./core/internal/utils.js";
import { compareWithSavedReport } from "./core/reports/compare.js";

const sourceArgumentBoundary = "--doctorSourceArgument=1";

export type EvidenceArgs = { reserved: Set<string>; source: Map<string, string[]> };

export function splitEvidenceSourceArgs(
  cli: ReturnType<typeof cac>,
  args: string[],
): EvidenceArgs & { builtin: string[] } {
  const reserved = new Set(["--version", "-v"]);
  for (const command of [cli.globalCommand, ...cli.commands]) {
    for (const option of command.options) {
      for (const flag of option.rawName.split(/[,\s]+/)) {
        if (flag.startsWith("-")) reserved.add(flag);
      }
    }
  }
  const builtin: string[] = [];
  const source = new Map<string, string[]>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      builtin.push(...args.slice(index));
      break;
    }
    const equals = arg.indexOf("=");
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    if (!flag.startsWith("-") || flag === "-" || reserved.has(flag)) {
      builtin.push(arg);
      continue;
    }
    const next = args.at(index + 1);
    const value =
      equals !== -1
        ? arg.slice(equals + 1)
        : next?.startsWith("-") || next === undefined
          ? ""
          : args[++index];
    const values = source.get(flag);
    if (values) values.push(value);
    else source.set(flag, [value]);
    builtin.push(sourceArgumentBoundary);
  }
  return { builtin, reserved, source };
}

export function unknownOption(flag: string): Error {
  return new Error(`Unknown option \`${flag}\``);
}

function applyEvidenceSourceArgs(
  { sources, runOptions }: Awaited<ReturnType<typeof prepareViteDoctorEvidenceSources>>,
  { reserved, source }: EvidenceArgs,
) {
  const declarations = evidenceSourceFlags(sources);
  const known = new Set<string>();
  for (const { flag, source: owner } of declarations) {
    if (reserved.has(flag))
      throw new Error(`Evidence Source "${owner.name}" declares built-in option ${flag}.`);
    if (known.has(flag))
      throw new Error(`Evidence Source option ${flag} is declared more than once.`);
    known.add(flag);
  }
  for (const flag of source.keys()) if (!known.has(flag)) throw unknownOption(flag);
  const inputs = evidenceSourceInputs(declarations, source);
  if (inputs) {
    runOptions.sources = { ...runOptions.sources, ...inputs };
    runOptions.evidenceSourceCliFlags = source;
  }
  return runOptions;
}

export function addDoctorRunCommand(
  cli: ReturnType<typeof cac>,
  args: string[],
  cwd: string,
  surface: CliSurfaceOptions,
  setExitCode: (code: number) => void,
  evidenceArgs: () => EvidenceArgs,
  rerun: (args: string[]) => Promise<number>,
): void {
  const command = cli
    .command("[path]", "Run Doctor diagnostics.")
    .option("--changed", "Report diagnostics on changed lines.")
    .option(
      "--analyses <analyses>",
      "Comma-separated analyses: dead-code, graph, dupes, or health.",
    )
    .option("--profile", "Include timings.")
    .option("--new-only", "Only report diagnostics absent from the baseline.")
    .option("--cache", "Use the persistent analysis cache (default: on).")
    .option("--no-cache", "Disable the persistent analysis cache for this run.")
    .option("--fix", "Apply safe edit plans and verify the result.")
    .option("--unsafe-fix", "Apply unsafe edit plans and verify the result.")
    .option("--max-warnings <count>", "Maximum warnings before failure.")
    .option("--framework <framework>", "Framework override: vite, vue, nitro, or nuxt.")
    .option("--rules <rules>", "Comma-separated Rule selectors.")
    .option("--severity <severity>", "Minimum severity: error, warn, or info.")
    .option("--extends <extends>", "Comma-separated rule-pack presets, auto, or strict.")
    .option("--strict", "Select the strict preset of every activated Rule Pack (--extends strict).")
    .option("--since <ref>", "Report diagnostics on lines changed since a Git ref.")
    .option("--baseline <file>", "Diagnostic baseline file.")
    .option("--update-baseline", "Write current Diagnostic fingerprints to the baseline file.")
    .option(
      "--compare <report>",
      "Set the run against a saved JSON report with the same preset, scope, and evidence.",
    )
    .option("--format <format>", "Output: text, json, sarif, or agent.")
    .option(
      "--max-chars <count>",
      "Report Budget of text and agent reports in characters (default: 8000).",
    )
    .option("--full", "Print the whole text or agent report, without a Report Budget.")
    .option("--config <path>", "Explicitly load an executable Doctor config.")
    .option("--host-extensions", hostExtensionsHelp)
    .option("--watch", "Rerun Doctor when project files change.")
    .option(
      "--server",
      `Run through the long-lived Doctor process (or set ${DOCTOR_PROCESS_ENV}=1).`,
    )
    .option("--no-server", "Run in this process even when the Doctor process is enabled.")
    .action(async (path = ".", options) => {
      const explicitFormat = formatFlag(options.format, runReportFormats);
      const { format, reader, detectedAgent, automatic } = selectDoctorPresentation(explicitFormat);
      const root = resolve(cwd, path);
      const readable = isDirectory(root);
      if ((!options.watch || !readable) && automatic && process.stderr.isTTY) {
        process.stderr.write(
          `vite-doctor: agent report for ${detectedAgent}; --format text prints the text report\n`,
        );
      }
      if (!readable) {
        writeCliError(`No readable directory found at ${root}`, format);
        setExitCode(2);
        return;
      }
      const runOptions: DoctorRunOptions = { root, format };
      applyDoctorOptions(runOptions, options);
      applyHostExtensions(runOptions, surface, options);
      validateCliRunOptions(runOptions);
      validateReportBudget(options, format);
      const compareFile = stringOrUndefined(options.compare);
      if (compareFile && format === "sarif")
        throw new Error("--compare applies to text, json, and agent reports.");
      if (compareFile && (runOptions.fix || runOptions.unsafeFix || runOptions.updateBaseline))
        throw new Error(
          "--compare cannot be combined with --fix, --unsafe-fix, or --update-baseline.",
        );
      const compare = compareFile
        ? readSavedReport(resolve(cwd, compareFile), compareFile)
        : undefined;
      const parsedEvidenceArgs = evidenceArgs();
      const report = {
        cwd,
        formatFlag: explicitFormat,
        reader,
      };
      const explicitConfig = stringOrUndefined(options.config);
      const declarative = explicitConfig ? undefined : declarativeConfig(root);
      const configFile = explicitConfig ? resolve(root, explicitConfig) : declarative?.file;
      runOptions.config = explicitConfig
        ? await loadCliConfig(root, explicitConfig)
        : declarative?.config;
      if (declarative?.file === resolve(root, "doctor.config.json")) {
        runOptions.declarativeConfigFile = declarative.file;
      }
      const attributeConfigError = (error: unknown) => {
        if (configFile && isLoadedConfigValidationError(error, runOptions)) {
          return createCliConfigError(configFile, error);
        }
        return error;
      };
      let preparation:
        | { prepared: Awaited<ReturnType<typeof prepareViteDoctorEvidenceSources>> }
        | { error: unknown }
        | undefined;
      if (
        parsedEvidenceArgs.source.size ||
        runOptions.config?.extensions?.length ||
        runOptions.hostExtensions
      ) {
        const { prepareViteDoctorEvidenceSources } = await import("./doctor.js");
        preparation = await prepareViteDoctorEvidenceSources(runOptions).then(
          (prepared) => ({ prepared }),
          (error: unknown) => ({ error: attributeConfigError(error) }),
        );
      }
      const prepared =
        preparation && "prepared" in preparation
          ? applyEvidenceSourceArgs(preparation.prepared, parsedEvidenceArgs)
          : undefined;
      const run = async () => {
        if (preparation && "error" in preparation) throw preparation.error;
        return runDoctorCommand(
          runOptions,
          format,
          explicitConfig,
          report,
          prepared,
          compare,
        ).catch((error: unknown) => {
          throw attributeConfigError(error);
        });
      };
      if (options.watch) {
        const initialRun = () => run().catch((error: unknown) => reportCliError(args, error));
        setExitCode(await watchDoctorCommand(args, rerun, root, runOptions, initialRun));
        return;
      }
      setExitCode(await run());
    });
  // cac defaults negated flags to true, which renders as `(default: true)` on `--no-cache`
  // and makes every run look like an explicit `--cache` in rerun commands.
  for (const option of command.options) if (option.negated) option.config.default = undefined;
}

async function watchDoctorCommand(
  args: string[],
  rerun: (args: string[]) => Promise<number>,
  root: string,
  options: DoctorRunOptions,
  initialRun: () => Promise<number>,
): Promise<number> {
  if (options.fix || options.unsafeFix || options.updateBaseline) {
    throw new Error("--watch cannot be combined with --fix, --unsafe-fix, or --update-baseline.");
  }
  const [{ watchDoctorRuns }, { viteDoctorCacheStatus }] = await Promise.all([
    import("./doctor-process/watch.js"),
    import("./doctor.js"),
  ]);
  const cache = await viteDoctorCacheStatus(
    root,
    options.config,
    options.framework === "auto" ? undefined : options.framework,
  );
  const runArgs = args.filter((arg) => arg !== "--watch");
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  let run = initialRun;
  try {
    return await watchDoctorRuns({
      root,
      ignore: [dirname(cache.path)],
      run: () => {
        const next = run;
        run = () => rerun(runArgs);
        return next();
      },
      signal: controller.signal,
      onRerun: (changed) =>
        process.stderr.write(`\n[vite-doctor] ${relative(root, changed)} changed, rerunning\n`),
    });
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}

interface SavedReport {
  /** The path as the caller wrote it, which the comparison and its errors repeat. */
  file: string;
  report: unknown;
}

function readSavedReport(path: string, file: string): SavedReport {
  try {
    return { file, report: JSON.parse(readFileSync(path, "utf8")) };
  } catch (error) {
    throw new Error(
      `Cannot read the saved report ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function runDoctorCommand(
  options: DoctorRunOptions,
  format: DoctorReportFormat,
  configFile: string | undefined,
  report: Pick<DoctorReportContext, "formatFlag" | "reader"> & { cwd: string },
  prepared?: DoctorRunOptions,
  compare?: SavedReport,
): Promise<number> {
  const { runPreparedViteDoctor, runViteDoctor, shouldFailDoctorRun } = await import("./doctor.js");
  const result = prepared ? await runPreparedViteDoctor(prepared) : await runViteDoctor(options);
  if (compare) {
    result.comparison = compareWithSavedReport(
      result,
      compare.report,
      compare.file,
      options.maxWarnings,
    );
  }
  writeStdout(createReport(result, format, { ...report, runOptions: options, configFile }));
  const annotations = githubAnnotations(result, format, report.reader, report.cwd);
  if (annotations) process.stderr.write(annotations);
  if (reportStatus(result) === "incomplete") return 3;
  return shouldFailDoctorRun(result, options.maxWarnings) ? 1 : 0;
}
