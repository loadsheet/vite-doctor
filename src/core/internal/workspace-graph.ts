import { relative, resolve } from "pathe";
import type {
  Diagnostic,
  ExportFact,
  GraphEdge,
  ImportCycle,
  ImportGraph,
  RuleFileSystem,
  ScriptProgram,
  WorkspaceGraph,
} from "../primitives.js";
import type { ScanSession } from "./scan-session.js";
import { isNode } from "../ast.js";
import { nativeMatch, sha256 } from "./utils.js";
import { pushDiagnostic, scopedReportLocations } from "./diagnostics.js";
import { sourceFacts, walkAstFacts } from "./facts.js";
import {
  buildImportGraph,
  computeSccs,
  importBundleViews,
  isRuntimeImportEdge,
} from "./import-graph.js";
import {
  type AutoImportEdge,
  collectAutoImportEdges,
  sessionAutoImportEdges,
} from "./auto-import-edges.js";
import {
  isGeneratedOrAssetImport,
  isIgnoredDependencyForUnusedReport,
  isLikelyForeignFrameworkFile,
  isLikelyTestOrConfig,
  isLocalSpecifier,
  isNodeBuiltin,
  isTypeSurfaceFile,
  packageNameFromSpecifier,
} from "./workspace-dependencies.js";
import { createGraphIndex, createVirtualRoots, type GraphIndex } from "./workspace-graph-index.js";

const graphIndexes = new WeakMap<WorkspaceGraph, GraphIndex>();

const possibleAutoImportTargets = new WeakMap<WorkspaceGraph, number[]>();

/**
 * Reads package manifests and entry files through `fs`, so the graph's inputs are tracked. Only
 * the `autoImports` passed in become edges, so the graph does not depend on what else collected.
 */
export function buildWorkspaceGraph(
  session: ScanSession,
  fs: RuleFileSystem,
  index: GraphIndex = createGraphIndex(session, fs),
  autoImports: readonly AutoImportEdge[] = [],
): WorkspaceGraph {
  const files = new Map(session.facts.map((fact) => [fact.fileId, fact]));
  const fileIdsByPath = new Map(session.facts.map((fact) => [fact.path, fact.fileId]));
  const importEdges: GraphEdge[] = [];
  const exportEdges: GraphEdge[] = [];
  const importersByFile = new Map<number, number[]>();
  const exportsByName = new Map<string, ExportFact[]>();
  const refsByExport = new Map<string, Array<{ fileId: number; range?: Diagnostic["range"] }>>();

  for (const fact of session.facts) {
    for (const item of fact.exports) {
      if (item.source === undefined) exportEdges.push({ from: fact.fileId, kind: "export" });
      const exports = exportsByName.get(item.name) ?? [];
      exports.push(item);
      exportsByName.set(item.name, exports);
    }
    for (const item of fact.reExports) {
      exportEdges.push({
        from: fact.fileId,
        to: index.resolveImport(fact, item.source),
        specifier: item.source,
        kind: item.typeOnly ? "type-re-export" : "re-export",
      });
    }
    for (const item of fact.imports) {
      const target = index.resolveImport(fact, item.source);
      importEdges.push({
        from: fact.fileId,
        to: target,
        specifier: item.source,
        kind: item.kind === "type" ? "type-import" : "import",
      });
      for (const specifier of item.specifiers) {
        const refs = refsByExport.get(specifier) ?? [];
        refs.push({ fileId: fact.fileId, range: item.range });
        refsByExport.set(specifier, refs);
      }
    }
    for (const item of fact.dynamicImports) {
      if (item.source === null) continue;
      importEdges.push({
        from: fact.fileId,
        to: index.resolveImport(fact, item.source),
        specifier: item.source,
        kind: "dynamic-import",
      });
    }
    for (const item of fact.calls) {
      const refs = refsByExport.get(item.name) ?? [];
      refs.push({ fileId: fact.fileId, range: item.range });
      refsByExport.set(item.name, refs);
    }
  }
  // An auto-import resolves to one file, so it is not a name reference to every export of it.
  for (const edge of autoImports) {
    if (edge.possible) continue;
    importEdges.push({
      from: edge.from,
      to: edge.to,
      specifier: edge.name,
      kind: "auto-import",
      autoImportBundle: edge.autoImportBundle,
    });
  }

  for (const edge of [...importEdges, ...exportEdges]) {
    if (edge.to === undefined) continue;
    const importers = importersByFile.get(edge.to) ?? [];
    importers.push(edge.from);
    importersByFile.set(edge.to, importers);
  }

  const virtualRoots = createVirtualRoots(session, index, fileIdsByPath);
  for (const root of virtualRoots) {
    if (root.fileId === undefined) continue;
    importEdges.push({
      from: root.fileId,
      to: root.fileId,
      kind: "virtual-root",
      specifier: root.id,
    });
  }

  const graph: WorkspaceGraph = {
    files,
    fileIdsByPath,
    importEdges,
    exportEdges,
    virtualRoots,
    reverseIndex: { importersByFile, refsByExport, exportsByName },
    sccs: runtimeSccs(
      session.facts.map((fact) => fact.fileId),
      [
        ...importEdges.filter((edge) => edge.kind === "import" || edge.kind === "auto-import"),
        ...exportEdges.filter((edge) => edge.kind === "re-export"),
      ],
    ),
  };
  graphIndexes.set(graph, index);
  possibleAutoImportTargets.set(
    graph,
    autoImports.filter((edge) => edge.possible).map((edge) => edge.to),
  );
  return graph;
}

export function runStructuralGraphRules(session: ScanSession, graph: WorkspaceGraph) {
  const analyses = selectedAnalyses(session);
  if (analyses.has("dead-code"))
    runDeadCodeRules(
      session,
      graph,
      graphIndexes.get(graph) ?? createGraphIndex(session, session.ruleInputs.frame().fs),
    );
  if (analyses.has("graph"))
    runCycleAndDuplicateExportRules(session, graph, graphIndexes.get(graph));
}

function runDeadCodeRules(session: ScanSession, graph: WorkspaceGraph, index: GraphIndex) {
  const live = reachableFiles(graph);
  const packageDeps = index.packageDeps();
  const importedPackages = new Set<string>();

  for (const fact of session.facts) {
    for (const item of [...fact.imports, ...fact.exports, ...fact.dynamicImports]) {
      if (!item.source) continue;
      if (
        !item.source.startsWith(".") &&
        !item.source.startsWith("~/") &&
        !item.source.startsWith("@/") &&
        !item.source.startsWith("~~/") &&
        !isNodeBuiltin(item.source)
      )
        importedPackages.add(packageNameFromSpecifier(item.source));
      if (
        isLocalSpecifier(item.source) &&
        !isGeneratedOrAssetImport(item.source) &&
        !isLikelyForeignFrameworkFile(session, fact.relativePath, packageDeps) &&
        index.resolveImport(fact, item.source) === undefined
      ) {
        reportWorkspaceDiagnostic(session, {
          ruleId: "workspace/dead-code/unresolved-import",
          severity: "error",
          category: "dead-code",
          message: `Import "${item.source}" could not be resolved.`,
          suggestion: "Fix the import specifier or add the missing source file.",
          file: fact.path,
          range: item.range,
          confidence: "proven",
          evidence: [{ kind: "graph", summary: "No matching file node exists for this import." }],
          analysisPhase: "graph",
        });
      }
    }
  }

  for (const fact of session.facts) {
    if (
      !live.has(fact.fileId) &&
      !isLikelyTestOrConfig(fact.relativePath) &&
      !isLikelyForeignFrameworkFile(session, fact.relativePath, packageDeps) &&
      !isTypeSurfaceFile(fact.relativePath)
    ) {
      reportWorkspaceDiagnostic(session, {
        ruleId: "workspace/dead-code/unused-file",
        severity: "info",
        category: "dead-code",
        message: "File is not reachable from known package, framework, or manifest roots.",
        suggestion: "Remove the file or import it from a package, framework, or manifest root.",
        file: fact.path,
        confidence: "manifest-backed",
        evidence: [{ kind: "graph", summary: "No reachability path from virtual roots." }],
        analysisPhase: "graph",
      });
    }
    for (const exp of fact.exports) {
      if (exp.name === "default" || exp.name === "*") continue;
      if (
        !graph.reverseIndex.refsByExport.has(exp.name) &&
        !live.has(fact.fileId) &&
        !isLikelyForeignFrameworkFile(session, fact.relativePath, packageDeps) &&
        !isTypeSurfaceFile(fact.relativePath)
      ) {
        reportWorkspaceDiagnostic(session, {
          ruleId:
            exp.kind === "type"
              ? "workspace/dead-code/unused-type-export"
              : "workspace/dead-code/unused-export",
          severity: "info",
          category: "dead-code",
          message: `Export "${exp.name}" is not referenced by known imports or framework roots.`,
          suggestion: `Remove export "${exp.name}" or import it from reachable code.`,
          file: fact.path,
          range: exp.range,
          confidence: exp.kind === "type" ? "type-backed" : "proven",
          evidence: [{ kind: "graph", summary: "Export name has no reverse references." }],
          analysisPhase: "graph",
        });
      }
    }
  }

  for (const dep of packageDeps.runtime) {
    if (!importedPackages.has(dep) && !isIgnoredDependencyForUnusedReport(dep)) {
      reportWorkspaceDiagnostic(session, {
        ruleId: "workspace/dead-code/unused-dependency",
        severity: "info",
        category: "dead-code",
        message: `Dependency "${dep}" is declared but was not imported by scanned source files.`,
        suggestion: `Remove "${dep}" from package.json or import it from scanned source code.`,
        file: resolve(session.root, "package.json"),
        confidence: "heuristic-medium",
        evidence: [{ kind: "graph", summary: "No import specifier matched this package." }],
        analysisPhase: "graph",
      });
    }
  }

  for (const dep of importedPackages) {
    if (
      !packageDeps.all.has(dep) &&
      !dep.startsWith("#") &&
      !isIgnoredDependencyForUnusedReport(dep)
    ) {
      reportWorkspaceDiagnostic(session, {
        ruleId: "workspace/dead-code/unlisted-dependency",
        severity: "warn",
        category: "dead-code",
        message: `Package "${dep}" is imported but is not listed in package.json dependencies.`,
        suggestion: `Add "${dep}" to package.json dependencies or remove the import.`,
        file: resolve(session.root, "package.json"),
        confidence: "proven",
        evidence: [{ kind: "graph", summary: "Import graph references an undeclared package." }],
        analysisPhase: "graph",
      });
    }
  }
}

function runtimeSccs(nodes: number[], edges: GraphEdge[]): number[][] {
  const views = importBundleViews(edges);
  if (views.length === 1) return computeRuntimeSccs(nodes, edges);
  const seen = new Map<string, number[]>();
  for (const { edges: view } of views) {
    for (const group of computeRuntimeSccs(nodes, view)) {
      const key = group.toSorted((left, right) => left - right).join(",");
      seen.set(key, group);
    }
  }
  return [...seen.values()];
}

function computeRuntimeSccs(nodes: number[], edges: readonly GraphEdge[]): number[][] {
  const successors = new Map<number, number[]>();
  for (const edge of edges) {
    if (edge.to === undefined || edge.from === edge.to) continue;
    const targets = successors.get(edge.from) ?? [];
    targets.push(edge.to);
    successors.set(edge.from, targets);
  }
  return computeSccs(nodes, (node) => successors.get(node) ?? []);
}

const importGraphs = new WeakMap<ScanSession, ImportGraph>();

/** The run's import graph, built once from File Facts and Nuxt auto-imports. */
export async function importGraphInventory(session: ScanSession): Promise<ImportGraph> {
  const cached = importGraphs.get(session);
  if (cached) return cached;
  session.facts = await sourceFacts(session);
  const index = createGraphIndex(session, session.ruleInputs.frame().fs);
  await collectAutoImportEdges(session, index);
  return sessionImportGraph(session, index);
}

function sessionImportGraph(session: ScanSession, index?: GraphIndex): ImportGraph {
  let graph = importGraphs.get(session);
  if (!graph) {
    const resolver = index ?? createGraphIndex(session, session.ruleInputs.frame().fs);
    const paths = new Map(session.facts.map((fact) => [fact.fileId, fact.path]));
    graph = buildImportGraph(
      session.root,
      session.facts,
      (from, specifier) => resolver.resolveImport(from, specifier),
      sessionAutoImportEdges(session)
        .filter((edge) => !edge.possible)
        .map((edge) => ({
          // Auto-import edges join files of session.facts, so both ids have a path.
          from: paths.get(edge.from)!,
          to: paths.get(edge.to)!,
          specifier: edge.name,
          kind: "auto-import" as const,
          autoImportBundle: edge.autoImportBundle,
          ...(edge.requiresVerbatimModuleSyntax && { requiresVerbatimModuleSyntax: true }),
          ...(edge.autoImportBundle === "nitro" && { clientReachable: false }),
          typeOnly: false,
          range: edge.range,
        })),
    );
    importGraphs.set(session, graph);
  }
  return graph;
}

function reportImportCycle(session: ScanSession, cycle: ImportCycle, graph: ImportGraph): void {
  const path = (file: string) => relative(session.root, file);
  const first = cycle.path.at(0);
  if (!first) return;
  const loop = [...cycle.path.map((edge) => path(edge.from)), path(first.from)].join(" → ");
  const onLoop = new Set(cycle.path.map((edge) => edge.from));
  const others = cycle.files.filter((file) => !onLoop.has(file));
  const group = others.length
    ? ` It is one loop in a group of ${cycle.files.length} files that import each other; ${others.length === 1 ? "the file off this loop is listed as a cycle member" : `the ${others.length} files off this loop are listed as cycle members`}.`
    : "";
  const locations = session.scopedReport ? cycleScopeLocations(cycle, graph) : undefined;
  const members = new Set(cycle.files);
  const nitro =
    cycle.autoImportBundle === "nitro" &&
    cycle.files.some((file) =>
      graph
        .importsOf(file)
        .some((edge) => edge.autoImportBundle === "nitro" && edge.to && members.has(edge.to)),
    );
  reportWorkspaceDiagnostic(session, {
    ruleId: "workspace/dead-code/circular-dependency",
    severity: "warn",
    category: "architecture",
    message: `Circular import: ${loop}.${group}`,
    suggestion:
      "Read every related import edge and cut the one that points from a lower layer to a higher one: move what it needs into a module that imports neither side. Do not hide the cycle behind a dynamic import().",
    file: first.from,
    range: first.range,
    related: [
      // Cycle edges are resolved imports, so each has a target.
      ...cycle.path.map((edge) => ({
        file: edge.from,
        ...(edge.range ? { range: edge.range } : {}),
        message:
          edge.kind === "auto-import"
            ? `uses auto-imported \`${edge.specifier}\` → ${path(edge.to!)}`
            : `${edge.kind === "re-export" ? "re-exports" : "imports"} '${edge.specifier}' → ${path(edge.to!)}`,
      })),
      ...others.map((file) => ({ file, message: "Cycle member" })),
    ],
    ...(locations?.length ? { [scopedReportLocations]: locations } : {}),
    // Keyed on the group rather than the loop, so reordering imports keeps baselined findings.
    fingerprint: sha256(
      `workspace/dead-code/circular-dependency:${cycle.files.map(path).join("\n")}${nitro ? ":nitro" : ""}`,
    ),
    confidence: "proven",
    evidence: [
      {
        kind: "graph",
        summary: `Strongly connected group of ${cycle.files.length} files joined by static runtime imports, re-exports, or Nuxt auto-imports.`,
      },
    ],
    analysisPhase: "graph",
  });
}

function cycleScopeLocations(cycle: ImportCycle, graph: ImportGraph) {
  const members = new Set(cycle.files);
  const onLoop = new Set(cycle.path);
  return cycle.files.flatMap((file) =>
    graph
      .importsOf(file)
      .flatMap((edge) =>
        edge.to &&
        edge.to !== file &&
        members.has(edge.to) &&
        edge.range &&
        isRuntimeImportEdge(edge) &&
        (!cycle.autoImportBundle ||
          !edge.autoImportBundle ||
          cycle.autoImportBundle === edge.autoImportBundle) &&
        !onLoop.has(edge)
          ? [{ file, range: edge.range }]
          : [],
      ),
  );
}

function runCycleAndDuplicateExportRules(
  session: ScanSession,
  graph: WorkspaceGraph,
  index?: GraphIndex,
) {
  const imports = sessionImportGraph(session, index);
  for (const cycle of imports.cycles) reportImportCycle(session, cycle, imports);
  const exportOwners = new Map<ExportFact, string>();
  for (const fact of graph.files.values()) {
    for (const item of fact.exports) if (!exportOwners.has(item)) exportOwners.set(item, fact.path);
  }
  for (const [name, exports] of graph.reverseIndex.exportsByName) {
    const files = [
      ...new Set(
        exports.map((item) => exportOwners.get(item)).filter((file) => file !== undefined),
      ),
    ];
    if (name === "default" || name === "*" || files.length < 2) continue;
    reportWorkspaceDiagnostic(session, {
      ruleId: "workspace/dead-code/duplicate-export",
      severity: "warn",
      category: "architecture",
      message: `Export name "${name}" appears in multiple files.`,
      suggestion: `Rename or consolidate duplicate export "${name}" so imports resolve unambiguously.`,
      file: files[0],
      related: files.slice(1).map((file) => ({ file, message: `Also exports "${name}"` })),
      confidence: "proven",
      evidence: [{ kind: "graph", summary: "Workspace export index contains multiple owners." }],
      analysisPhase: "graph",
    });
  }
}

export function runDuplicationRules(session: ScanSession) {
  if (!selectedAnalyses(session).has("dupes")) return;
  const byHash = new Map<string, string[]>();
  for (const file of session.handles) {
    if (!file.facts) continue;
    for (const hash of new Set(tokenWindowHashes(file.text))) {
      const list = byHash.get(hash) ?? [];
      list.push(file.path);
      byHash.set(hash, list);
    }
  }
  for (const [hash, paths] of byHash) {
    const files = [...new Set(paths)];
    if (files.length < 2) continue;
    reportWorkspaceDiagnostic(session, {
      ruleId: "workspace/duplication/exact-clone",
      severity: "info",
      category: "duplication",
      message: `Repeated token window detected in ${files.length} files.`,
      suggestion: "Extract the repeated code into a shared helper or keep one intentional copy.",
      file: files[0],
      related: files.slice(1).map((file) => ({ file, message: `Clone fingerprint ${hash}` })),
      confidence: "heuristic-high",
      evidence: [{ kind: "facts", summary: "Matching normalized token-window hash." }],
      analysisPhase: "duplication",
    });
  }
}

export function runHealthRules(session: ScanSession) {
  if (!selectedAnalyses(session).has("health")) return;
  for (const file of session.handles) {
    const fact = file.facts;
    if (!fact) continue;
    const cyclomatic = cyclomaticComplexity(file.scriptAst);
    if (cyclomatic >= 15) {
      reportWorkspaceDiagnostic(session, {
        ruleId: "workspace/health/high-cyclomatic-complexity",
        severity: "warn",
        category: "health",
        message: `File has cyclomatic complexity ${cyclomatic}.`,
        suggestion: "Split complex branches into smaller rules, helpers, or modules.",
        file: fact.path,
        confidence: "heuristic-high",
        evidence: [{ kind: "facts", summary: "Complexity counted from branch syntax." }],
        analysisPhase: "health",
      });
    }
    if (fact.imports.length >= 20) {
      reportWorkspaceDiagnostic(session, {
        ruleId: "workspace/health/high-fan-out",
        severity: "info",
        category: "health",
        message: `File imports ${fact.imports.length} modules.`,
        suggestion: "Reduce fan-out by moving cohesive dependencies behind smaller modules.",
        file: fact.path,
        confidence: "heuristic-high",
        evidence: [{ kind: "graph", summary: "Import fan-out from file facts." }],
        analysisPhase: "health",
      });
    }
  }
}

const BRANCH_NODE_TYPES = new Set([
  "IfStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
  "CatchClause",
  "ConditionalExpression",
  "LogicalExpression",
  "SwitchCase",
]);

function cyclomaticComplexity(ast: ScriptProgram | null | undefined): number {
  let cyclomatic = 1;
  if (ast)
    walkAstFacts(ast, (node) => {
      if (isNode(node) && BRANCH_NODE_TYPES.has(node.type)) cyclomatic++;
    });
  return cyclomatic;
}

function tokenWindowHashes(text: string): string[] {
  const tokens = (
    text.match(/[A-Za-z_$][\w$]*|\d+|=>|===|!==|==|!=|[{}()[\].,;:+\-*/%<>]/g) ?? []
  ).map((token) => (/^[A-Za-z_$]/.test(token) ? token : token.replace(/\d+/g, "0")));
  const hashes: string[] = [];
  const window = 30;
  for (let index = 0; index + window <= tokens.length; index += 10) {
    hashes.push(sha256(tokens.slice(index, index + window).join(" ")).slice(0, 16));
  }
  return hashes;
}

function selectedAnalyses(session: ScanSession): Set<string> {
  const requested = session.options.analyses
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return new Set(requested ?? []);
}

function reachableFiles(graph: WorkspaceGraph): Set<number> {
  const live = new Set<number>();
  const targetsByFile = new Map<number, number[]>();
  for (const edge of [...graph.importEdges, ...graph.exportEdges]) {
    if (edge.to === undefined) continue;
    const targets = targetsByFile.get(edge.from) ?? [];
    targets.push(edge.to);
    targetsByFile.set(edge.from, targets);
  }
  const queue = graph.virtualRoots.flatMap((root) =>
    root.fileId === undefined ? [] : [root.fileId],
  );
  for (const fact of graph.files.values()) {
    if (fact.exports.some((item) => graph.reverseIndex.refsByExport.has(item.name)))
      queue.push(fact.fileId);
  }
  // Like a named import, an auto-import keeps its source live, but only the file it resolves to.
  for (const edge of graph.importEdges)
    if (edge.kind === "auto-import" && edge.to !== undefined) queue.push(edge.to);
  queue.push(...(possibleAutoImportTargets.get(graph) ?? []));
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index];
    if (live.has(id)) continue;
    live.add(id);
    for (const target of targetsByFile.get(id) ?? []) if (!live.has(target)) queue.push(target);
  }
  return live;
}

function reportWorkspaceDiagnostic(
  session: ScanSession,
  diagnostic: Parameters<typeof pushDiagnostic>[1],
): void {
  const wanted = session.options.rules
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (wanted?.length && !wanted.some((pattern) => nativeMatch(diagnostic.ruleId, pattern))) return;
  pushDiagnostic(session, diagnostic);
}
