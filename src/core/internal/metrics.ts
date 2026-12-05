import { relative } from "pathe";
import type {
  DoctorMetrics,
  FileMetrics,
  Metric,
  MetricCoverage,
  PackageMetrics,
} from "../primitives.js";
import { projectWorkspacePackages } from "./applicability.js";
import { loadSourceFile, sourceFacts, sourceHasParserGap } from "./facts.js";
import type { ScanSession } from "./scan-session.js";
import { owningWorkspacePackage } from "./workspace-packages.js";

const MODULE_MOCK_CALLS: ReadonlySet<string> = new Set(["vi.mock", "vitest.mock"]);

interface PackageTally {
  root: string;
  name?: string;
  files: number;
  unparsed: number;
  any: number;
  assertions: number;
  nonNull: number;
  constantCatches: number;
  cloneCopies: number;
  moduleMocks: number;
  testFiles: number;
  incompleteTests: number;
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
  const tallies = new Map<string, PackageTally>();
  const tallyOf = (path: string) => {
    const root = owningWorkspacePackage(workspacePackages, relative(session.root, path));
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
        cloneCopies: 0,
        moduleMocks: 0,
        testFiles: 0,
        incompleteTests: 0,
      };
      tallies.set(root, tally);
    }
    return tally;
  };

  const definitionsByBody = new Map<string, string[]>();
  let projectHasParserGap = false;
  const sources = await sourceFacts(session);
  for (const facts of sources) {
    const tally = tallyOf(facts.path);
    tally.files++;
    const handle = session.handlesByPath.get(facts.path);
    if (handle && sourceHasParserGap(handle)) {
      tally.unparsed++;
      projectHasParserGap = true;
    }
    const metrics = facts.metrics;
    if (!metrics) continue;
    tally.any += metrics.any ?? 0;
    tally.assertions += metrics.assertions ?? 0;
    tally.nonNull += metrics.nonNull ?? 0;
    tally.constantCatches += metrics.constantCatches ?? 0;
    const longest = metrics.longestFunction;
    if (longest && longest.lines > (tally.longest?.lines ?? 0))
      tally.longest = { ...longest, path: facts.relativePath };
    for (const hash of metrics.bodyHashes ?? []) {
      const definitions = definitionsByBody.get(hash) ?? [];
      definitions.push(facts.path);
      definitionsByBody.set(hash, definitions);
    }
  }
  for (const definitions of definitionsByBody.values()) {
    if (!definitions.some((path) => path !== definitions[0])) continue;
    definitions.sort((left, right) => left.localeCompare(right));
    for (const path of definitions.slice(1)) tallyOf(path).cloneCopies++;
  }

  for (const file of session.unselectedTestFiles) tallyOf(file.path).incompleteTests++;
  for (const handle of session.testHandles) {
    if (!handle.facts) await loadSourceFile(handle);
    const tally = tallyOf(handle.path);
    tally.testFiles++;
    if (sourceHasParserGap(handle)) tally.incompleteTests++;
    tally.moduleMocks += (handle.facts?.calls ?? []).filter((call) =>
      MODULE_MOCK_CALLS.has(call.name),
    ).length;
  }

  const packages = [...tallies.values()]
    .sort((a, b) => (a.root === "." ? -1 : b.root === "." ? 1 : a.root.localeCompare(b.root)))
    .map((tally) => packageMetrics(tally, scope, projectHasParserGap));
  return { packages };
}

function packageMetrics(
  tally: PackageTally,
  scope: Metric["scope"],
  projectHasParserGap: boolean,
): PackageMetrics {
  const coverage: MetricCoverage = tally.unparsed ? "partial" : "complete";
  const metric = (value: number, covered: MetricCoverage = coverage): Metric => ({
    value,
    scope,
    coverage: covered,
  });
  const moduleMocks: Metric = tally.testFiles
    ? metric(tally.moduleMocks, tally.incompleteTests ? "partial" : "complete")
    : { value: null, scope, coverage: "none" };
  return {
    root: tally.root,
    ...(tally.name && { name: tally.name }),
    files: tally.files,
    any: metric(tally.any),
    assertions: metric(tally.assertions),
    nonNull: metric(tally.nonNull),
    constantCatches: metric(tally.constantCatches),
    cloneCopies: metric(tally.cloneCopies, projectHasParserGap ? "partial" : "complete"),
    moduleMocks,
    longestFunction: {
      ...metric(tally.longest?.lines ?? 0),
      ...(tally.longest && {
        at: { path: tally.longest.path, line: tally.longest.line, name: tally.longest.name },
      }),
    },
  };
}
