import { cac } from "cac";
import { addMetadataCommands } from "./cli-commands.js";
import {
  addDoctorRunCommand,
  splitEvidenceSourceArgs,
  unknownOption,
  type EvidenceArgs,
} from "./cli-doctor-command.js";
import {
  reportCliError,
  requestedFormat,
  writeCliError,
  type CliSurfaceOptions,
} from "./cli-options.js";
import { holdStdout, writeStdout } from "./cli-stdout.js";
import { viteDoctorVersion } from "./version.js";
import { kebabCase } from "./core/internal/utils.js";

const removedCommands = new Set(["run", "ci", "scan", "check"]);

export async function main(
  args = process.argv.slice(2),
  cwd = process.cwd(),
  surface: CliSurfaceOptions = {},
): Promise<number> {
  const release = holdStdout();
  try {
    return await runCommand(args, cwd, surface);
  } finally {
    release();
  }
}

async function runCommand(
  args: string[],
  cwd: string,
  surface: CliSurfaceOptions,
): Promise<number> {
  if (args.includes("--version") || args.includes("-v")) {
    writeStdout(`${viteDoctorVersion}\n`);
    return 0;
  }

  const command = args.at(0);
  if (command !== undefined && removedCommands.has(command)) {
    const replacement =
      command === "scan" || command === "check"
        ? "vite-doctor [path]"
        : "your package manager scripts";
    writeCliError(`vite-doctor ${command} was removed. Use ${replacement}.`, requestedFormat(args));
    return 2;
  }

  let exitCode = 0;
  const setExitCode = (code: number) => (exitCode = code);
  const cli = cac("vite-doctor");
  let evidenceArgs: EvidenceArgs;
  addDoctorRunCommand(
    cli,
    args,
    cwd,
    surface,
    setExitCode,
    () => evidenceArgs,
    (runArgs) => main(runArgs, cwd, surface),
  );
  addMetadataCommands(cli, cwd, surface, setExitCode);
  cli.help();
  writeHelpToStdout(cli);

  try {
    const { builtin, reserved, source } = splitEvidenceSourceArgs(cli, args);
    evidenceArgs = { reserved, source };
    cli.parse(["node", "vite-doctor", ...builtin], { run: false });
    delete cli.options.doctorSourceArgument;
    const unknown = [...source.keys()].at(0);
    if (cli.matchedCommand && !cli.matchedCommand.isDefaultCommand && unknown !== undefined) {
      throw unknownOption(unknown);
    }
    validateSingleValueOptions(cli);
    const result = await cli.runMatchedCommand();
    if (typeof result === "number") exitCode = result;
    return exitCode;
  } catch (error) {
    return reportCliError(args, error);
  }
}

/** cac prints help through console.info; route it through the held stdout instead. */
function writeHelpToStdout(cli: ReturnType<typeof cac>): void {
  const outputHelp = cli.outputHelp.bind(cli);
  cli.outputHelp = () => {
    const info = console.info;
    console.info = (help: string) => writeStdout(`${help}\n`);
    try {
      outputHelp();
    } finally {
      console.info = info;
    }
  };
}

function validateSingleValueOptions(cli: ReturnType<typeof cac>): void {
  for (const option of [...cli.globalCommand.options, ...(cli.matchedCommand?.options ?? [])]) {
    if (option.isBoolean || option.config.type) continue;
    if (!option.names.some((name) => Array.isArray(cli.options[name]))) continue;
    throw new Error(`Option --${kebabCase(option.name)} may only be provided once.`);
  }
}
