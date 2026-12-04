import { isAbsolute } from "node:path";
import { join, relative, resolve } from "pathe";
import picomatch from "picomatch";
import type {
  AutoImportEntry,
  FileFacts,
  ImportGraphEdge,
  NuxtProjectInfo,
  SourceFileHandle,
  SourceRange,
} from "../primitives.js";
import type { EvidenceGap } from "./cache-store.js";
import type { ScanSession } from "./scan-session.js";
import type { GraphIndex } from "./workspace-graph-index.js";
import { moduleExportName } from "../ast.js";
import { loadSourceFile, walkAstFacts } from "./facts.js";
import { verifyNitroAutoImportScan } from "./nitro-auto-import-scan.js";
import { appAliases, sourcePath } from "./nuxt-import-paths.js";
import {
  analyzeScript,
  scopeDialect,
  unresolvedScriptReferences,
  type ScopeDialect,
  type ScopeReference,
  type ScriptScope,
} from "./script-scope.js";
import { createVueScriptForParsing, templateUsedImports } from "./sfc.js";

/** A file reading a binding that Nuxt or Nitro auto-imports from another source file of the run. */
export interface AutoImportEdge {
  from: number;
  to: number;
  autoImportBundle: NonNullable<ImportGraphEdge["autoImportBundle"]>;
  /** The auto-imported identifier, such as `useCart`. */
  name: string;
  possible?: true;
  /** The imported name in `#imports`, or the file's first unshadowed read of `name`. */
  range: SourceRange;
  requiresVerbatimModuleSyntax?: boolean;
}

const edgesBySession = new WeakMap<ScanSession, Promise<readonly AutoImportEdge[]>>();
const completedEdges = new WeakMap<ScanSession, readonly AutoImportEdge[]>();

/** Auto-import edges collected for this run, or none when nothing asked for them. */
export function sessionAutoImportEdges(session: ScanSession): readonly AutoImportEdge[] {
  return completedEdges.get(session) ?? [];
}

/**
 * Collects edges for unshadowed runtime reads and explicit `#imports` bindings whose source is a
 * file of the run.
 * Files reachable from both entry graphs resolve independently against both registries.
 * Auto-imports from packages (`ref`, `useFetch`) never become edges.
 * Templates can retain written imports but do not contribute implicit edges here. Only a
 * current Nuxt manifest proves which names are auto-imported, so a registry that is missing,
 * or that lists an export its file no longer has,
 * gives no auto-import edges and an evidence gap instead. Concurrent callers share one collection.
 */
export function collectAutoImportEdges(
  session: ScanSession,
  index: GraphIndex,
): Promise<readonly AutoImportEdge[]> {
  let pending = edgesBySession.get(session);
  if (!pending) {
    pending = collect(session, index).then((edges) => {
      completedEdges.set(session, edges);
      return edges;
    });
    edgesBySession.set(session, pending);
  }
  return pending;
}

/** A file waiting in one bundle's walk, with the Nuxt project that owns it. */
interface QueuedFile {
  fact: FileFacts;
  nuxt: NuxtProjectInfo;
}

/** What one collection of auto-import edges shares across files. */
interface Collection {
  session: ScanSession;
  index: GraphIndex;
  edges: AutoImportEdge[];
  /** Each Nuxt or Nitro registry, keyed by project id and bundle. */
  registries: Map<string, Registry>;
  gaps: Map<string, EvidenceGap>;
  factsById: Map<number, FileFacts>;
  ids: Map<NuxtProjectInfo, number>;
  serverFiles: Set<number>;
  nitroQueue: QueuedFile[];
  appFiles: Set<number>;
  appQueue: QueuedFile[];
  scanTargets: Map<NuxtProjectInfo, Set<number | undefined>>;
}

async function collect(
  session: ScanSession,
  index: GraphIndex,
): Promise<readonly AutoImportEdge[]> {
  const state: Collection = {
    session,
    index,
    edges: [],
    registries: new Map(),
    gaps: new Map(),
    factsById: new Map(session.facts.map((fact) => [fact.fileId, fact])),
    ids: new Map(),
    serverFiles: new Set(),
    nitroQueue: [],
    appFiles: new Set(),
    appQueue: [],
    scanTargets: new Map(),
  };
  seedQueues(state);
  for (const [queue, server] of [
    [state.nitroQueue, true],
    [state.appQueue, false],
  ] as const) {
    // The walk enqueues each file's dependencies, so the queue grows while it is read.
    for (const { fact, nuxt } of queue) {
      enqueueDependencies(state, fact, nuxt, server);
      await collectFile(state, fact, server, true);
    }
  }
  await collectUnqueuedFiles(state);

  if (state.gaps.size)
    session.project.evidenceGaps = [
      ...(session.project.evidenceGaps ?? []),
      ...state.gaps.values(),
    ];
  const order = new Map(session.facts.map((fact, position) => [fact.fileId, position]));
  // Every edge starts at a file of `session.facts`.
  return state.edges.sort((left, right) => order.get(left.from)! - order.get(right.from)!);
}

function projectOf(state: Collection, fact: FileFacts): NuxtProjectInfo | undefined {
  return state.session.handlesByPath.get(fact.path)?.project.nuxt;
}

function enqueue(
  state: Collection,
  file: number | undefined,
  nuxt: NuxtProjectInfo,
  server: boolean,
): void {
  const fact = file === undefined ? undefined : state.factsById.get(file);
  const visited = server ? state.serverFiles : state.appFiles;
  if (fact && !visited.has(fact.fileId) && projectOf(state, fact) === nuxt) {
    visited.add(fact.fileId);
    (server ? state.nitroQueue : state.appQueue).push({ fact, nuxt });
  }
}

/** Queues the entries of each Nuxt project: registered server and app files, and app roots. */
function seedQueues(state: Collection): void {
  for (const fact of state.session.facts) {
    const nuxt = projectOf(state, fact);
    if (!nuxt) continue;
    if (!state.ids.has(nuxt)) {
      state.ids.set(nuxt, state.ids.size);
      if (nuxt.manifest?.isCurrent) seedManifestEntries(state, nuxt, nuxt.manifest);
    }
    if (isServerFile(fact, nuxt)) enqueue(state, fact.fileId, nuxt, true);
    else if (isAppEntry(fact, nuxt)) enqueue(state, fact.fileId, nuxt, false);
  }
}

function seedManifestEntries(
  state: Collection,
  nuxt: NuxtProjectInfo,
  manifest: NonNullable<NuxtProjectInfo["manifest"]>,
): void {
  const { index } = state;
  for (const file of [
    ...(manifest.resolvedServerHandlers ?? []).map((handler) => handler.file),
    ...(nuxt.nitroAutoImports?.plugins ?? []),
    ...(nuxt.nitroAutoImports?.taskHandlers ?? []),
  ])
    enqueue(state, index.resolveFile(file), nuxt, true);
  const registrations = [
    ...(manifest.pages ?? []),
    ...(manifest.resolvedComponents ?? []),
    ...(manifest.resolvedPlugins ?? []),
    ...(manifest.resolvedMiddleware ?? []).map((file) => ({ file })),
  ];
  for (const file of manifest.pluginFiles) enqueue(state, index.resolveFile(file), nuxt, false);
  for (const { file } of registrations)
    if (file) enqueue(state, index.resolveFile(file), nuxt, false);
  state.scanTargets.set(
    nuxt,
    new Set(
      nuxt.nitroAutoImports?.entries
        ?.filter(({ from }) => isAbsolute(from))
        .map(({ from }) => index.resolveFile(from)),
    ),
  );
}

function enqueueDependencies(
  state: Collection,
  fact: FileFacts,
  nuxt: NuxtProjectInfo,
  server: boolean,
): void {
  for (const item of [...fact.imports, ...fact.reExports, ...fact.dynamicImports]) {
    if (
      item.source === null ||
      ("kind" in item && item.kind === "type") ||
      ("typeOnly" in item && item.typeOnly)
    )
      continue;
    const path = server
      ? sourcePath(item.source, Object.entries(nuxt.nitroAutoImports?.aliases ?? {}))
      : undefined;
    enqueue(
      state,
      path ? state.index.resolveFile(path) : state.index.resolveImport(fact, item.source),
      nuxt,
      server,
    );
  }
}

/** Collects app edges or possible shared uses for files neither runtime walk reached. */
async function collectUnqueuedFiles(state: Collection): Promise<void> {
  for (const fact of state.session.facts) {
    if (state.appFiles.has(fact.fileId) || state.serverFiles.has(fact.fileId)) continue;
    const nuxt = projectOf(state, fact);
    if (!nuxt) continue;
    if (isNitroScanned(fact, nuxt, state.scanTargets.get(nuxt))) {
      if (isSharedAutoImportFile(fact, nuxt)) {
        await collectFile(state, fact, true, false, true);
        await collectFile(state, fact, false, false, true);
        continue;
      }
      if (nuxt.manifest?.appScanRoots.some((dir) => fact.path.startsWith(`${dir}/`))) {
        await collectFile(state, fact, false, false);
        continue;
      }
      const key = `${state.ids.get(nuxt)}:runtime`;
      const gap = state.gaps.get(key);
      if (gap) gap.files.push(fact.relativePath);
      else
        state.gaps.set(key, {
          source: "vite-doctor/nuxt",
          message:
            "Nitro scans these files but the graph cannot establish their runtime bundle, so Doctor withheld their auto-import edges.",
          files: [fact.relativePath],
        });
      continue;
    }
    await collectFile(state, fact, false, false);
  }
}

/** One file's collection: where its edges go and which names its registry owns. */
interface FileCollection {
  fact: FileFacts;
  nuxt: NuxtProjectInfo;
  server: boolean;
  followDependencies: boolean;
  possibleRuntime: boolean;
  /** The registry key, `<project id>:nitro` or `<project id>:nuxt`. */
  key: string;
  owned: Map<string, number>;
  text: string;
  /** Edges already added, by name, and possible edges by `possible:<name>`. */
  seen: Map<string, AutoImportEdge>;
}

async function collectFile(
  state: Collection,
  fact: FileFacts,
  server: boolean,
  followDependencies: boolean,
  possibleRuntime = false,
): Promise<void> {
  const handle = state.session.handlesByPath.get(fact.path);
  const nuxt = handle?.project.nuxt;
  if (!handle || !nuxt) return;
  const written = !server && fact.imports.some((item) => item.source === "#imports");
  const registry = await fileRegistry(state, fact, handle.text, nuxt, server, written);
  if (!registry) return;
  const { key, owned } = registry;
  const text = handle.text;
  // A Unicode escape can spell a registered name without its literal text.
  if (!text.includes("\\u") && ![...owned.keys()].some((name) => text.includes(name))) return;
  const script = await scriptSource(fact, handle);
  if (!script) return;
  const eligible =
    server ||
    (nuxt.autoImportEnabled &&
      isTransformedAppScript(
        fact.path,
        script.descriptor,
        nuxt.manifest?.autoImportTransform,
        script.text,
        nuxt.manifest?.autoImportCommentsDisable,
      ));
  if (eligible === false && !written) return;
  const scope = analyzeScript(script.text, script.dialect);
  if (!scope) return;
  const file: FileCollection = {
    fact,
    nuxt,
    server,
    followDependencies,
    possibleRuntime,
    key,
    owned,
    text,
    seen: new Map(),
  };
  if (written) {
    const imports = writtenImports(scope, script.typescript, owned);
    const used = templateUsedImports(
      handle.sfc,
      imports.filter(({ elidable }) => elidable).map(({ local }) => local),
    );
    for (const { name, local, start, end, elidable } of imports)
      addEdge(state, file, name, start, end, elidable && !used.has(local));
  }
  if (eligible !== false) {
    for (const reference of runtimeReads(scope, script.setup)) {
      const [start, end] = reference.identifier.range;
      addEdge(state, file, reference.identifier.name, start, end, false, eligible === undefined);
    }
  }
}

/**
 * The registry that proves which names the file's bundle auto-imports, or undefined when the
 * bundle does not auto-import into the file or its registry is unproven, which records a gap.
 */
async function fileRegistry(
  state: Collection,
  fact: FileFacts,
  text: string,
  nuxt: NuxtProjectInfo,
  server: boolean,
  written: boolean,
): Promise<{ key: string; owned: Map<string, number> } | undefined> {
  const { session, gaps, registries } = state;
  const nitro = nuxt.nitroAutoImports;
  if (server ? nitro?.enabled === false : !nuxt.autoImportEnabled && !written) return undefined;
  const key = `${state.ids.get(nuxt)}:${server ? "nitro" : "nuxt"}`;
  if (gaps.has(key)) return undefined;
  const entries = server ? nitro?.entries : nuxt.runtimeAutoImportEntries;
  if (
    server
      ? !nitro?.authoritative || !nitro.scan || !nitro.transform || nitro.customResolver !== false
      : !nuxt.autoImportsAuthoritative || !entries
  ) {
    gaps.set(
      key,
      server ? unprovenNitroAutoImportsGap(session, nuxt) : unprovenAutoImportsGap(session, nuxt),
    );
    return undefined;
  }
  if (!entries) return undefined;
  if (server && !isTransformedNitroFile(fact.path, text, nitro?.transform)) return undefined;
  let registry = registries.get(key);
  if (!registry) {
    const scan = server ? nitro?.scan : undefined;
    if (scan) {
      const verification = await verifyNitroAutoImportScan(
        scan,
        nitro?.installedPackageJsonPath,
        session.options.hostExtensions === true,
      );
      if (verification !== "current") {
        gaps.set(key, unprovenNitroAutoImportsGap(session, nuxt, verification));
        return undefined;
      }
    }
    const aliases = server ? [] : appAliases(nuxt);
    registry = projectOwnedAutoImports(
      entries,
      aliases,
      (path) => state.index.resolveFile(path),
      state.factsById,
    );
    registries.set(key, registry);
    if (registry.stale)
      gaps.set(key, staleAutoImportsGap(session, nuxt, registry.stale, server ? "Nitro" : "Nuxt"));
  }
  if (registry.stale) return undefined;
  return { key, owned: registry.owned };
}

interface WrittenImport {
  name: string;
  local: string;
  start: number;
  end: number;
  /** Whether TypeScript elides the import, since no runtime code reads it. */
  elidable: boolean;
}

/** Value imports from `#imports` of names the registry owns. */
function writtenImports(
  scope: ScriptScope,
  typescript: boolean,
  owned: ReadonlyMap<string, number>,
): WrittenImport[] {
  const moduleScope = scope.scopeManager.scopes.find((item) => item.type === "module");
  const typeQueries = typeQueryRanges(scope);
  const imports: WrittenImport[] = [];
  for (const node of scope.ast.body) {
    if (
      node.type !== "ImportDeclaration" ||
      node.source.value !== "#imports" ||
      node.importKind === "type"
    )
      continue;
    for (const specifier of node.specifiers) {
      if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
      const imported = specifier.imported;
      const name = moduleExportName(imported);
      if (!owned.has(name)) continue;
      const local = specifier.local.name;
      const binding = moduleScope?.set.get(local);
      const elidable =
        typescript &&
        !binding?.references.some((reference) => isRuntimeRead(reference, typeQueries));
      imports.push({ name, local, start: imported.start, end: imported.end, elidable });
    }
  }
  return imports;
}

function addEdge(
  state: Collection,
  file: FileCollection,
  name: string,
  start: number,
  end: number,
  requiresVerbatimModuleSyntax = false,
  unknownTransform = false,
): void {
  const { fact, seen } = file;
  const to = file.owned.get(name);
  if (to === undefined || to === fact.fileId) return;
  const possible = file.possibleRuntime || unknownTransform;
  const previous = seen.get(name);
  if (previous && !possible) {
    if (!requiresVerbatimModuleSyntax) delete previous.requiresVerbatimModuleSyntax;
    return;
  }
  if (possible) {
    if (previous && !previous.requiresVerbatimModuleSyntax) return;
    if (unknownTransform) recordTransformGap(state, `${file.key}:transform`, fact.relativePath);
    if (seen.has(`possible:${name}`)) return;
  } else if (file.followDependencies) enqueue(state, to, file.nuxt, file.server);
  const edge: AutoImportEdge = {
    from: fact.fileId,
    to,
    autoImportBundle: file.server ? "nitro" : "nuxt",
    name,
    ...(possible && { possible: true }),
    range: state.session.helpers.rangeFromOffsets(fact.path, file.text, start, end),
    ...(requiresVerbatimModuleSyntax && { requiresVerbatimModuleSyntax }),
  };
  seen.set(possible ? `possible:${name}` : name, edge);
  state.edges.push(edge);
}

function recordTransformGap(state: Collection, key: string, file: string): void {
  const gap = state.gaps.get(key);
  if (!gap)
    state.gaps.set(key, {
      source: "vite-doctor/nuxt",
      message:
        "Doctor cannot establish Nuxt auto-import transform eligibility for these scripts. Possible uses prevent unused-code findings but are omitted from the import graph.",
      files: [file],
    });
  else if (!gap.files.includes(file)) gap.files.push(file);
}

/**
 * References Unimport would inject an import for: unresolved runtime reads in source order. Type
 * queries are erased before Nuxt's transform runs, and a write-only target is not a read. In an
 * SFC, a `<script setup>` local lives inside `setup()`, so it cannot shadow a reference in the
 * normal `<script>`; imports from either block are hoisted and still shadow.
 */
export function runtimeReads(scope: ScriptScope, setup?: [number, number]): ScopeReference[] {
  const references = unresolvedScriptReferences(scope, setup);
  const typeQueries = typeQueryRanges(scope);
  return references
    .filter((reference) => isRuntimeRead(reference, typeQueries))
    .sort((left, right) => left.identifier.range[0] - right.identifier.range[0]);
}

function typeQueryRanges(scope: ScriptScope): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  walkAstFacts(scope.ast, (node) => {
    if (node.type === "TSTypeQuery") ranges.push([node.start, node.end]);
  });
  return ranges;
}

function isRuntimeRead(reference: ScopeReference, typeQueries: Array<[number, number]>) {
  return (
    reference.isValueReference &&
    reference.isRead() &&
    !typeQueries.some((range) => within(reference.identifier.range[0], range))
  );
}

function within(offset: number, [start, end]: readonly [number, number]): boolean {
  return offset >= start && offset < end;
}

interface Registry {
  /** Auto-imported runtime names whose source is a file of the run, mapped to that file. */
  owned: Map<string, number>;
  /** A registered name its source file no longer exports, proving the registry predates edits. */
  stale?: { name: string; file: string };
}

/**
 * Mirrors Unimport's runtime import map: type entries are left out, and a later entry for a name
 * replaces an earlier one, so a class registered as both a value and a type keeps its value.
 */
function projectOwnedAutoImports(
  entries: Iterable<AutoImportEntry>,
  aliases: ReadonlyArray<[string, string | undefined]>,
  resolveFile: (absolutePath: string) => number | undefined,
  factsById: ReadonlyMap<number, FileFacts>,
): Registry {
  const runtime = new Map<string, AutoImportEntry>();
  for (const entry of entries) if (!entry.type) runtime.set(entry.as ?? entry.name, entry);
  const owned = new Map<string, number>();
  for (const [name, entry] of runtime) {
    const path = sourcePath(entry.from, aliases);
    const file = path === undefined ? undefined : resolveFile(path);
    if (file === undefined) continue;
    const fact = factsById.get(file);
    if (fact && !exportsValue(fact, entry.name))
      return { owned: new Map(), stale: { name, file: fact.relativePath } };
    owned.set(name, file);
  }
  return { owned };
}

// A star re-export can provide any name, so it cannot disprove the registry.
function exportsValue(fact: FileFacts, name: string): boolean {
  return fact.exports.some(
    (item) => item.name === "*" || (item.name === name && item.kind !== "type"),
  );
}

interface SfcBlock {
  lang?: string;
  src?: string;
  attrs?: Record<string, string | true>;
  loc?: { start?: { offset?: number }; end?: { offset?: number } };
}

interface ScriptDescriptor {
  script?: SfcBlock | null;
  scriptSetup?: SfcBlock | null;
}

async function scriptSource(
  fact: FileFacts,
  handle: SourceFileHandle,
): Promise<
  | {
      text: string;
      dialect: ScopeDialect;
      typescript: boolean;
      setup?: [number, number];
      descriptor?: ScriptDescriptor;
    }
  | undefined
> {
  if (fact.lang === "vue") {
    await loadSourceFile(handle);
    // Boundary: SfcHandle types its descriptor as unknown; @vue/compiler-sfc parsed it.
    const descriptor = handle.sfc?.descriptor as ScriptDescriptor | undefined;
    if (!descriptor?.script && !descriptor?.scriptSetup) return undefined;
    const script = createVueScriptForParsing(descriptor, handle.text);
    const setup = descriptor.scriptSetup?.loc;
    const setupStart = setup?.start?.offset;
    const setupEnd = setup?.end?.offset;
    return {
      descriptor,
      text: script.text,
      dialect: script.lang === "jsx" || script.lang === "tsx" ? "tsx" : "ts",
      typescript: script.lang === "ts" || script.lang === "tsx",
      ...(descriptor.script && setupStart !== undefined && setupEnd !== undefined
        ? { setup: [setupStart, setupEnd] }
        : {}),
    };
  }
  if (!["ts", "tsx", "js", "jsx"].includes(fact.lang)) return undefined;
  return {
    text: handle.text,
    dialect: scopeDialect(fact.path),
    typescript: fact.lang === "ts" || fact.lang === "tsx",
  };
}

function isServerFile(fact: FileFacts, nuxt: NuxtProjectInfo): boolean {
  return nuxt.layers.some((layer) =>
    fact.path.startsWith(`${resolve(layer.root, layer.serverDir ?? "server")}/`),
  );
}

function isAppEntry(fact: FileFacts, nuxt: NuxtProjectInfo): boolean {
  return [
    nuxt.appDir,
    ...nuxt.layers.flatMap((layer) => (layer.srcDir ? [layer.srcDir] : [])),
  ].some((dir) => /^(?:(?:app|error)\.vue$|layouts\/.*\.vue$)/.test(relative(dir, fact.path)));
}

function isSharedAutoImportFile(fact: FileFacts, nuxt: NuxtProjectInfo): boolean {
  return nuxt.layers.some((layer) => {
    const shared = resolve(layer.root, layer.sharedDir ?? "shared");
    return fact.path.startsWith(`${shared}/utils/`) || fact.path.startsWith(`${shared}/types/`);
  });
}

function isNitroScanned(
  fact: FileFacts,
  nuxt: NuxtProjectInfo,
  scanTargets: ReadonlySet<number | undefined> | undefined,
): boolean {
  const nitro = nuxt.nitroAutoImports;
  return Boolean(
    nitro?.enabled &&
    nuxt.manifest?.isCurrent &&
    (scanTargets?.has(fact.fileId) ||
      nitro.scanDirs?.some((dir) => fact.path.startsWith(`${dir}/`))),
  );
}

export function isTransformedNitroFile(
  file: string,
  text: string,
  transform: NonNullable<NuxtProjectInfo["nitroAutoImports"]>["transform"],
): boolean {
  if (!transform) return false;
  const matches = (pattern: (typeof transform.include)[number]) =>
    "glob" in pattern
      ? picomatch(pattern.glob, { dot: true })(file)
      : matchesPattern(file, pattern);
  return (
    !transform.exclude.some(matches) &&
    transform.include.some(matches) &&
    !hasAutoImportOptOut(text, transform.commentsDisable)
  );
}

function hasAutoImportOptOut(
  text: string,
  markers: string[] = ["@unimport-disable", "@imports-disable"],
): boolean {
  return markers.some((marker) => text.includes(marker));
}

export function isTransformedAppScript(
  file: string,
  descriptor: ScriptDescriptor | undefined,
  transform: NonNullable<NuxtProjectInfo["manifest"]>["autoImportTransform"],
  text: string,
  markers?: string[],
): boolean | undefined {
  const eligible = matchesAppScript(file, descriptor, transform);
  if (eligible === false || !hasAutoImportOptOut(text, markers)) return eligible;
  return descriptor ? undefined : false;
}

function matchesAppScript(
  file: string,
  descriptor: ScriptDescriptor | undefined,
  transform: NonNullable<NuxtProjectInfo["manifest"]>["autoImportTransform"],
): boolean | undefined {
  const block = descriptor?.scriptSetup ?? descriptor?.script;
  if (block?.src) return undefined;
  const eligible = (id: string) => matchesAppTransform(id, transform);
  const lang = descriptor?.script?.lang || descriptor?.scriptSetup?.lang;
  if (!block || !lang || lang === "js") return eligible(file);
  const attrs = Object.entries(block.attrs ?? {})
    .filter(
      ([name]) =>
        !["id", "index", "src", "type", "lang", "module", "scoped", "generic"].includes(name),
    )
    .map(
      ([name, value]) =>
        `&${encodeURIComponent(name)}${value ? `=${encodeURIComponent(value)}` : ""}`,
    )
    .join("");
  const scriptEligible = eligible(`${file}?vue&type=script${attrs}&lang.${lang}`);
  if (lang === "ts" && eligible(file) !== scriptEligible) return undefined;
  return scriptEligible;
}

export function isTransformedAppFile(file: string, nuxt: NuxtProjectInfo): boolean {
  return matchesAppTransform(file, nuxt.manifest?.autoImportTransform);
}

function matchesAppTransform(
  file: string,
  transform: NonNullable<NuxtProjectInfo["manifest"]>["autoImportTransform"],
): boolean {
  if (!transform) return true;
  if (transform.include.some((pattern) => matchesPattern(file, pattern))) return true;
  return !transform.exclude.some((pattern) => matchesPattern(file, pattern));
}

export function matchesPattern(file: string, pattern: { source: string; flags: string }): boolean {
  try {
    return new RegExp(pattern.source, pattern.flags).test(file);
  } catch {
    // A pattern this engine cannot compile matches no file.
    return false;
  }
}

const missingEdgesConsequence =
  "Cycles through composables, utils, or stores that call each other without an import go unreported, and exports used only through auto-imports can be reported unused.";

function manifestFile(session: ScanSession, nuxt: NuxtProjectInfo): string {
  return relative(
    session.root,
    nuxt.manifestPath ?? join(nuxt.layers[0]?.root ?? session.root, ".nuxt/doctor.manifest.json"),
  );
}

function unprovenAutoImportsGap(session: ScanSession, nuxt: NuxtProjectInfo): EvidenceGap {
  const manifest = manifestFile(session, nuxt);
  const reason = nuxt.autoImportsAuthoritative
    ? `${manifest} does not record Nuxt's resolved runtime auto-imports`
    : `${manifest} is ${nuxt.manifestPath ? "stale" : "missing"}`;
  return {
    source: "vite-doctor/nuxt",
    message: `${reason}, so Doctor cannot prove which names Nuxt auto-imports from project files, and the import graph has no auto-import edges. ${missingEdgesConsequence} Register vite-doctor/nuxt and run nuxt prepare, then rerun Doctor.`,
    files: [manifest],
  };
}

function unprovenNitroAutoImportsGap(
  session: ScanSession,
  nuxt: NuxtProjectInfo,
  verification?: "stale" | "requires-trust",
): EvidenceGap {
  const manifest = manifestFile(session, nuxt);
  let reason: string;
  if (verification === "requires-trust")
    reason = `Verifying ${manifest} requires the project's Nitro auto-import scanner`;
  else if (verification === "stale")
    reason = `Nitro's auto-import scan inputs changed or could not be read after ${manifest} captured them`;
  else if (nuxt.nitroAutoImports?.entries === undefined)
    reason = `${manifest} does not record Nitro's auto-imports`;
  else if (nuxt.nitroAutoImports.customResolver === true)
    reason = "Nitro's custom auto-import resolver can change the injected target per file";
  else if (nuxt.nitroAutoImports.authoritative)
    reason = `${manifest} does not record verified evidence for Nitro's auto-import scan or transform`;
  else reason = `${manifest} is stale`;
  const recovery =
    verification === "requires-trust"
      ? "Use the Nuxt Doctor command, or pass --host-extensions if you trust the project."
      : "Update vite-doctor and run nuxt prepare, then rerun Doctor.";
  return {
    source: "vite-doctor/nuxt",
    message: `${reason}, so Doctor cannot prove which names Nitro auto-imports into server files, and the import graph has no server auto-import edges. Cycles through server utils that call each other without an import go unreported. ${recovery}`,
    files: [manifest],
  };
}

function staleAutoImportsGap(
  session: ScanSession,
  nuxt: NuxtProjectInfo,
  stale: { name: string; file: string },
  registry: "Nuxt" | "Nitro",
): EvidenceGap {
  const manifest = manifestFile(session, nuxt);
  const scope = registry === "Nitro" ? "server auto-import edges" : "auto-import edges";
  return {
    source: "vite-doctor/nuxt",
    message: `${manifest} lists \`${stale.name}\` from ${stale.file}, which no longer exports it, so the ${registry} auto-import registry predates source edits and the import graph has no ${scope}. ${missingEdgesConsequence} Run nuxt prepare, then rerun Doctor.`,
    files: [manifest, stale.file],
  };
}
