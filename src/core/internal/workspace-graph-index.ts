// Lookup tables over a WorkspaceGraph: virtual roots, alias bases and import candidates.
import { isAbsolute } from "node:path";
import { dirname, relative, resolve } from "pathe";
import type { FileFacts, RuleFileSystem, VirtualRootNode } from "../primitives.js";
import type { ScanSession } from "./scan-session.js";
import { projectNuxtInventories } from "./workspace-nuxt.js";
import {
  importCandidates,
  isLocalSpecifier,
  type PackageDependencyFacts,
  readPackageDeps,
} from "./workspace-dependencies.js";

export interface GraphIndex {
  resolveImport(from: FileFacts, specifier: string): number | undefined;
  /** The source file of the run at `path`, an absolute path that may omit the extension. */
  resolveFile(path: string): number | undefined;
  packageDeps(): PackageDependencyFacts;
}

export function createGraphIndex(session: ScanSession, fs: RuleFileSystem): GraphIndex {
  const byRelativePath = new Map(session.facts.map((fact) => [fact.relativePath, fact.fileId]));
  const resolved = new Map<string, number | undefined>();
  const directories = new Map<string, string>();
  const aliasKeys = new WeakMap<Record<string, string>, string[]>();
  let packageDeps: PackageDependencyFacts | undefined;

  const firstMatch = (bases: string[]): number | undefined => {
    for (const base of bases) {
      for (const candidate of importCandidates(base)) {
        const match = byRelativePath.get(candidate);
        if (match !== undefined) return match;
      }
    }
    return undefined;
  };

  const resolveFile = (path: string): number | undefined => {
    const file = relative(session.root, path);
    if (file.startsWith("../") || isAbsolute(file)) return undefined;
    return firstMatch([file]);
  };

  const sourceDirectory = (from: FileFacts): string => {
    let directory = directories.get(from.path);
    if (directory === undefined) {
      directory = dirname(from.path);
      directories.set(from.path, directory);
    }
    return directory;
  };

  const resolveUncached = (from: FileFacts, specifier: string): number | undefined => {
    const packageRoot = packageRootForFile(session, from.path);
    if (specifier.startsWith("~~/") || specifier.startsWith("@@/")) {
      const roots = packageRoot ? [packageRoot] : ["", ...workspacePackageRoots(session)];
      return firstMatch(rootAliasImportBases(roots, specifier.slice(3)));
    }
    if (specifier.startsWith("~/") || specifier.startsWith("@/")) {
      const base = specifier.slice(2);
      const roots = aliasImportRoots(session, packageRoot);
      return firstMatch(roots.map((root) => (root ? `${root}/${base}` : base)));
    }
    return firstMatch([relative(session.root, resolve(sourceDirectory(from), specifier))]);
  };

  return {
    resolveFile,
    resolveImport(from, specifier) {
      const project = session.handlesByPath.get(from.path)?.project;
      const nuxt = project?.nuxt;
      if (project && nuxt && !specifier.startsWith(".")) {
        const aliases = nuxt.manifest?.aliases;
        if (aliases) {
          let keys = aliasKeys.get(aliases);
          if (!keys) {
            keys = Object.keys(aliases).sort((left, right) => right.length - left.length);
            aliasKeys.set(aliases, keys);
          }
          const alias = keys.find((key) => specifier === key || specifier.startsWith(`${key}/`));
          if (alias && !["~", "@", "~~", "@@"].includes(alias))
            return resolveFile(
              resolve(project.root, aliases[alias], specifier.slice(alias.length + 1)),
            );
        }
        if (specifier.startsWith("#shared/")) {
          const layer = nuxt.layers.find(
            (entry) => resolve(project.root, entry.root) === project.root,
          );
          return resolveFile(
            resolve(project.root, layer?.sharedDir ?? "shared", specifier.slice(8)),
          );
        }
      }
      if (!isLocalSpecifier(specifier)) return undefined;
      // Alias imports are scoped to the importing Nuxt package; relative ones are per directory.
      const key = specifier.startsWith(".")
        ? `${sourceDirectory(from)}\0${specifier}`
        : `${packageRootForFile(session, from.path) ?? ""}\0${specifier}`;
      if (resolved.has(key)) return resolved.get(key);
      const target = resolveUncached(from, specifier);
      resolved.set(key, target);
      return target;
    },
    packageDeps() {
      packageDeps ??= readPackageDeps(
        session.root,
        session.files.map((entry) => entry.path),
        fs,
      );
      return packageDeps;
    },
  };
}

export function createVirtualRoots(
  session: ScanSession,
  index: GraphIndex,
  fileIdsByPath: Map<string, number>,
): VirtualRootNode[] {
  const roots: VirtualRootNode[] = [];
  const addRoot = (kind: VirtualRootNode["kind"], file: string | undefined, evidence: string) => {
    if (!file) return;
    const absolute = resolve(session.root, file);
    roots.push({
      id: `${kind}:${absolute}`,
      kind,
      file: absolute,
      fileId: fileIdsByPath.get(absolute),
      evidence,
    });
  };

  addRoot("package", "package.json", "package metadata");
  for (const file of index.packageDeps().entryFiles) {
    roots.push({
      id: `package-entry:${file}`,
      kind: "package",
      file,
      fileId: fileIdsByPath.get(file),
      evidence: "package entrypoint",
    });
  }
  for (const fact of session.facts) {
    if (
      /(^|\/)(app\.vue|main\.[cm]?[jt]sx?|index\.[cm]?[jt]sx?)$/.test(fact.relativePath) ||
      /(^|\/)app\/error\.vue$/.test(fact.relativePath) ||
      /(^|\/)(pages|layouts|middleware|plugins|components|server\/(?:api|routes|middleware|plugins|utils))\//.test(
        fact.relativePath,
      ) ||
      /(^|\/)src\/runtime\//.test(fact.relativePath) ||
      /(^|\/)composables\/[^/]+\.[cm]?[jt]s$/.test(fact.relativePath) ||
      /(^|\/)content\/.+\.mdc?$/.test(fact.relativePath)
    ) {
      roots.push({
        id: `convention:${fact.relativePath}`,
        kind:
          fact.relativePath.includes("/server/") || fact.relativePath.startsWith("server/")
            ? "nuxt-server"
            : "config",
        file: fact.path,
        fileId: fact.fileId,
        evidence: "filesystem convention",
      });
    }
  }

  for (const nuxt of projectNuxtInventories(session.project)) {
    for (const page of nuxt.manifest?.pages ?? [])
      addRoot("nuxt-page", page.file, "Nuxt manifest page");
    for (const plugin of nuxt.manifest?.pluginFiles ?? [])
      addRoot("nuxt-plugin", plugin, "Nuxt manifest plugin");
    for (const handler of [
      ...nuxt.serverDirs.api,
      ...nuxt.serverDirs.routes,
      ...nuxt.serverDirs.middleware,
      ...nuxt.serverDirs.plugins,
    ])
      addRoot("nuxt-server", handler, "Nuxt server handler");
    for (const component of nuxt.components.values())
      addRoot("nuxt-component", component.file, "Nuxt manifest component");
    for (const source of nuxt.moduleSources ?? [])
      addRoot("nuxt-module", source.root, `Nuxt module source ${source.module}`);
  }
  return roots;
}

function aliasImportRoots(session: ScanSession, packageRoot?: string): string[] {
  if (packageRoot) {
    const inventory = nuxtInventoryForRoot(session, packageRoot);
    const roots = new Set<string>([
      packageRoot === "." ? "" : packageRoot,
      packageRoot === "." ? "app" : `${packageRoot}/app`,
      packageRoot === "." ? "shared" : `${packageRoot}/shared`,
    ]);
    for (const root of inventory?.manifest?.appScanRoots ?? [])
      roots.add(relative(session.root, root));
    return [...roots];
  }
  const roots = new Set(["", "app", "shared"]);
  for (const nuxt of projectNuxtInventories(session.project)) {
    for (const root of nuxt.manifest?.appScanRoots ?? []) roots.add(relative(session.root, root));
  }
  for (const fact of session.facts) {
    const appIndex = fact.relativePath.indexOf("/app/");
    if (appIndex > 0) {
      const prefix = fact.relativePath.slice(0, appIndex);
      roots.add(`${prefix}/app`);
      roots.add(`${prefix}/shared`);
    }
  }
  return [...roots];
}

function packageRootForFile(session: ScanSession, file: string): string | undefined {
  const roots = [
    ...(session.project.workspaceNuxt ?? []).map((item) => item.root),
    ...(session.project.workspacePackages ?? [])
      .filter((item) => item.framework === "nuxt")
      .map((item) => item.root),
  ];
  const relativeFile = relative(session.root, file);
  return roots
    .filter((root) => root === "." || relativeFile === root || relativeFile.startsWith(`${root}/`))
    .sort((a, b) => b.length - a.length)[0];
}

function nuxtInventoryForRoot(session: ScanSession, root: string) {
  if (root === "." && session.project.nuxt) return session.project.nuxt;
  return (
    session.project.workspaceNuxt?.find((item) => item.root === root)?.nuxt ??
    (session.project.nuxt &&
    session.project.workspacePackages?.some(
      (item) => item.root === root && item.framework === "nuxt",
    )
      ? session.project.nuxt
      : undefined)
  );
}

function rootAliasImportBases(roots: readonly string[], base: string): string[] {
  const bases: string[] = [];
  for (const root of roots) {
    bases.push(root ? `${root}/${base}` : base);
    if (base.startsWith("server/")) {
      const withoutServer = base.slice("server/".length);
      bases.push(root ? `${root}/${withoutServer}` : withoutServer);
    }
  }
  return bases;
}

function workspacePackageRoots(session: ScanSession): string[] {
  const roots = new Set<string>();
  for (const fact of session.facts) {
    const segments = fact.relativePath.split("/");
    if (segments[0] === "apps" && segments[1]) roots.add(`apps/${segments[1]}`);
    const appIndex = fact.relativePath.indexOf("/app/");
    if (appIndex > 0) roots.add(fact.relativePath.slice(0, appIndex));
    if (/(^|\/)nuxt\.config\.[cm]?[jt]s$/.test(fact.relativePath)) {
      const root = dirname(fact.relativePath);
      if (root !== ".") roots.add(root);
    }
  }
  return [...roots];
}
