import { existsSync, readFileSync } from "node:fs";
import { resolve } from "pathe";
import { loadDoctorConfig, type DoctorConfig, type DoctorRunOptions } from "./core/index.js";
import { readViteConfigDoctor } from "./core/internal/vite-config-doctor.js";
import { findViteConfigFile } from "./core/internal/vite-config-file.js";
import { errorCode } from "./core/internal/utils.js";
import { RemovedRuntimeEvidenceActivationError } from "./core/primitives.js";

export class CliConfigError extends Error {
  constructor(
    readonly file: string,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export async function loadCliConfig(
  root: string,
  explicitConfig?: string,
): Promise<DoctorConfig | undefined> {
  if (explicitConfig) {
    const configFile = resolve(root, explicitConfig);
    try {
      return await loadDoctorConfig({ cwd: root, configFile });
    } catch (error) {
      throw createCliConfigError(configFile, error);
    }
  }
  return declarativeConfig(root)?.config;
}

export async function loadCliRulePacks(
  root: string,
  explicitConfig: string | undefined,
  options: DoctorRunOptions,
) {
  options.config = await loadCliConfig(root, explicitConfig);
  const { viteDoctorRulePacks } = await import("./doctor.js");
  try {
    return await viteDoctorRulePacks(options);
  } catch (error) {
    if (
      explicitConfig &&
      error instanceof RemovedRuntimeEvidenceActivationError &&
      error.fromConfig
    ) {
      throw createCliConfigError(resolve(root, explicitConfig), error);
    }
    throw error;
  }
}

/**
 * Config the CLI reads without running project code: `doctor.config.json`, or the literal `doctor`
 * key of `vite.config.*`. Defining both is ambiguous, so the CLI refuses to pick one.
 */
export function declarativeConfig(
  root: string,
): { file: string; config: DoctorConfig } | undefined {
  const jsonFile = resolve(root, "doctor.config.json");
  const viteFile = findViteConfigFile(root);
  let fromVite: { file: string; config: DoctorConfig } | undefined;
  if (viteFile) {
    try {
      const read = readViteConfigDoctor(viteFile);
      if (read) fromVite = { file: viteFile, config: read.config };
    } catch (error) {
      throw createCliConfigError(viteFile, error);
    }
  }
  if (!existsSync(jsonFile)) return fromVite;
  if (fromVite) {
    throw new CliConfigError(
      jsonFile,
      `Doctor config is defined in both ${jsonFile} and the doctor key of ${fromVite.file}. Keep one of them.`,
    );
  }
  try {
    const value: unknown = JSON.parse(readFileSync(jsonFile, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("doctor.config.json must contain a JSON object.");
    }
    // The Doctor Run validates the config's keys; here it is only known to be a JSON object.
    return { file: jsonFile, config: value as DoctorConfig };
  } catch (error) {
    throw createCliConfigError(jsonFile, error);
  }
}

export function createCliConfigError(file: string, error: unknown): CliConfigError {
  const reason = error instanceof Error ? error.message : String(error);
  return new CliConfigError(
    file,
    `Could not load Doctor config at ${file}: ${reason}`,
    errorCode(error),
  );
}

export function isLoadedConfigValidationError(error: unknown, options: DoctorRunOptions): boolean {
  if (error instanceof RemovedRuntimeEvidenceActivationError) return error.fromConfig;
  if (!(error instanceof Error)) return false;
  if ("doctorConfigOverride" in error && error.doctorConfigOverride === true) return true;
  if (error.name === "DOC0019" || error.name === "DOC0020" || error.name === "DOC0035") return true;
  return (
    options.extends === undefined &&
    (error.name === "DOC0016" ||
      error.name === "DOC0017" ||
      error.name === "DOC0018" ||
      error.name === "DOC0024")
  );
}
