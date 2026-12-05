import type {
  DoctorMetrics,
  FileMetrics,
  Metric,
  MetricCoverage,
  PackageMetrics,
} from "../primitives.js";
import { projectWorkspacePackages } from "./applicability.js";
import { loadSourceFile, sourceFacts } from "./facts.js";
import type { ScanSession } from "./scan-session.js";
import { owningWorkspacePackage } from "./workspace-packages.js";

const MODULE_MOCK_CALLS: ReadonlySet<string> = new Set(["vi.mock", "vitest.mock"]);
const PARSER_GAP_SOURCES: ReadonlySet<string> = new Set(["script-parser", "vue-sfc-parser"]);

interface PackageTally {
  root: string;
  name?: string;
  files: number;
  unparsed: number;
  any: number;
  assertions: number;
  nonNull: number;
  constantCatches: number;
  anyAliasUses: number;
  cloneCopies: number;
  moduleMocks: number;
  testFiles: number;
  unparsedTests: number;
  longest?: FileMetrics["longestFunction"] & { path: string };
}

/**
 * Counts every analyzed source file per workspace package. Test files add only module mocks, and
 * only when the run analyzed them, because Rules that read test files select them.
 */
export async function collectMetrics(
  session: ScanSession,
  scope: Metric["scope"],
): Promise<DoctorMetrics> {
  const workspacePackages = projectWorkspacePackages(session.project);
  const unparsedFiles = new Set(
    (session.project.evidenceGaps ?? [])
      .filter((gap) => PARSER_GAP_SOURCES.has(gap.source))
      .flatMap((gap) => gap.files),
  );
  const tallies = new Map<string, PackageTally>();
  const tallyOf = (relativePath: string) => {
    const root = owningWorkspacePackage(workspacePackages, relativePath);
    let tally = tallies.get(root);
    if (!tally) {
      tally = {
        root,
        name: workspacePackages.find((item) => item.root === root)?.name,
        files: 0,
        unparsed: 0,
        any: 0,
        assertions: 0,
        nonNull: 0,
        constantCatches: 0,
        anyAliasUses: 0,
        cloneCopies: 0,
        moduleMocks: 0,
        testFiles: 0,
        unparsedTests: 0,
      };
      tallies.set(root, tally);
    }
    return tally;
  };

  const aliasNames = new Set<string>();
  const definitionsByName = new Map<string, Array<{ hash: string; file: string }>>();
  const sources = await sourceFacts(session);
  for (const facts of sources) {
    const tally = tallyOf(facts.relativePath);
    tally.files++;
    if (unparsedFiles.has(facts.path)) tally.unparsed++;
    const metrics = facts.metrics;
    if (!metrics) continue;
    tally.any += metrics.any ?? 0;
    tally.assertions += metrics.assertions ?? 0;
    tally.nonNull += metrics.nonNull ?? 0;
    tally.constantCatches += metrics.constantCatches ?? 0;
    for (const name of metrics.anyAliases ?? []) aliasNames.add(name);
    const longest = metrics.longestFunction;
    if (longest && longest.lines > (tally.longest?.lines ?? 0))
      tally.longest = { ...longest, path: facts.relativePath };
    for (const [name, hash] of metrics.definitions ?? []) {
      const definitions = definitionsByName.get(name) ?? [];
      definitions.push({ hash, file: facts.relativePath });
      definitionsByName.set(name, definitions);
    }
  }
  if (aliasNames.size) {
    for (const facts of sources) {
      const tally = tallyOf(facts.relativePath);
      for (const [name, uses] of Object.entries(facts.metrics?.typeRefs ?? {}))
        if (aliasNames.has(name)) tally.anyAliasUses += uses;
    }
  }
  for (const definitions of definitionsByName.values()) {
    if (new Set(definitions.map((definition) => definition.file)).size < 2) continue;
    const seen = new Set<string>();
    for (const { hash, file } of definitions.sort((a, b) => a.file.localeCompare(b.file))) {
      if (seen.has(hash)) tallyOf(file).cloneCopies++;
      seen.add(hash);
    }
  }

  for (const handle of session.testHandles) {
    if (!handle.facts) await loadSourceFile(handle);
    const tally = tallyOf(handle.relativePath);
    tally.testFiles++;
    if (unparsedFiles.has(handle.path)) tally.unparsedTests++;
    tally.moduleMocks += (handle.facts?.calls ?? []).filter((call) =>
      MODULE_MOCK_CALLS.has(call.name),
    ).length;
  }

  const packages = [...tallies.values()]
    .sort((a, b) => (a.root === "." ? -1 : b.root === "." ? 1 : a.root.localeCompare(b.root)))
    .map((tally) => packageMetrics(tally, scope, session.testHandles.length > 0));
  return { packages };
}

function packageMetrics(
  tally: PackageTally,
  scope: Metric["scope"],
  analyzedTests: boolean,
): PackageMetrics {
  const coverage: MetricCoverage = tally.unparsed ? "partial" : "complete";
  const metric = (value: number, covered: MetricCoverage = coverage): Metric => ({
    value,
    scope,
    coverage: covered,
  });
  const moduleMocks: Metric = analyzedTests
    ? metric(tally.moduleMocks, tally.unparsedTests ? "partial" : "complete")
    : { value: null, scope, coverage: "none" };
  return {
    root: tally.root,
    ...(tally.name && { name: tally.name }),
    files: tally.files,
    any: metric(tally.any),
    anyAliasUses: metric(tally.anyAliasUses),
    assertions: metric(tally.assertions),
    nonNull: metric(tally.nonNull),
    constantCatches: metric(tally.constantCatches),
    cloneCopies: metric(tally.cloneCopies),
    moduleMocks,
    longestFunction: {
      ...metric(tally.longest?.lines ?? 0),
      ...(tally.longest && {
        at: { path: tally.longest.path, line: tally.longest.line, name: tally.longest.name },
      }),
    },
  };
}
