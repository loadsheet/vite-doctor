import { isBuiltin } from "node:module";
import { basename } from "node:path";
import { dirname, isAbsolute, relative, resolve } from "pathe";
import type { RuleFileSystem } from "../../../core/primitives.js";
import { isRecord } from "../../../core/internal/utils.js";
import type { EntryReach, ImportHop, PackageArtifacts, PackageReference } from "./index.js";
import {
  defaultEntry,
  parsePackageManifest,
  subpathExports,
  winningExportKey,
  validExportTarget,
  type PackageManifest,
} from "./manifest.js";
import {
  declarationExtension,
  parseModule,
  hasRuntimeModuleSyntax,
  importEdges,
  positionOf,
  type ImportEdge,
  type ParsedModule,
} from "./module-graph.js";
import { resolvePackageImport } from "./package-imports.js";

export function mergeReaches(left: EntryReach[], right: EntryReach[]): EntryReach[] {
  const merged = new Map<string, EntryReach>();
  for (const reach of [...left, ...right]) {
    const key = `${reach.entry}\0${reach.branch}\0${reach.mode}\0${reach.executionRequired}\0${reach.required}`;
    if (!merged.has(key)) merged.set(key, reach);
  }
  return [...merged.values()];
}

interface Origin {
  branch?: string;
  mode?: "import" | "require";
  entry?: string;
  via?: ImportHop;
}

const scriptExtension = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;

interface QueuedFile {
  path: string;
  kind: "runtime" | "types";
  required: boolean;
  declarationBacked?: boolean;
  entry?: string;
  branch?: string;
  mode?: "import" | "require";
  via?: ImportHop;
}

/** What one walk of a package's import graph, for one node-addons selection, shares. */
interface WalkState {
  fs: RuleFileSystem;
  root: string;
  addons: boolean;
  manifest: PackageManifest;
  manifestPath: string;
  manifestText: string;
  references: PackageReference[];
  missing: Set<string>;
  visited: Set<string>;
  queue: QueuedFile[];
  parsedFiles: Map<string, ParsedModule>;
  edgesByFile: Map<string, ImportEdge[]>;
  typedTargets: boolean;
}

/** A public package's real root and package.json, or null when it is missing or private. */
export interface PublicManifest {
  root: string;
  manifest: PackageManifest;
  manifestPath: string;
  manifestText: string;
}

export function readPublicManifest(fs: RuleFileSystem, path: string): PublicManifest | null {
  const root = fs.realpath(path) ?? path;
  const manifestPath = resolve(root, "package.json");
  const manifestText = fs.readText(manifestPath);
  if (manifestText === undefined) return null;
  const manifest = parsePackageManifest(JSON.parse(manifestText));
  if (manifest.private) return null;
  return { root, manifest, manifestPath, manifestText };
}

export function readPackageArtifactsForMode(
  fs: RuleFileSystem,
  { root, manifest, manifestPath, manifestText }: PublicManifest,
  addons: boolean,
): PackageArtifacts {
  const state: WalkState = {
    fs,
    root,
    addons,
    manifest,
    manifestPath,
    manifestText,
    references: [],
    missing: new Set(),
    visited: new Set(),
    queue: [],
    // Each entry walks its own graph, so files shared between entries are parsed once.
    parsedFiles: new Map(),
    edgesByFile: new Map(),
    typedTargets: false,
  };

  enqueueManifestEntries(state);
  for (let i = 0; i < state.queue.length; i++) {
    const current = state.queue[i];
    const key = `${current.path}:${current.kind}:${current.required}:${current.declarationBacked ?? false}:${current.entry ?? ""}:${current.branch ?? ""}`;
    if (state.visited.has(key)) continue;
    state.visited.add(key);
    addBrowserReplacement(state, current);
    followImports(state, current);
  }
  return {
    root: state.root,
    manifest: state.manifest,
    references: uniqueReferences(state.references),
    missing: [...state.missing],
  };
}

/** Queues every entry the manifest declares: exports, main, module, browser, types and bin. */
function enqueueManifestEntries(state: WalkState): void {
  const rootTyped = Boolean(
    (state.manifest.types && typed(state, state.manifest.types)) ||
    (state.manifest.typings && typed(state, state.manifest.typings)) ||
    Object.values(state.manifest.typesVersions ?? {}).some((version) =>
      Object.entries(version).some(
        ([pattern, entries]) => pattern === "*" && entries.some((entry) => typed(state, entry)),
      ),
    ) ||
    (state.manifest.main && typed(state, state.manifest.main)),
  );

  if (state.manifest.exports != null) {
    const exports = state.manifest.exports;
    const subpaths = subpathExports(exports);
    if (subpaths) {
      for (const [subpath, value] of Object.entries(subpaths)) {
        addTargets(state, value, subpath, "import");
        addTargets(state, value, subpath, "require");
      }
    } else {
      addTargets(state, exports, defaultEntry, "import");
      addTargets(state, exports, defaultEntry, "require");
    }
  } else if (!state.manifest.main && !state.manifest.module) {
    if (state.fs.exists(resolve(state.root, "index.js")))
      enqueue(state, "index.js", "runtime", true, state.root, true, true, false, rootTyped, {
        entry: defaultEntry,
      });
  }
  if (state.manifest.main)
    enqueue(
      state,
      state.manifest.main,
      "runtime",
      true,
      state.root,
      "main",
      true,
      false,
      rootTyped,
      {
        entry: defaultEntry,
      },
    );
  if (state.manifest.module)
    enqueue(
      state,
      state.manifest.module,
      "runtime",
      true,
      state.root,
      true,
      true,
      false,
      rootTyped,
      {
        entry: defaultEntry,
      },
    );
  if (typeof state.manifest.browser === "string")
    enqueue(
      state,
      state.manifest.browser,
      "runtime",
      true,
      state.root,
      false,
      true,
      false,
      rootTyped,
      {
        entry: defaultEntry,
      },
    );
  else if (state.manifest.browser) {
    for (const [original, entry] of Object.entries(state.manifest.browser))
      if (entry && entry.startsWith("."))
        enqueue(
          state,
          entry,
          "runtime",
          false,
          state.root,
          false,
          true,
          false,
          rootTyped || typed(state, original),
        );
  }
  for (const entry of [state.manifest.types, state.manifest.typings])
    if (entry) enqueue(state, entry, "types", false, state.root, false);
  const bin = Array.isArray(state.manifest.bin)
    ? Object.fromEntries(state.manifest.bin.map((entry) => [basename(entry), entry]))
    : state.manifest.bin;
  if (typeof bin === "string") enqueue(state, bin, "runtime", false, state.root, false, true);
  else if (bin)
    for (const entry of Object.values(bin))
      enqueue(state, entry, "runtime", false, state.root, false, true);
  for (const version of Object.values(state.manifest.typesVersions ?? {}))
    for (const entries of Object.values(version))
      for (const entry of entries) enqueue(state, entry, "types", false, state.root, false);
}

/** Records the package a `browser` field maps a required file to, or queues its local replacement. */
function addBrowserReplacement(state: WalkState, current: QueuedFile): void {
  if (current.required && state.manifest.browser && typeof state.manifest.browser === "object") {
    for (const [original, replacement] of Object.entries(state.manifest.browser)) {
      if (!replacement || resolve(state.root, original) !== current.path) continue;
      if (replacement.startsWith(".")) {
        enqueue(
          state,
          replacement,
          "runtime",
          true,
          state.root,
          false,
          true,
          false,
          current.declarationBacked,
          { entry: current.entry, branch: current.branch, mode: current.mode, via: current.via },
        );
        continue;
      }
      const packageName = externalPackageName(replacement);
      if (!packageName) continue;
      const keyOffset = state.manifestText.indexOf(JSON.stringify(original));
      const offset = state.manifestText.indexOf(JSON.stringify(replacement), keyOffset);
      const start = offset < 0 ? 0 : offset;
      const before = state.manifestText.slice(0, start);
      const line = before.split("\n").length;
      state.references.push({
        specifier: replacement,
        packageName,
        typeReference: false,
        kind: "runtime",
        required: current.entry === defaultEntry,
        reaches: current.entry
          ? [
              {
                entry: current.entry,
                branch: current.branch,
                mode: current.mode,
                executionRequired: true,
                required: true,
                via: {
                  file: state.manifestPath,
                  line,
                  specifier: replacement,
                  previous: current.via,
                },
              },
            ]
          : [],
        file: state.manifestPath,
        range: {
          start,
          end: start + JSON.stringify(replacement).length,
          line,
          column: start - before.lastIndexOf("\n"),
        },
      });
    }
  }
}

/** Queues the local files `current` imports and records the packages it references. */
function followImports(state: WalkState, current: QueuedFile): void {
  const parsed =
    state.parsedFiles.get(current.path) ??
    parseModule(current.path, state.fs.readText(current.path) ?? "");
  state.parsedFiles.set(current.path, parsed);
  const scope = packageScope(state, current.path);
  const edgesKey = `${current.path}:${current.kind}:${current.declarationBacked ?? false}`;
  let edges = state.edgesByFile.get(edgesKey);
  if (!edges) {
    const commonjs =
      commonjsModule(state, current.path) &&
      (explicitCommonjsModule(state, current.path) || !hasRuntimeModuleSyntax(parsed.program));
    edges = importEdges(
      parsed,
      current.kind,
      commonjs,
      explicitCommonjsModule(state, current.path),
      !current.declarationBacked && !/\.(?:[cm]?ts|tsx)$/.test(current.path),
    );
    state.edgesByFile.set(edgesKey, edges);
  }
  for (const edge of edges) {
    const required = current.required && edge.required;
    const executionRequired = required && !edge.resolutionOnly;
    const hop = (specifier: string): Origin =>
      current.entry
        ? {
            entry: current.entry,
            branch: current.branch,
            mode: current.mode,
            via: {
              file: current.path,
              line: positionOf(parsed, edge.start).line + 1,
              specifier,
              previous: current.via,
            },
          }
        : {};
    for (const { specifier, kind, required: selectedRequired } of resolvePackageImport(
      edge.specifier,
      scope.manifest.imports,
      edge.kind,
      edge.probe === "commonjs" ? "require" : "import",
      new Set(),
      undefined,
      scope.directory,
      state.addons,
    )) {
      if (specifier.startsWith(".")) {
        enqueue(
          state,
          specifier,
          kind,
          executionRequired && selectedRequired && kind === "runtime",
          edge.specifier.startsWith("#") ? scope.directory : dirname(current.path),
          edge.specifier.startsWith("#")
            ? false
            : edge.probe || kind === "types" || /\.(?:[cm]?ts|tsx|jsx)$/.test(current.path),
          false,
          /\.(?:[cm]?ts|tsx)$/.test(current.path),
          current.declarationBacked,
          hop(edge.specifier),
        );
        continue;
      }
      const packageName = edge.typeReference ? specifier : externalPackageName(specifier);
      if (!packageName) continue;
      if (packageName === scope.manifest.name) {
        const exports = scope.manifest.exports;
        const entries = subpathExports(exports) ?? { ".": exports ?? scope.manifest.main };
        const aliases = Object.fromEntries(
          Object.entries(entries).map(([key, value]) => [`#self${key.slice(1)}`, value]),
        );
        for (const target of resolvePackageImport(
          `#self${specifier.slice(packageName.length)}`,
          aliases,
          kind,
          edge.probe === "commonjs" ? "require" : "import",
          new Set(),
          scope.directory,
          undefined,
          state.addons,
        )) {
          if (target.specifier.startsWith("."))
            enqueue(
              state,
              target.specifier,
              target.kind,
              executionRequired && selectedRequired && target.required && target.kind === "runtime",
              scope.directory,
              exports === undefined ? "main" : false,
              true,
              false,
              current.declarationBacked,
              hop(edge.specifier),
            );
        }
        continue;
      }
      const position = positionOf(parsed, edge.start);
      const referenceRequired = required && selectedRequired && kind === "runtime";
      const reach = hop(edge.specifier);
      state.references.push({
        specifier,
        loadMode: edge.probe === "commonjs" ? "require" : "import",
        packageName,
        typeReference: edge.typeReference ?? false,
        kind,
        required: referenceRequired && current.entry === defaultEntry,
        ...(edge.dynamic ? { dynamic: edge.dynamic } : {}),
        reaches:
          kind === "runtime" && reach.entry && reach.via
            ? [
                {
                  entry: reach.entry,
                  branch: reach.branch,
                  mode: reach.mode,
                  executionRequired: executionRequired && selectedRequired,
                  required: referenceRequired,
                  via: reach.via,
                },
              ]
            : [],
        file: current.path,
        range: {
          start: edge.start,
          end: edge.end,
          line: position.line + 1,
          column: position.character + 1,
        },
      });
    }
  }
}

function uniqueReferences(references: PackageReference[]): PackageReference[] {
  const unique = new Map<string, PackageReference>();
  for (const reference of references) {
    const key = `${reference.file}:${reference.range.start}:${reference.packageName}:${reference.kind}`;
    const previous = unique.get(key);
    unique.set(key, {
      ...reference,
      required: reference.required || Boolean(previous?.required),
      reaches: mergeReaches(previous?.reaches ?? [], reference.reaches),
    });
  }
  return [...unique.values()];
}

function inside(state: WalkState, path: string) {
  const rel = relative(state.root, path);
  return (
    !isAbsolute(rel) &&
    rel !== ".." &&
    !rel.startsWith("../") &&
    !rel.split("/").includes("node_modules")
  );
}

function commonjsModule(state: WalkState, path: string): boolean {
  if (/\.c(?:js|ts)$/.test(path)) return true;
  if (/\.m(?:js|ts)$/.test(path)) return false;
  for (let directory = dirname(path); inside(state, directory); directory = dirname(directory)) {
    const manifestPath = resolve(directory, "package.json");
    if (state.fs.exists(manifestPath))
      return JSON.parse(state.fs.readText(manifestPath) ?? "").type !== "module";
    if (directory === state.root) break;
  }
  return true;
}

function explicitCommonjsModule(state: WalkState, path: string): boolean {
  if (/\.c(?:js|ts)$/.test(path)) return true;
  for (let directory = dirname(path); inside(state, directory); directory = dirname(directory)) {
    const manifestPath = resolve(directory, "package.json");
    if (state.fs.exists(manifestPath))
      return JSON.parse(state.fs.readText(manifestPath) ?? "").type === "commonjs";
    if (directory === state.root) break;
  }
  return false;
}

function packageScope(
  state: WalkState,
  path: string,
): { directory: string; manifest: PackageManifest } {
  for (let directory = dirname(path); inside(state, directory); directory = dirname(directory)) {
    const scopedManifest = resolve(directory, "package.json");
    if (state.fs.exists(scopedManifest))
      return {
        directory,
        manifest:
          directory === state.root
            ? state.manifest
            : parsePackageManifest(JSON.parse(state.fs.readText(scopedManifest) ?? "")),
      };
    if (directory === state.root) break;
  }
  return { directory: state.root, manifest: state.manifest };
}

function commonjsFile(state: WalkState, path: string): string | undefined {
  const suffixes = ["", ".js", ".json", ".node"];
  const findFile = (paths: string[]) =>
    paths.find((candidate) => state.fs.stat(candidate)?.isFile());
  const file = findFile(suffixes.map((suffix) => path + suffix));
  if (file) return file;
  if (!state.fs.stat(path)?.isDirectory() || !inside(state, state.fs.realpath(path) ?? path))
    return;
  const manifestPath = resolve(path, "package.json");
  if (state.fs.exists(manifestPath)) {
    const scoped = JSON.parse(state.fs.readText(manifestPath) ?? "");
    if (isRecord(scoped) && typeof scoped.main === "string" && scoped.main) {
      const main = resolve(path, scoped.main);
      if (!inside(state, main)) return;
      const entry = findFile([
        ...suffixes.map((suffix) => main + suffix),
        ...suffixes.slice(1).map((suffix) => resolve(main, "index" + suffix)),
      ]);
      if (entry) return entry;
    }
  }
  return findFile(suffixes.slice(1).map((suffix) => resolve(path, "index" + suffix)));
}

function enqueue(
  state: WalkState,
  target: string,
  kind: "runtime" | "types",
  required: boolean,
  from = state.root,
  probe: boolean | "main" | "commonjs" = true,
  adjacentDeclaration = false,
  sourceResolution = false,
  declarationBacked = false,
  origin: Origin = {},
) {
  const path = resolve(from, target);
  if (!inside(state, path)) return;
  if (target.includes("*")) {
    const matches = state.fs
      .glob(path.replace("*", "**/*"))
      .filter((match) => state.fs.stat(match)?.isFile() === true);
    if (!matches.length) state.missing.add(relative(state.root, path));
    const star = path.indexOf("*");
    for (const match of matches) {
      // Each file a pattern export matches is its own subpath, such as "./drivers/redis" for
      // "./drivers/*"; an exact export key for the same subpath takes precedence, as in Node.
      let matchOrigin = origin;
      if (origin.entry?.includes("*")) {
        const suffix = path.slice(star + 1);
        if (!match.startsWith(path.slice(0, star)) || !match.endsWith(suffix)) continue;
        const entry = origin.entry.replace("*", match.slice(star, match.length - suffix.length));
        if (
          isRecord(state.manifest.exports) &&
          winningExportKey(state.manifest.exports, entry) !== origin.entry
        )
          continue;
        matchOrigin = { ...origin, entry, branch: `${origin.branch}\0${entry}` };
      }
      enqueue(
        state,
        match,
        kind,
        required,
        from,
        false,
        adjacentDeclaration,
        sourceResolution,
        declarationBacked,
        matchOrigin,
      );
    }
    return;
  }
  const candidates = probe
    ? kind === "types"
      ? typeCandidates(path)
      : probe === "main" || (probe === "commonjs" && !sourceResolution)
        ? [
            commonjsFile(state, path),
            ...(probe === "main" && state.manifest.exports == null
              ? [".js", ".json", ".node"].map((suffix) => resolve(state.root, `index${suffix}`))
              : []),
          ].filter((file): file is string => file !== undefined)
        : [
            ...(sourceResolution ? sourceCandidates(path) : []),
            path,
            ...[
              ...(sourceResolution ? [".ts", ".tsx"] : []),
              ".js",
              ".mjs",
              ".cjs",
              ".jsx",
              ...(sourceResolution ? ["/index.ts", "/index.tsx"] : []),
              "/index.js",
              "/index.mjs",
              "/index.cjs",
              "/index.jsx",
            ].map((ext) => path + ext),
          ]
    : [path];
  const file = candidates.find((candidate) => state.fs.stat(candidate)?.isFile());
  if (!file) {
    state.missing.add(relative(state.root, path));
    return;
  }
  if (!inside(state, state.fs.realpath(file) ?? file) || !scriptExtension.test(file)) return;
  const resolvedKind = declarationExtension.test(file) ? "types" : kind;
  const declaration =
    resolvedKind === "runtime"
      ? typeCandidates(file).find(
          (candidate) => declarationExtension.test(candidate) && state.fs.exists(candidate),
        )
      : undefined;
  state.queue.push({
    path: file,
    kind: resolvedKind,
    required: required && resolvedKind === "runtime",
    declarationBacked:
      resolvedKind === "runtime" &&
      (declarationBacked || Boolean(adjacentDeclaration && declaration)),
    ...(resolvedKind === "runtime"
      ? { ...origin, branch: origin.branch ?? `${origin.entry}\0${file}` }
      : {}),
  });
  if (resolvedKind === "runtime" && adjacentDeclaration && declaration)
    state.queue.push({ path: declaration, kind: "types", required: false });
}

function targets(
  state: WalkState,
  value: unknown,
  kind: "runtime" | "types" = "runtime",
  mode: "import" | "require" = "import",
  selectAddons = true,
): string[] | "blocked" | undefined {
  if (typeof value === "string") {
    if (!validExportTarget(value, state.root) || !inside(state, resolve(state.root, value)))
      return "blocked";
    return [value];
  }
  if (value === null) return "blocked";
  if (Array.isArray(value)) {
    let blocked = value.length === 0;
    for (const item of value) {
      const result = targets(state, item, kind, mode, selectAddons);
      if (Array.isArray(result)) return result;
      if (result === "blocked") blocked = true;
    }
    return blocked ? "blocked" : undefined;
  }
  if (value && typeof value === "object") {
    if (kind === "runtime")
      for (const [condition, item] of Object.entries(value))
        if (condition === "types" || condition.startsWith("types@")) {
          const declarations = targets(state, item, "types", mode, selectAddons);
          if (Array.isArray(declarations)) {
            state.typedTargets ||= declarations.some((declaration) => typed(state, declaration));
            for (const declaration of declarations)
              enqueue(state, declaration, "types", false, state.root, false, true);
          }
        }
    for (const [condition, item] of Object.entries(value)) {
      if (
        condition !== "default" &&
        condition !== "node" &&
        !(selectAddons && condition === "node-addons") &&
        condition !== mode
      )
        continue;
      const resolved = targets(state, item, kind, mode, selectAddons);
      if (resolved) return resolved;
    }
  }
  return undefined;
}

function addTargets(state: WalkState, value: unknown, entry: string, mode: "import" | "require") {
  state.typedTargets = false;
  const selected = targets(state, value, "runtime", mode, state.addons);
  if (Array.isArray(selected))
    for (const target of selected)
      enqueue(state, target, "runtime", true, state.root, false, true, false, state.typedTargets, {
        entry,
        branch: `${entry}\0${target}\0${mode}`,
        mode,
      });
}

function typed(state: WalkState, path: string) {
  const resolved = resolve(state.root, path);
  const candidates = path.includes("*")
    ? state.fs
        .glob(resolved.replaceAll("*", "**/*"))
        .filter((candidate) => state.fs.stat(candidate)?.isFile() === true)
    : typeCandidates(resolved);
  return candidates.some(
    (candidate) => declarationExtension.test(candidate) && state.fs.exists(candidate),
  );
}

function typeCandidates(path: string) {
  const stem = path.replace(/\.(?:[cm]?js|jsx)$/, "");
  const declarations = path.endsWith(".mjs")
    ? [stem + ".d.mts"]
    : path.endsWith(".cjs")
      ? [stem + ".d.cts"]
      : [stem + ".d.ts"];
  return [
    ...declarations,
    path,
    ...[".d.ts", ".d.mts", ".d.cts", "/index.d.ts", "/index.d.mts", "/index.d.cts"].map(
      (ext) => path + ext,
    ),
  ];
}

function sourceCandidates(path: string): string[] {
  if (path.endsWith(".jsx")) return [path.replace(/\.jsx$/, ".tsx"), path.replace(/\.jsx$/, ".ts")];
  if (path.endsWith(".js")) return [path.replace(/\.js$/, ".ts"), path.replace(/\.js$/, ".tsx")];
  if (/\.[cm]js$/.test(path)) return [path.replace(/js$/, "ts")];
  return [];
}

function externalPackageName(specifier: string): string | null {
  if (!specifier || isBuiltin(specifier) || /^(?:[.#/]|[a-zA-Z][\w+.-]*:)/.test(specifier))
    return null;
  return specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
}
