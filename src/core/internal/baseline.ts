import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "pathe";
import type { DoctorRunOptions } from "../config.js";
import type { Diagnostic } from "../primitives.js";
import { doctorInternalDiagnostics } from "../internal-diagnostic-handles.js";
import { writeFileAtomic, type AtomicWriteOptions } from "./atomic-write.js";
import { errorCode, isRecord, shellArgument } from "./utils.js";
import { owningWorkspacePackage } from "./workspace-packages.js";
import { viteDoctorVersion } from "../../version.js";
import { FINGERPRINT_SCHEME } from "../diagnostic-constants.js";

const BASELINE_VERSION = 3;

export interface BaselineEntry {
  fingerprint: string;
  code?: string;
  ruleId?: string;
  /** As recorded, usually relative to the project root. */
  file?: string;
}

export interface StaleBaseline {
  file: string;
  fingerprintScheme?: number;
  doctorVersion?: string;
}

export interface Baseline extends StaleBaseline {
  projectRoot: string;
  fingerprints: Set<string>;
  entries: BaselineEntry[];
}

export function staleBaselineRecovery(path: string): string {
  return `Run a full update: vite-doctor . --baseline ${shellArgument(path)} --update-baseline. Changed fingerprints can count as new entries even when the findings are unchanged. If the update is refused, review the listed Diagnostic Codes and rerun with --allow-raise for the codes approved for recording.`;
}

export type BaselineWriteHooks = NonNullable<AtomicWriteOptions["fs"]>;

/**
 * Where each workspace package keeps its baseline file. A relative `--baseline` name resolves
 * inside the package that owns a finding, and `.` is the workspace root. An absolute path names
 * one file for the whole run.
 */
export function baselinePaths(
  root: string,
  baseline: string,
  packageRoots: readonly string[] = [],
): Map<string, string> {
  const owners = isAbsolute(baseline) ? ["."] : [...new Set([".", ...packageRoots])];
  const paths = new Map(owners.map((owner) => [owner, resolve(root, owner, baseline)]));
  if (paths.size < 2) return paths;
  const destinations = new Map<string, string>();
  for (const [owner, file] of paths) {
    const target = canonicalPath(baselineTarget(file).path);
    const previous = destinations.get(target);
    if (previous !== undefined) {
      throw doctorInternalDiagnostics.DOC0025({
        file,
        reason: `The baseline name selects the same file for "${previous}" and "${owner}". Use a distinct name inside each package or an absolute path for one shared file.`,
      });
    }
    destinations.set(target, owner);
  }
  return paths;
}

export function baselineOwner(
  root: string,
  baseline: string,
  packageRoots: readonly string[],
  file: string,
): string {
  if (isAbsolute(baseline)) return ".";
  return owningWorkspacePackage(
    packageRoots.map((packageRoot) => ({ root: packageRoot })),
    relative(root, file),
  );
}

/**
 * Reads a baseline file, a Doctor JSON report, or a list of fingerprints. A missing file reads as
 * undefined. With `replaceLegacy`, a baseline written before version 3 also reads as undefined,
 * so `--update-baseline` can rewrite it; every other run refuses it. `name` is the `--baseline`
 * value that the error for a legacy file tells the developer to rerun.
 */
export function readBaseline(
  root: string,
  baseline?: string,
  { replaceLegacy = false, name = baseline }: { replaceLegacy?: boolean; name?: string } = {},
): Baseline | undefined {
  if (!baseline) return undefined;
  const file = resolve(root, baseline);
  const invalid = (reason: string) => doctorInternalDiagnostics.DOC0025({ file, reason });
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return undefined;
    throw invalid(`Cannot read the file${code ? ` (${code})` : ""}.`);
  }
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch {
    throw invalid("The file is not valid JSON.");
  }
  let entries: unknown[];
  let fingerprintScheme: number | undefined;
  let doctorVersion: string | undefined;
  let projectRoot = root;
  let report = false;
  if (Array.isArray(json)) entries = json;
  else if (json && typeof json === "object" && "diagnostics" in json) {
    const scheme = "fingerprintScheme" in json ? json.fingerprintScheme : undefined;
    if (scheme !== undefined && typeof scheme !== "number")
      throw invalid('Expected "fingerprintScheme" to be a number.');
    fingerprintScheme = scheme;
    if ("reportVersion" in json) {
      if (json.reportVersion !== 3 && json.reportVersion !== 4)
        throw invalid("Expected Doctor JSON report version 3 or 4.");
      report = true;
      if ("version" in json && typeof json.version === "string") doctorVersion = json.version;
    } else if ("version" in json && (json.version === 1 || json.version === 2)) {
      if (replaceLegacy) return undefined;
      throw invalid(
        `Version ${json.version} baselines are no longer read, because they do not record each entry's Diagnostic Code. Rewrite it as version ${BASELINE_VERSION} with: vite-doctor . --baseline ${shellArgument(name ?? baseline)} --update-baseline`,
      );
    } else if ("version" in json) {
      if (json.version !== BASELINE_VERSION)
        throw invalid(`Expected baseline version ${BASELINE_VERSION}.`);
      if (scheme === undefined)
        throw invalid(`Baseline version ${BASELINE_VERSION} requires "fingerprintScheme".`);
      if ("doctorVersion" in json && typeof json.doctorVersion === "string")
        doctorVersion = json.doctorVersion;
      if ("projectRoot" in json) {
        if (
          typeof json.projectRoot !== "string" ||
          !json.projectRoot ||
          isAbsolute(json.projectRoot)
        )
          throw invalid('Expected "projectRoot" to be a relative path.');
        projectRoot = resolve(dirname(realpathSync(file)), json.projectRoot);
      }
    }
    if (!Array.isArray(json.diagnostics)) throw invalid('Expected a "diagnostics" array.');
    const suppressedEntries =
      "suppressedDiagnostics" in json ? json.suppressedDiagnostics : undefined;
    if (suppressedEntries !== undefined && !Array.isArray(suppressedEntries))
      throw invalid('Expected a "suppressedDiagnostics" array.');
    entries = [...json.diagnostics, ...(suppressedEntries ?? [])];
  } else throw invalid('Expected an array or an object containing a "diagnostics" array.');

  const recorded = new Map<string, BaselineEntry>();
  for (const [index, entry] of entries.entries()) {
    const object = isRecord(entry) ? entry : {};
    const fingerprint = "fingerprint" in object ? object.fingerprint : entry;
    if (typeof fingerprint !== "string" || !fingerprint.length)
      throw invalid(`Entry ${index + 1} must contain a non-empty string fingerprint.`);
    if (recorded.has(fingerprint)) continue;
    const location = object.location;
    const reportPath =
      report && location && typeof location === "object" && "path" in location
        ? location.path
        : undefined;
    recorded.set(fingerprint, {
      fingerprint,
      code: typeof object.code === "string" ? object.code : undefined,
      ruleId:
        typeof object.ruleId === "string"
          ? object.ruleId
          : report && typeof object.rule === "string"
            ? object.rule
            : undefined,
      file:
        typeof object.file === "string"
          ? object.file
          : typeof reportPath === "string"
            ? reportPath
            : undefined,
    });
  }
  return {
    file,
    projectRoot,
    fingerprints: new Set(recorded.keys()),
    entries: [...recorded.values()],
    fingerprintScheme,
    doctorVersion,
  };
}

export function writeBaseline(
  root: string,
  baseline: string,
  diagnostics: Diagnostic[],
  hooks: BaselineWriteHooks = {},
): void {
  writeBaselineEntries(
    resolve(root, baseline),
    root,
    diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      ruleId: diagnostic.ruleId,
      file: relative(root, diagnostic.file),
      fingerprint: diagnostic.fingerprint ?? "",
    })),
    hooks,
  );
}

function writeBaselineEntries(
  file: string,
  projectRoot: string,
  entries: readonly BaselineEntry[],
  hooks: BaselineWriteHooks = {},
): void {
  mkdirSync(dirname(file), { recursive: true });
  const target = baselineTarget(file);
  const relativeRoot = relative(realpathSync(dirname(target.path)), projectRoot) || ".";
  const text = `${JSON.stringify(
    {
      version: BASELINE_VERSION,
      fingerprintScheme: FINGERPRINT_SCHEME,
      doctorVersion: viteDoctorVersion,
      projectRoot: isAbsolute(relativeRoot) ? undefined : relativeRoot,
      diagnostics: entries
        .map(({ code, ruleId, file, fingerprint }) => ({ code, ruleId, file, fingerprint }))
        .sort((a, b) =>
          `${a.ruleId}:${a.file}:${a.fingerprint}`.localeCompare(
            `${b.ruleId}:${b.file}:${b.fingerprint}`,
          ),
        ),
    },
    null,
    2,
  )}\n`;
  writeFileAtomic(target.path, text, {
    mode: target.mode === undefined ? undefined : target.mode & 0o7777,
    fs: hooks,
  });
}

/**
 * Rewrites the baseline without the entries a complete run proved resolved. It never adds an
 * entry, and it leaves the file alone when nothing is resolved.
 */
export function pruneBaselineEntries(
  root: string,
  baseline: Baseline,
  resolved: readonly { fingerprint: string }[],
  name: string,
): void {
  if (baseline.fingerprintScheme !== FINGERPRINT_SCHEME) {
    const path = relative(root, baseline.file) || baseline.file;
    throw new Error(
      `Baseline "${path}" was not pruned: its fingerprints come from ${baseline.fingerprintScheme === undefined ? "an unknown fingerprint scheme" : `fingerprint scheme ${baseline.fingerprintScheme}`}, so Doctor cannot tell resolved entries from changed ones. ${staleBaselineRecovery(name)}`,
    );
  }
  if (!resolved.length) return;
  const drop = new Set(resolved.map((entry) => entry.fingerprint));
  writeBaselineEntries(
    baseline.file,
    baseline.projectRoot,
    baseline.entries.filter((entry) => !drop.has(entry.fingerprint)),
  );
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return resolve(canonicalPath(parent), relative(parent, path));
  }
}

/** Rejects a `pruneBaseline` run that is not complete, before it analyzes anything. */
export function assertPrunableRun(options: DoctorRunOptions): void {
  if (!options.pruneBaseline) return;
  if (!options.baseline) throw new Error("--prune-baseline requires --baseline <file>.");
  if (options.updateBaseline)
    throw new Error(
      "--prune-baseline cannot be combined with --update-baseline: prune only removes entries, update rewrites the set.",
    );
  const scoped = [
    options.changed && "--changed",
    options.since !== undefined && "--since",
    options.affectedFiles && "affectedFiles",
    options.rules && "--rules",
    options.analyses && "--analyses",
    (options.severity === "warn" || options.severity === "error") &&
      `--severity ${options.severity}`,
  ].filter(Boolean);
  if (scoped.length)
    throw new Error(
      `--prune-baseline needs a complete run, because a finding a scoped run does not report may be out of its scope. Remove ${scoped.join(", ")}.`,
    );
}

function baselineTarget(file: string): { path: string; mode?: number } {
  let target = file;
  const visited = new Set<string>();
  for (;;) {
    let entry;
    try {
      entry = lstatSync(target);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { path: target };
      throw error;
    }
    if (!entry.isSymbolicLink()) return { path: target, mode: entry.mode };
    if (visited.has(target))
      throw Object.assign(new Error(`Baseline path contains a symlink loop: ${file}`), {
        code: "ELOOP",
      });
    visited.add(target);
    const link = readlinkSync(target);
    if (isAbsolute(link)) target = link;
    else target = resolve(realpathSync(dirname(target)), link);
  }
}

/**
 * The Diagnostics a baseline update would add: those whose fingerprints no recorded baseline file
 * has, grouped by Diagnostic Code. With no baseline file there is nothing to grow.
 */
function baselineGrowth(
  known: ReadonlySet<string> | undefined,
  next: readonly Diagnostic[],
): Map<string, Diagnostic[]> {
  const added = new Map<string, Diagnostic[]>();
  if (!known) return added;
  const seen = new Set<string>();
  for (const diagnostic of next) {
    const fingerprint = diagnostic.fingerprint ?? "";
    if (known.has(fingerprint) || seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    const group = added.get(diagnostic.code);
    if (group) group.push(diagnostic);
    else added.set(diagnostic.code, [diagnostic]);
  }
  return added;
}

/** Throws before anything is written when the update adds a code `--allow-raise` does not name. */
export function refuseBaselineGrowth(
  root: string,
  file: string,
  known: ReadonlySet<string> | undefined,
  next: readonly Diagnostic[],
  allowRaise: readonly string[] = [],
): void {
  const refused = [...baselineGrowth(known, next)].filter(([code]) => !allowRaise.includes(code));
  if (!refused.length) return;
  const path = relative(root, file) || file;
  const total = refused.reduce((sum, [, diagnostics]) => sum + diagnostics.length, 0);
  const lines = refused.map(([code, diagnostics]) => {
    const files = [...new Set(diagnostics.map((diagnostic) => relative(root, diagnostic.file)))];
    const shown = files.slice(0, 3).join(", ");
    return `  ${code}: ${diagnostics.length} new in ${shown}${files.length > 3 ? `, and ${files.length - 3} more files` : ""}`;
  });
  throw new Error(
    `Baseline "${path}" was not updated: it would add ${total} ${total === 1 ? "entry" : "entries"}.\n${lines.join("\n")}\nFix these findings, or rerun with --allow-raise ${refused.map(([code]) => code).join(",")} if a reviewer agrees to record them.`,
  );
}
