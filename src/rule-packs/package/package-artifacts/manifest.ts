import { relative, resolve } from "pathe";
import { isRecord } from "../../../core/internal/utils.js";

export interface PackageManifest {
  name?: string;
  version?: string;
  type?: string;
  private?: boolean;
  main?: string;
  module?: string;
  browser?: string | Record<string, string | false>;
  types?: string;
  typings?: string;
  exports?: unknown;
  imports?: Record<string, unknown>;
  bin?: string | string[] | Record<string, string>;
  typesVersions?: Record<string, Record<string, string[]>>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  devDependencies?: Record<string, string>;
}

export const defaultEntry = ".";

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function recordOf(value: unknown, accepts: (entry: unknown) => boolean): boolean {
  return isRecord(value) && Object.values(value).every(accepts);
}

export function parsePackageManifest(value: unknown): PackageManifest {
  if (!isRecord(value)) throw new TypeError("package.json must contain an object");
  const fields: Record<string, (entry: unknown) => boolean> = {
    name: isString,
    type: isString,
    private: (entry) => typeof entry === "boolean",
    main: isString,
    module: isString,
    browser: (entry) =>
      isString(entry) || recordOf(entry, (target) => isString(target) || target === false),
    types: isString,
    typings: isString,
    imports: isRecord,
    bin: (entry) =>
      isString(entry) ||
      (Array.isArray(entry) && entry.every(isString)) ||
      recordOf(entry, isString),
    typesVersions: (entry) =>
      recordOf(entry, (version) =>
        recordOf(version, (targets) => Array.isArray(targets) && targets.every(isString)),
      ),
    dependencies: (entry) => recordOf(entry, isString),
    optionalDependencies: (entry) => recordOf(entry, isString),
    peerDependencies: (entry) => recordOf(entry, isString),
    peerDependenciesMeta: (entry) =>
      recordOf(
        entry,
        (meta) =>
          isRecord(meta) && (meta.optional === undefined || typeof meta.optional === "boolean"),
      ),
    devDependencies: (entry) => recordOf(entry, isString),
  };
  for (const [field, accepts] of Object.entries(fields)) {
    if (value[field] !== undefined && !accepts(value[field]))
      throw new TypeError(`Invalid package.json field: ${field}`);
  }
  return value;
}

/**
 * The entry that a package subpath such as "./kv" selects: the subpath itself when an exact key or
 * a pattern key such as "./drivers/*" exports it, matching the entries artifacts record.
 */
export function winningExportKey(
  exports: Record<string, unknown>,
  subpath: string,
): string | undefined {
  if (Object.hasOwn(exports, subpath)) return subpath;
  return Object.keys(exports)
    .filter((key) => {
      const star = key.indexOf("*");
      return (
        star >= 0 &&
        star === key.lastIndexOf("*") &&
        subpath.length >= key.length &&
        subpath.startsWith(key.slice(0, star)) &&
        subpath.endsWith(key.slice(star + 1))
      );
    })
    .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length)[0];
}

/** An `exports` object keyed by subpaths such as "." and "./kv", not by conditions. */
export function subpathExports(exports: unknown): Record<string, unknown> | undefined {
  return isRecord(exports) && Object.keys(exports).some((key) => key.startsWith("."))
    ? exports
    : undefined;
}

export function matchExportKey(manifest: PackageManifest, subpath: string): string | undefined {
  const exports = subpathExports(manifest.exports);
  if (!exports) return;
  if (subpath.includes("*")) return;
  const key = winningExportKey(exports, subpath);
  return key && exports[key] !== null ? subpath : undefined;
}

export function validExportTarget(value: string, root: string): boolean {
  return (
    value.startsWith("./") &&
    !value
      .slice(2)
      .split(/[\\/]/)
      .some((segment) => {
        let decoded: string;
        try {
          decoded = decodeURIComponent(segment);
        } catch {
          return true;
        }
        return /^(\.|\.\.|node_modules)$/i.test(decoded) || /[\\/]/.test(decoded);
      }) &&
    !relative(root, resolve(root, value)).startsWith("../")
  );
}

/** An optional peer that the package does not also install as a dependency. */
export function optionalPeer(manifest: PackageManifest, name: string): boolean {
  return Boolean(
    manifest.peerDependencies?.[name] &&
    manifest.peerDependenciesMeta?.[name]?.optional === true &&
    !manifest.dependencies?.[name],
  );
}

/** Installing a package with this manifest also installs `name`, or makes its absence a peer warning. */
export function installedWith(manifest: PackageManifest, name: string): boolean {
  return Boolean(
    manifest.dependencies?.[name] ||
    manifest.optionalDependencies?.[name] ||
    (manifest.peerDependencies?.[name] && !optionalPeer(manifest, name)),
  );
}
