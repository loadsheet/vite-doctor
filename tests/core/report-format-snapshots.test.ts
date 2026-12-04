import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "pathe";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import {
  createReport,
  createRulesReport,
  explainRule,
  type Diagnostic,
  type DoctorReportContext,
  type DoctorRunOptions,
  type DoctorRunResult,
} from "../../src/core/index.ts";
import { runViteDoctor } from "../../src/doctor.ts";
import { mcpRulePack } from "../../src/rule-packs/mcp/index.ts";
import { writeMcpToolProject } from "../report-reader-env.ts";

// Pins every report format byte for byte, so a refactor of the report code cannot change output.
let root: string;
let options: DoctorRunOptions;
let result: DoctorRunResult;
const reportRoot = "/tmp/doctor-report-snapshots-sample";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "doctor-report-snapshots-"));
  writeMcpToolProject(root);
  const h3 = join(root, "node_modules/h3");
  mkdirSync(join(h3, "dist"), { recursive: true });
  writeFileSync(
    join(h3, "package.json"),
    JSON.stringify({ name: "h3", version: "1.15.11", main: "dist/index.cjs" }),
  );
  writeFileSync(join(h3, "dist/index.cjs"), "");
  options = { root, cache: false, extends: ["auto", "mcp/strict"] };
  const run = await runViteDoctor(options);
  const reportPath = (file: string) => join(reportRoot, relative(run.root, file));
  result = {
    ...run,
    root: reportRoot,
    diagnostics: run.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      file: reportPath(diagnostic.file),
      evidence: diagnostic.evidence?.map((item) => ({
        ...item,
        file: item.file ? reportPath(item.file) : undefined,
      })),
    })),
    version: "0.0.0-test",
    timings: { parse: 1, rules: 2 },
    phases: undefined,
  };
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const stable = (output: string) =>
  output
    .replaceAll(root, "<root>")
    .replaceAll(reportRoot, "<root>")
    .replaceAll(basename(reportRoot), "<project>");

function report(
  run: DoctorRunResult,
  format: "text" | "agent" | "json" | "sarif",
  maxChars: number | undefined,
  context: DoctorReportContext = {},
) {
  vi.stubEnv("NO_COLOR", "1");
  vi.stubEnv("FORCE_COLOR", undefined);
  return stable(createReport(run, format, { ...context, runOptions: { ...options, maxChars } }));
}

/** Some Diagnostics moved to a design-system Rule, seen live, with fixes, evidence and gaps. */
function variant(): DoctorRunResult {
  const diagnostics = result.diagnostics.map((diagnostic, index): Diagnostic => {
    if (index % 4 === 0)
      return { ...diagnostic, ruleId: "design-system/prefer-token", code: "DOC9999" };
    if (index % 5 === 1)
      return {
        ...diagnostic,
        origin: { code: "passes", live: [{ source: "mcp", target: "https://example.test" }] },
        subject: "tool:search",
        brief: "Live tool\nreturns raw HTML",
      };
    if (index % 7 === 2)
      return {
        ...diagnostic,
        origin: { code: "found", live: [{ source: "mcp", target: "https://example.test" }] },
        fix: { kind: "safe", edits: [] },
        related: [{ file: diagnostic.file, message: "Related site", range: diagnostic.range }],
      };
    return diagnostic;
  });
  return {
    ...result,
    diagnostics,
    workspacePackages: undefined,
    fixes: { edits: 3, files: 2, skipped: 1 },
    graph: { files: 4, importEdges: 5, exportEdges: 6, virtualRoots: 1, cycles: 0 },
    ruleTimings: [{ rule: "mcp/example", ms: 4, files: 2 }],
    project: {
      ...result.project,
      evidenceGaps: [{ source: "test", message: "Lockfile missing.", files: ["pnpm-lock.yaml"] }],
      evidenceUsed: [{ source: "test", message: "manifest read" }],
    },
  };
}

test("text reports keep their exact output", () => {
  const cli = { cwd: join(reportRoot, ".."), formatFlag: "text" as const };
  expect(report(result, "text", 30_000)).toMatchSnapshot();
  expect(report(result, "text", 2500, cli)).toMatchSnapshot();
  expect(report(result, "text", 6000, cli)).toMatchSnapshot();
  expect(report(result, "text", 2500, { surface: "plugin" })).toMatchSnapshot();
  expect(report(variant(), "text", 30_000)).toMatchSnapshot();
  expect(report(variant(), "text", 3000, cli)).toMatchSnapshot();
});

test("agent reports keep their exact output", () => {
  expect(report(result, "agent", Infinity)).toMatchSnapshot();
  expect(report(result, "agent", 4000, { configFile: "doctor.config.ts" })).toMatchSnapshot();
  expect(report(result, "agent", 4000, { surface: "plugin" })).toMatchSnapshot();
  expect(report(variant(), "agent", Infinity)).toMatchSnapshot();
  expect(report(variant(), "agent", 5000)).toMatchSnapshot();
  expect(report({ ...result, diagnostics: [] }, "agent", undefined)).toMatchSnapshot();
});

test("json and sarif reports keep their exact output", () => {
  // A few Diagnostics of each shape keep these snapshots short.
  const few = (run: DoctorRunResult) => ({ ...run, diagnostics: run.diagnostics.slice(0, 8) });
  for (const format of ["json", "sarif"] as const) {
    expect(report(few(result), format, undefined)).toMatchSnapshot();
    expect(report(few(variant()), format, undefined)).toMatchSnapshot();
  }
});

test("rule listings and explanations keep their exact output", () => {
  const rule = mcpRulePack.rules[0]!.meta.id;
  for (const format of ["text", "json", "agent"] as const) {
    expect(createRulesReport([mcpRulePack], format)).toMatchSnapshot();
    expect(explainRule([mcpRulePack], rule, format)).toMatchSnapshot();
    expect(explainRule([mcpRulePack], "DOC0038", format)).toMatchSnapshot();
    expect(
      explainRule([mcpRulePack], "workspace/dead-code/circular-dependency", format),
    ).toMatchSnapshot();
  }
});
