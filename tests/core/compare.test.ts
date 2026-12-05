import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "pathe";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { createAgentReport, createJsonReport, createTextReport } from "../../src/core/index.ts";
import { diagnosticSelection } from "../../src/core/internal/diagnostic-selection.ts";
import { compareWithSavedReport } from "../../src/core/reports/compare.ts";
import { runViteDoctor } from "../../src/doctor.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "doctor-compare-"));
  roots.push(root);
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ name: "workspace", private: true }),
    "pnpm-workspace.yaml": 'packages:\n  - "packages/*"\n',
    "packages/app/package.json": JSON.stringify({ name: "@workspace/app" }),
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const cast = "export const a = 1 as number;\nexport const b = 2 as number;\n";

test("a comparison lists value, previous value and threshold per code and package", async () => {
  const root = workspace({ "packages/app/src/a.ts": cast });
  const saved = JSON.parse(createJsonReport(await runViteDoctor({ root, cache: false })));
  writeFileSync(join(root, "packages/app/src/a.ts"), `${cast}export const c = 3 as number;\n`);
  const result = await runViteDoctor({ root, cache: false });

  const comparison = compareWithSavedReport(result, saved, "before.json", 5);

  expect(comparison.against).toBe("before.json");
  expect(comparison.warnings).toEqual({
    value: result.summary.warn,
    previous: saved.summary.warn,
    threshold: 5,
  });
  expect(comparison.rows).toContainEqual({
    kind: "metric",
    name: "assertions",
    package: "packages/app",
    value: 3,
    previous: 2,
    threshold: null,
  });
});

test("a saved report from another preset, scope or evidence is refused with the difference named", async () => {
  const root = workspace({ "packages/app/src/a.ts": cast });
  const result = await runViteDoctor({ root, cache: false });
  const saved = JSON.parse(createJsonReport(result));

  expect(() =>
    compareWithSavedReport(result, { ...saved, extends: "strict" }, "old.json", undefined),
  ).toThrow(/preset differs \(saved report: "strict"; this run: "auto"\)/);
  expect(() =>
    compareWithSavedReport(
      result,
      { ...saved, scope: { mode: "changed", base: "main" } },
      "old.json",
      undefined,
    ),
  ).toThrow(/scope differs \(saved report: changed since main; this run: all\)/);
  expect(() =>
    compareWithSavedReport(
      result,
      { ...saved, evidenceGaps: [{ source: "nuxt-manifest", files: [], message: "missing" }] },
      "old.json",
      undefined,
    ),
  ).toThrow(/evidence differs \(saved report: missing:nuxt-manifest; this run: none\)/);
  expect(() => compareWithSavedReport(result, { nope: true }, "old.json", undefined)).toThrow(
    "old.json is not a vite-doctor JSON report",
  );
});

test("removed packages keep their saved Diagnostic ownership and metric values", async () => {
  const root = workspace({ "src/a.ts": cast, "packages/app/src/a.ts": cast });
  const options = { root, cache: false, extends: "strict" as const };
  const saved = JSON.parse(createJsonReport(await runViteDoctor(options)));
  rmSync(join(root, "packages/app"), { recursive: true });

  const result = await runViteDoctor(options);
  const { rows } = compareWithSavedReport(result, saved, "before.json", undefined);
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "code",
        name: "TS0008",
        package: ".",
        previous: 2,
        value: 2,
      }),
      expect.objectContaining({
        kind: "code",
        name: "TS0008",
        package: "packages/app",
        previous: 2,
        value: 0,
      }),
      expect.objectContaining({
        kind: "metric",
        name: "assertions",
        package: "packages/app",
        previous: 2,
        value: null,
      }),
    ]),
  );
});

test("reports without Diagnostic selection compare metrics but not Diagnostic counts", async () => {
  const root = workspace({ "src/a.ts": cast });
  const result = await runViteDoctor({ root, cache: false, extends: "strict" });
  const saved = JSON.parse(createJsonReport(result));
  delete saved.diagnosticSelection;

  const comparison = compareWithSavedReport(result, saved, "old.json", undefined);
  expect(comparison.warnings.previous).toBeNull();
  expect(comparison.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "code", name: "TS0008", previous: null, value: 2 }),
      expect.objectContaining({ kind: "metric", name: "assertions", previous: 2, value: 2 }),
    ]),
  );
});

test("Diagnostic selection omits the digest instead of coercing Rule options to JSON", () => {
  const digest = (option: unknown) =>
    diagnosticSelection(
      { options: {}, config: { rules: { "fixture/check": ["warn", option] } } },
      undefined,
    );
  expect(digest({ limit: 1 })).toEqual(expect.any(String));
  expect(digest({ limit: 1 })).not.toBe(digest({ limit: 2 }));
  expect(digest(new Map([["limit", 1]]))).toBeUndefined();
  expect(digest({ limit: undefined })).toBeUndefined();
  const toJSON = vi.fn(() => ({}));
  expect(digest({ toJSON })).toBeUndefined();
  expect(toJSON).not.toHaveBeenCalled();
});

test("comparison detail yields to Diagnostics under the Report Budget", async () => {
  const root = workspace({ "src/a.ts": cast });
  const result = await runViteDoctor({ root, cache: false, extends: "strict" });
  const comparison = compareWithSavedReport(
    result,
    JSON.parse(createJsonReport(result)),
    "before.json",
    undefined,
  );
  const row = {
    kind: "metric" as const,
    name: "assertions",
    previous: 2,
    value: 3,
    threshold: null,
  };
  comparison.rows = Array.from({ length: 250 }, (_, index) => ({
    ...row,
    package: `packages/app-${index}`,
  }));
  result.comparison = comparison;
  const context = { runOptions: { maxChars: 8000 } };
  const text = createTextReport(result, context);
  expect(text.length).toBeLessThanOrEqual(8000);
  expect(text).toContain("TS0008");
  expect(text).toContain("250 comparison rows hidden");
  const agent = createAgentReport(result, context);
  expect(agent.length).toBeLessThanOrEqual(8000);
  expect(JSON.parse(agent).groups).toContainEqual(expect.objectContaining({ code: "TS0008" }));
  expect(JSON.parse(agent).comparison).toMatchObject({
    rowsHidden: 250,
    warnings: comparison.warnings,
  });
  const full = { runOptions: { maxChars: Infinity } };
  expect(createTextReport(result, full)).toContain("assertions in packages/app-249");
  expect(JSON.parse(createAgentReport(result, full)).comparison.rows).toEqual(comparison.rows);
  expect(JSON.parse(createJsonReport(result)).comparison.rows).toEqual(comparison.rows);
});
