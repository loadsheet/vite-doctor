// Package manifests, specifiers and package entry points behind the workspace dead-code rules.
import { isAbsolute } from "node:path";
import { isBuiltin } from "node:module";
import { dirname, relative, resolve } from "pathe";
import type { RuleFileSystem } from "../primitives.js";
import type { ScanSession } from "./scan-session.js";
import { isRecord } from "./utils.js";

export interface PackageDependencyFacts {
  all: Set<string>;
  runtime: Set<string>;
  foreignRoots: Set<string>;
  entryFiles: Set<string>;
}

export function readPackageDeps(
  root: string,
  inventoryPaths: readonly string[],
  fs: RuleFileSystem,
): PackageDependencyFacts {
  const all = new Set<string>();
  const runtime = new Set<string>();
  const foreignRoots = new Set<string>();
  const entryFiles = new Set<string>();
  const entries = createPackageEntryResolver(inventoryPaths, fs);
  for (const file of findPackageJsonFiles(root, fs)) {
    try {
      const json = JSON.parse(fs.readText(file) ?? "");
      const packageRoot = dirname(file);
      for (const dep of Object.keys(json.dependencies ?? {})) {
        all.add(dep);
        runtime.add(dep);
      }
      for (const dep of Object.keys(json.optionalDependencies ?? {})) {
        all.add(dep);
        runtime.add(dep);
      }
      for (const dep of Object.keys(json.devDependencies ?? {})) all.add(dep);
      for (const dep of Object.keys(json.peerDependencies ?? {})) all.add(dep);
      const names = new Set(allPackageNames(json));
      if (
        names.has("next") ||
        names.has("@sveltejs/kit") ||
        names.has("svelte") ||
        names.has("solid-js") ||
        names.has("@solidjs/start") ||
        names.has("@tanstack/start") ||
        names.has("@tanstack/react-start") ||
        names.has("react-router") ||
        names.has("@react-router/dev")
      ) {
        foreignRoots.add(relative(root, packageRoot));
      }
      for (const entry of packageEntryCandidates(root, packageRoot, json, entries))
        entryFiles.add(entry);
    } catch {
      continue;
    }
  }
  return { all, runtime, foreignRoots, entryFiles };
}

function findPackageJsonFiles(root: string, fs: RuleFileSystem): string[] {
  const files: string[] = [];
  const ignored = new Set([
    "node_modules",
    ".git",
    ".nuxt",
    ".next",
    ".output",
    "dist",
    "coverage",
  ]);
  const visit = (dir: string, depth: number) => {
    if (depth > 5) return;
    for (const entry of fs.readDir(dir) ?? []) {
      if (ignored.has(entry.name)) continue;
      const absolute = resolve(dir, entry.name);
      if (entry.isFile() && entry.name === "package.json") files.push(absolute);
      if (entry.isDirectory()) visit(absolute, depth + 1);
    }
  };
  if (fs.stat(root)?.isDirectory()) visit(root, 0);
  return files;
}

export function packageNameFromSpecifier(specifier: string): string {
  if (specifier.startsWith("@")) return specifier.split("/").slice(0, 2).join("/");
  return specifier.split("/")[0];
}

export function isLocalSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith(".") ||
    specifier.startsWith("~/") ||
    specifier.startsWith("@/") ||
    specifier.startsWith("~~/") ||
    specifier.startsWith("@@/")
  );
}

export function isNodeBuiltin(name: string): boolean {
  return name.startsWith("node:") || isBuiltin(name);
}

export function isLikelyTestOrConfig(relativePath: string): boolean {
  return /(^|\/)(test|tests|fixtures|__tests__)\/|\.config\.|package\.json$/.test(relativePath);
}

export function isGeneratedOrAssetImport(specifier: string): boolean {
  const clean = specifier.split("?")[0] ?? specifier;
  return (
    /(^|\/)(\.nuxt|\.next|generated|dist|coverage)\//.test(clean) ||
    /\.(css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|json)$/.test(clean)
  );
}

function allPackageNames(json: Record<string, unknown>): string[] {
  return [
    ...objectKeys(json.dependencies),
    ...objectKeys(json.optionalDependencies),
    ...objectKeys(json.devDependencies),
    ...objectKeys(json.peerDependencies),
  ];
}

function objectKeys(value: unknown): string[] {
  return value && typeof value === "object" ? Object.keys(value) : [];
}

interface PackageEntryResolver {
  exists(path: string): boolean;
  inventoryPaths: readonly string[];
  inventoriedFiles(): Set<string>;
  sourceCandidates(packageRoot: string, entry: string): string[];
}

// Monorepo export maps expand into thousands of candidate paths, most under an unbuilt dist/ or
// below a file (`src/index.ts/index.ts`). Checking each parent directory once lets those misses
// skip the filesystem.
function createPackageEntryResolver(
  inventoryPaths: readonly string[],
  fs: RuleFileSystem,
): PackageEntryResolver {
  let inventoriedFiles: Set<string> | undefined;
  const directories = new Map<string, boolean>();
  const byEntry = new Map<string, string[]>();
  const byTarget = new Map<string, string[]>();
  const mayContainFiles = (directory: string): boolean => {
    let result = directories.get(directory);
    if (result === undefined) {
      const parent = dirname(directory);
      result = parent === directory || mayContainFiles(parent);
      if (result) {
        result = fs.stat(directory)?.isDirectory() ?? false;
      }
      directories.set(directory, result);
    }
    return result;
  };
  const fileExists = (file: string) => mayContainFiles(dirname(file)) && fs.exists(file);
  const existingCandidates = (packageRoot: string, file: string) => {
    const key = `${packageRoot}\0${file}`;
    let files = byTarget.get(key);
    if (!files) {
      const path = relative(packageRoot, file);
      const prefix = `${packageRoot}/`;
      // A normalized path below the package only gains extensions or `/index.*`, so joining
      // matches `resolve` without paying for it on every candidate.
      const joinable = path !== "" && file === prefix + path;
      files = importCandidates(path)
        .map((item) => (joinable ? prefix + item : resolve(packageRoot, item)))
        .filter(fileExists);
      byTarget.set(key, files);
    }
    return files;
  };
  return {
    exists: (path) => fs.exists(path),
    inventoryPaths,
    inventoriedFiles() {
      inventoriedFiles ??= new Set(inventoryPaths.map((file) => resolve(file)));
      return inventoriedFiles;
    },
    sourceCandidates(packageRoot, entry) {
      if (!entry || entry.startsWith("#")) return [];
      const key = `${packageRoot}\0${entry}`;
      let files = byEntry.get(key);
      if (!files) {
        const clean = entry.replace(/^\.\//, "");
        const src = clean
          .replace(/^dist\//, "src/")
          .replace(/\.d\.[cm]?ts$/, ".ts")
          .replace(/\.[cm]?js$/, ".ts")
          .replace(/\.mjs$/, ".ts")
          .replace(/\.cjs$/, ".ts");
        files = [
          ...existingCandidates(packageRoot, resolve(packageRoot, clean)),
          ...existingCandidates(packageRoot, resolve(packageRoot, src)),
        ];
        byEntry.set(key, files);
      }
      return files;
    },
  };
}

function packageEntryCandidates(
  root: string,
  packageRoot: string,
  json: Record<string, unknown>,
  entries: PackageEntryResolver,
): string[] {
  const candidates = new Set<string>();
  const binEntries =
    typeof json.bin === "string"
      ? [json.bin]
      : json.bin && typeof json.bin === "object" && !Array.isArray(json.bin)
        ? Object.values(json.bin)
        : [];
  for (const value of [json.main, json.module, json.types, json.typings, ...binEntries]) {
    if (typeof value !== "string") continue;
    for (const file of entries.sourceCandidates(packageRoot, value)) candidates.add(file);
  }
  const directories = isRecord(json.directories) ? json.directories : undefined;
  if (!json.bin && typeof directories?.bin === "string" && directories.bin) {
    const binRoot = resolve(packageRoot, directories.bin);
    if (isPathInside(packageRoot, binRoot)) {
      const inventoriedFiles = entries.inventoriedFiles();
      for (const file of entries.inventoryPaths) {
        if (!isPathInside(binRoot, file)) continue;
        const path = relative(packageRoot, file);
        for (const candidate of entries.sourceCandidates(packageRoot, path)) {
          if (inventoriedFiles.has(candidate)) candidates.add(candidate);
        }
      }
    }
  }
  collectPackageExportEntries(packageRoot, json.exports, candidates, entries);
  for (const standard of ["src/index.ts", "src/module.ts", "src/preview.ts"]) {
    const absolute = resolve(packageRoot, standard);
    if (entries.exists(absolute)) candidates.add(absolute);
  }
  return [...candidates].filter((file) => isPathInside(root, file));
}

function isPathInside(parent: string, child: string): boolean {
  const path = relative(resolve(parent), resolve(child));
  return (
    path === "" ||
    (!isAbsolute(path) &&
      path !== ".." &&
      !path.startsWith("../") &&
      !path.startsWith("..\\") &&
      !path.startsWith("/") &&
      !path.startsWith("\\"))
  );
}

function collectPackageExportEntries(
  packageRoot: string,
  value: unknown,
  candidates: Set<string>,
  entries: PackageEntryResolver,
): void {
  if (typeof value === "string") {
    for (const file of entries.sourceCandidates(packageRoot, value)) candidates.add(file);
    return;
  }
  if (!value || typeof value !== "object") return;
  const items: unknown[] = Object.values(value);
  for (const item of items) {
    collectPackageExportEntries(packageRoot, item, candidates, entries);
  }
}

export function isLikelyForeignFrameworkFile(
  session: ScanSession,
  relativePath: string,
  deps: PackageDependencyFacts,
): boolean {
  for (const root of deps.foreignRoots) {
    if (root && (relativePath === root || relativePath.startsWith(`${root}/`))) return true;
  }
  return (
    relativePath === "next-env.d.ts" ||
    /(^|\/)examples\/(?:browser|vite|solidstart|tanstack-start|react-router|sveltekit|nextjs)\//.test(
      relativePath,
    ) ||
    /(^|\/)next\.config\.[cm]?[jt]s$/.test(relativePath) ||
    /(^|\/)(?:proxy|instrumentation|middleware)\.[jt]s$/.test(relativePath) ||
    /(^|\/)app\/actions\.[jt]sx?$/.test(relativePath) ||
    /(^|\/)app\/(?:layout|page|loading|not-found|error|global-error|template)\.[jt]sx?$/.test(
      relativePath,
    ) ||
    /(^|\/)app\/.+\/route\.[jt]s$/.test(relativePath)
  );
}

export function isIgnoredDependencyForUnusedReport(dep: string): boolean {
  return (
    dep.startsWith("@types/") ||
    dep.startsWith("@iconify-json/") ||
    /^(typescript|vue-tsc|vite|vitest|eslint|prettier|tsx|ts-node|jiti)$/.test(dep) ||
    /^(vue|h3)$/.test(dep) ||
    dep.startsWith("@libsql/") ||
    /^@nuxt\/(?:cli|kit|schema|fonts)$/.test(dep)
  );
}

export function isTypeSurfaceFile(relativePath: string): boolean {
  return /\.d\.[cm]?ts$/.test(relativePath) || /(^|\/)(types|shared\/types)\//.test(relativePath);
}

export function importCandidates(base: string): string[] {
  const clean = base.replace(/^\.\//, "");
  const outputExtension = clean.match(/\.(?:js|jsx|mjs|cjs)$/)?.[0];
  const sourceCandidates = outputExtension
    ? [
        clean.slice(0, -outputExtension.length) + outputExtension.replace("js", "ts"),
        ...(outputExtension === ".js" ? [clean.slice(0, -3) + ".tsx"] : []),
      ]
    : [];
  const exts = [
    ".ts",
    ".tsx",
    ".d.ts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".json",
    ".vue",
    "/index.ts",
    "/index.d.ts",
    "/index.js",
    "/index.json",
    "/index.vue",
  ];
  return [clean, ...sourceCandidates, ...exts.map((ext) => `${clean}${ext}`)];
}
