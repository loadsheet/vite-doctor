import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "pathe";
import { afterEach, expect, test } from "vite-plus/test";
import { createJsonReport } from "../../src/core/index.ts";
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
