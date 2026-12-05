import { randomUUID } from "node:crypto";
import { readFileSync, statSync, type Stats } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolve } from "pathe";
import type { CacheRunStats, EvidenceGap, GraphSummary, StoredDiagnostic } from "./cache-store.js";
import type { RuleInputs } from "./rule-inputs.js";
import { isRecord, sha256 } from "./utils.js";

// The index line of the Doctor cache store: its format, how a reader checks it, and the engine
// identity and Rule input values it records.

export const CACHE_STORE_VERSION = 12;
// A file modified within one timestamp tick of when Doctor recorded its signature can change again
// without changing its signature, so such a signature is not trusted. File systems that keep
// whole-second times can tick every 2 s; others take times from a coarse clock that ticks in ms.
const COARSE_RACY_SIGNATURE_MS = 2000;
const RACY_SIGNATURE_MS = 100;
const ANALYSIS_PACKAGES = [
  "oxc-parser",
  "@vue/compiler-sfc",
  "vue-eslint-parser",
  "@typescript-eslint/parser",
  "eslint",
  "eslint-plugin-vue",
  "typescript",
  "@shadcn/lint",
];

/** size, mtimeMs, ctimeMs, ino, recordedAt, content hash ("" when only the header was read) */
export type Signature = [number, number, number, number, number, string];

/** Diagnostics a Rule reported and the Rule inputs (indexes into `inputs`) it read. */
export interface StoredRuleResult {
  d?: StoredDiagnostic[];
  i?: number[];
}

export interface StoredFile {
  hash: string;
  /** Inventory identity: display path, source kind, and module name. */
  entry: string;
  /** Bit 1: SFC, bit 2: script AST, bit 4: template AST. */
  shape: number;
  gaps?: EvidenceGap[];
  /** Index into `ruleSets`: Rules that reported nothing and read no other input. */
  rs?: number;
  /** Rule key index to a result with Diagnostics or Rule inputs. */
  r?: Record<string, StoredRuleResult>;
}

export interface StoreIndex {
  version: number;
  engine: string;
  writtenAt: number;
  ruleKeys: string[];
  ruleSets: number[][];
  inputs: Array<[string, string]>;
  signatures: Record<string, Signature>;
  files: Record<string, StoredFile>;
  runs: Record<string, StoredRuleResult>;
  graph?: { key: string; i: number[]; summary: GraphSummary };
  /** Source inventory walk selections keyed by the walk listing and patterns. */
  walks?: Record<string, string[]>;
  /** Signatures of files skipped because their header marks them as generated. */
  generated?: Record<string, Signature>;
  lastWrite?: CacheRunStats;
}

export function isStoreIndex(value: unknown): value is StoreIndex {
  if (
    !isRecord(value) ||
    value.version !== CACHE_STORE_VERSION ||
    typeof value.engine !== "string" ||
    !isTimestamp(value.writtenAt) ||
    !Array.isArray(value.ruleKeys) ||
    !value.ruleKeys.every((key) => typeof key === "string") ||
    !Array.isArray(value.ruleSets) ||
    !Array.isArray(value.inputs) ||
    !value.inputs.every(
      (input) =>
        Array.isArray(input) &&
        input.length === 2 &&
        input.every((part) => typeof part === "string"),
    ) ||
    !isRecord(value.signatures) ||
    !Object.values(value.signatures).every((signature) => isSignature(signature)) ||
    !isRecord(value.files) ||
    !isRecord(value.runs)
  )
    return false;

  const ruleSets: unknown[] = value.ruleSets;
  const inputs: unknown[] = value.inputs;
  const { files, runs } = value;
  const ruleCount = value.ruleKeys.length;
  if (!ruleSets.every((set) => isIndexArray(set, ruleCount))) return false;
  if (
    !Object.values(files).every((file) =>
      isStoredFile(file, ruleCount, ruleSets.length, inputs.length),
    )
  )
    return false;
  if (!Object.values(runs).every((result) => isStoredRuleResult(result, inputs.length)))
    return false;
  if (value.graph !== undefined && !isGraphEntry(value.graph, inputs.length)) return false;
  if (
    value.walks !== undefined &&
    (!isRecord(value.walks) ||
      !Object.values(value.walks).every(
        (files) => Array.isArray(files) && files.every((file) => typeof file === "string"),
      ))
  )
    return false;
  if (
    value.generated !== undefined &&
    (!isRecord(value.generated) ||
      !Object.values(value.generated).every((signature) => isSignature(signature, true)))
  )
    return false;
  return value.lastWrite === undefined || isCacheRunStats(value.lastWrite);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isTimestamp(value: unknown): value is number {
  return finite(value) && Math.abs(value) <= 8.64e15;
}

function isContentHash(value: unknown, allowEmpty = false): value is string {
  return (
    (allowEmpty && value === "") || (typeof value === "string" && /^[a-f0-9]{64}$/.test(value))
  );
}

function isSignature(value: unknown, allowEmpty = false): value is Signature {
  return (
    Array.isArray(value) &&
    value.length === 6 &&
    value.slice(0, 5).every(finite) &&
    isContentHash(value[5], allowEmpty)
  );
}

function isIndexArray(value: unknown, length: number): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((index) => Number.isInteger(index) && index >= 0 && index < length)
  );
}

function isStoredDiagnostic(value: unknown): value is StoredDiagnostic {
  if (!isRecord(value) || !isRecord(value.diagnostic)) return false;
  const diagnostic = value.diagnostic;
  return (
    typeof diagnostic.code === "string" &&
    typeof diagnostic.why === "string" &&
    typeof value.code === "string" &&
    typeof value.why === "string" &&
    typeof value.ruleId === "string" &&
    typeof value.severity === "string" &&
    typeof value.category === "string" &&
    typeof value.message === "string" &&
    typeof value.file === "string" &&
    (diagnostic.fix === undefined || typeof diagnostic.fix === "string") &&
    (diagnostic.docs === undefined || typeof diagnostic.docs === "string") &&
    (diagnostic.sources === undefined ||
      (Array.isArray(diagnostic.sources) &&
        diagnostic.sources.every((source) => typeof source === "string")))
  );
}

function isStoredRuleResult(value: unknown, inputCount: number): value is StoredRuleResult {
  return (
    isRecord(value) &&
    (value.d === undefined || (Array.isArray(value.d) && value.d.every(isStoredDiagnostic))) &&
    (value.i === undefined || isIndexArray(value.i, inputCount))
  );
}

function isStoredFile(
  value: unknown,
  ruleCount: number,
  ruleSetCount: number,
  inputCount: number,
): value is StoredFile {
  return (
    isRecord(value) &&
    typeof value.hash === "string" &&
    isContentHash(value.hash) &&
    value.hash.length === 64 &&
    typeof value.entry === "string" &&
    finite(value.shape) &&
    (value.gaps === undefined || isEvidenceGaps(value.gaps)) &&
    (value.rs === undefined ||
      (typeof value.rs === "number" &&
        Number.isInteger(value.rs) &&
        value.rs >= 0 &&
        value.rs < ruleSetCount)) &&
    (value.r === undefined ||
      (isRecord(value.r) &&
        Object.entries(value.r).every(
          ([index, result]) =>
            Number.isInteger(Number(index)) &&
            Number(index) >= 0 &&
            Number(index) < ruleCount &&
            isStoredRuleResult(result, inputCount),
        )))
  );
}

function isGraphEntry(value: unknown, inputCount: number): value is StoreIndex["graph"] {
  if (
    !isRecord(value) ||
    typeof value.key !== "string" ||
    !isIndexArray(value.i, inputCount) ||
    !isRecord(value.summary)
  )
    return false;
  const summary = value.summary;
  return ["files", "importEdges", "exportEdges", "virtualRoots", "cycles"].every((key) =>
    finite(summary[key]),
  );
}

function isCacheRunStats(value: unknown): value is CacheRunStats {
  return (
    isRecord(value) &&
    [
      "at",
      "files",
      "filesRead",
      "filesParsed",
      "ruleResultsReused",
      "ruleResultsComputed",
      "ruleResultsUncacheable",
    ].every((key) => finite(value[key])) &&
    typeof value.graphReused === "boolean"
  );
}

export function isEvidenceGaps(value: unknown): value is EvidenceGap[] {
  return (
    Array.isArray(value) &&
    value.every(
      (gap) =>
        isRecord(gap) &&
        typeof gap.source === "string" &&
        typeof gap.message === "string" &&
        Array.isArray(gap.files) &&
        gap.files.every((file) => typeof file === "string"),
    )
  );
}

export function matches(signature: Signature, stats: Stats): boolean {
  return (
    signature[0] === stats.size &&
    signature[1] === stats.mtimeMs &&
    signature[2] === stats.ctimeMs &&
    signature[3] === stats.ino &&
    !isRacy(signature)
  );
}

function isRacy(signature: Signature): boolean {
  const coarse = signature[1] % 1000 === 0 && signature[2] % 1000 === 0;
  const window = coarse ? COARSE_RACY_SIGNATURE_MS : RACY_SIGNATURE_MS;
  return Math.max(signature[1], signature[2]) + window > signature[4];
}

let engine: string | undefined;

/** Identifies the analysis code, so a store written by another build or dependency set is ignored. */
export function engineIdentity(): string {
  if (engine) return engine;
  const require = createRequire(import.meta.url);
  const versions = ANALYSIS_PACKAGES.map((name) => `${name}@${packageVersion(require, name)}`);
  let build = "";
  try {
    const stats = statSync(fileURLToPath(import.meta.url));
    build = `${stats.size}:${stats.mtimeMs}`;
  } catch {
    // A bundled or virtual module has no file to stat; the package versions still key the engine.
  }
  engine = sha256(JSON.stringify({ store: CACHE_STORE_VERSION, versions, build }));
  return engine;
}

function packageVersion(require: NodeJS.Require, name: string): string {
  let directory: string;
  try {
    directory = dirname(require.resolve(name));
  } catch {
    return "?";
  }
  for (;;) {
    try {
      const manifest = JSON.parse(readFileSync(resolve(directory, "package.json"), "utf8"));
      if (manifest.name === name) return String(manifest.version);
    } catch {
      // No readable package.json here; keep walking up to the package root.
    }
    const parent = dirname(directory);
    if (parent === directory) return "?";
    directory = parent;
  }
}

/** The index line and the unparsed File Facts line of a store file. */
export function readStore(path: string): { index: StoreIndex; factsText: string } | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const newline = text.indexOf("\n");
  try {
    const index: unknown = JSON.parse(newline === -1 ? text : text.slice(0, newline));
    if (!isStoreIndex(index)) return undefined;
    return { index, factsText: newline === -1 ? "{}" : text.slice(newline + 1) };
  } catch {
    return undefined;
  }
}

export function textDigest(text: string | undefined): string {
  return text === undefined ? "-" : sha256(text);
}

export function ruleInputValue(
  id: string,
  inputs: RuleInputs,
  textHash: (path: string) => string,
): string {
  const target = id.slice(2);
  switch (id[0]) {
    case "t":
      return textHash(target);
    case "e":
      return inputs.entry(target)?.kind ?? "-";
    case "z":
      return String(inputs.entry(target)?.size ?? "-");
    case "m":
      return String(inputs.entry(target)?.mtimeMs ?? "-");
    case "d": {
      const entries = inputs.dir(target);
      if (!entries) return "-";
      return sha256(
        entries
          .map((entry) => {
            const kind = entry.isFile()
              ? "f"
              : entry.isDirectory()
                ? "d"
                : entry.isSymbolicLink()
                  ? "l"
                  : "o";
            return `${kind}${entry.name}`;
          })
          .join("/"),
      );
    }
    case "r":
      return inputs.realpath(target) ?? "-";
    case "g":
      return sha256(inputs.glob(target).join("\0"));
    default:
      return `unknown:${randomUUID()}`;
  }
}
