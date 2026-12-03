import { basename } from "node:path";
import { dirname, relative, resolve } from "pathe";
import type { RuleContext, RuleFileSystem, SourceRange } from "../../../core/primitives.js";
import { RuleInputs } from "../../../core/internal/rule-inputs.js";
import { defaultEntry, type PackageManifest } from "./manifest.js";
import { mergeReaches, readPackageArtifactsForMode, readPublicManifest } from "./walk.js";

export interface PackageReference {
  specifier: string;
  packageName: string;
  typeReference: boolean;
  kind: "runtime" | "types";
  /** Loaded unconditionally by the default entrypoint. */
  required: boolean;
  /** Set for `import()`: whether a `try` in the same function or a `.catch()` handles a missing package. */
  dynamic?: { handlesAbsence: boolean };
  loadMode?: "import" | "require";
  /** Export subpaths whose JavaScript import graph reaches this reference, once per entry and requiredness. */
  reaches: EntryReach[];
  file: string;
  range: SourceRange;
}

/** One import in a chain; `previous` leads back to the entry file. */
export interface ImportHop {
  file: string;
  line: number;
  specifier: string;
  previous?: ImportHop;
}

export interface EntryReach {
  branch?: string;
  mode?: "import" | "require";
  executionRequired?: boolean;
  /** Export subpath such as "." or "./cache"; `main`, `module`, and `browser` count as ".". */
  entry: string;
  /** Loading the entry loads the reference unconditionally. */
  required: boolean;
  /** The import of the reference itself. */
  via: ImportHop;
}

export interface PackageArtifacts {
  /** Real path of the package directory; `missing` paths are relative to it. */
  root: string;
  manifest: PackageManifest;
  references: PackageReference[];
  missing: string[];
}

function importChain(hop: ImportHop): ImportHop[] {
  const chain: ImportHop[] = [];
  for (let current: ImportHop | undefined = hop; current; current = current.previous)
    chain.unshift(current);
  return chain;
}

/** Artifacts of every publishable package in the Doctor Run: the root and each workspace package. */
export function packageArtifacts(ctx: RuleContext): PackageArtifacts[] {
  const key = "package:artifacts";
  const cached = ctx.cache.get<PackageArtifacts[]>(key);
  if (cached !== undefined) return cached;
  const project = ctx.project;
  const inventory = (project.workspacePackages ?? [{ root: "." }]).flatMap(
    (item) => readPackageArtifacts(resolve(project.root, item.root), ctx.fs) ?? [],
  );
  ctx.cache.set(key, inventory);
  if (inventory.length) project.inventory = { ...project.inventory, packageArtifacts: inventory };
  const missing = inventory.flatMap((artifacts) =>
    artifacts.missing.map((file) => relative(project.root, resolve(artifacts.root, file))),
  );
  if (missing.length) {
    project.evidenceGaps = [
      ...(project.evidenceGaps ?? []),
      {
        source: "vite-doctor/package",
        message:
          "Build the package before running package rules; some referenced artifacts are missing.",
        files: missing,
      },
    ];
  }
  return inventory;
}

/**
 * Artifacts of the package that Node resolves for `name` from `fromFile`, read once per Doctor Run.
 * Undefined when the package is not installed, is private, or has no package.json.
 */
export function installedPackageArtifacts(
  ctx: RuleContext,
  name: string,
  fromFile: string,
): PackageArtifacts | undefined {
  let packageRoot: string | undefined;
  for (let directory = dirname(fromFile); ; directory = dirname(directory)) {
    const candidate = resolve(directory, "node_modules", name);
    if (ctx.fs.exists(resolve(candidate, "package.json"))) {
      packageRoot = ctx.fs.realpath(candidate) ?? candidate;
      break;
    }
    if (dirname(directory) === directory) return undefined;
  }
  const key = `package:installed:${packageRoot}`;
  const cached = ctx.cache.get<PackageArtifacts | null>(key);
  if (cached !== undefined) return cached ?? undefined;
  const artifacts =
    packageArtifacts(ctx).find((item) => item.root === packageRoot) ??
    readPackageArtifacts(packageRoot, ctx.fs);
  ctx.cache.set(key, artifacts);
  return artifacts ?? undefined;
}

export function readPackageArtifacts(
  root: string,
  fs: RuleFileSystem = new RuleInputs(root).frame().fs,
): PackageArtifacts | null {
  const manifest = readPublicManifest(fs, root);
  if (!manifest) return null;
  const active = readPackageArtifactsForMode(fs, manifest, true);
  const inactive = readPackageArtifactsForMode(fs, manifest, false);
  // A peer is required by an entry only when both node-addons selections load it.
  const requiredKeys = (artifacts: PackageArtifacts) =>
    new Set(
      artifacts.references.flatMap((reference) =>
        reference.reaches
          .filter((reach) => reach.required)
          .map((reach) => `${reach.entry}\0${reference.packageName}`),
      ),
    );
  const requiredInActive = requiredKeys(active);
  const requiredInBoth = new Set(
    [...requiredKeys(inactive)].filter((key) => requiredInActive.has(key)),
  );
  const references = new Map<string, PackageReference>();
  for (const reference of [...active.references, ...inactive.references]) {
    const key = `${reference.file}:${reference.range.start}:${reference.specifier}:${reference.kind}`;
    const previous = references.get(key);
    const reaches = reference.reaches.map((reach) => ({
      ...reach,
      required: reach.required && requiredInBoth.has(`${reach.entry}\0${reference.packageName}`),
    }));
    references.set(key, {
      ...reference,
      required:
        (reference.required || previous?.required === true) &&
        requiredInBoth.has(`${defaultEntry}\0${reference.packageName}`),
      reaches: mergeReaches(previous?.reaches ?? [], reaches),
    });
  }
  return {
    root: active.root,
    manifest: active.manifest,
    references: [...references.values()],
    missing: [...new Set([...active.missing, ...inactive.missing])],
  };
}

/**
 * Labels files in this package relative to the project root, and files in an installed package
 * as `<name>/<path>`, so an import chain reads the same in every package manager layout.
 */
export function chainLabeler(ctx: RuleContext, artifacts: PackageArtifacts) {
  const projectRoot = ctx.fs.realpath(ctx.project.root) ?? ctx.project.root;
  const own = relative(projectRoot, artifacts.root);
  const installed = own.startsWith("..") || own.split("/").includes("node_modules");
  return (file: string) =>
    installed
      ? `${artifacts.manifest.name ?? basename(artifacts.root)}/${relative(artifacts.root, file)}`
      : relative(projectRoot, file);
}

export function describeChain(hop: ImportHop, label: (file: string) => string): string {
  return importChain(hop)
    .map((item) => `${label(item.file)}:${item.line} "${item.specifier}"`)
    .join(" → ");
}
