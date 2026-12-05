import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterEach, expect, test } from "vite-plus/test";
import { FINGERPRINT_SCHEME } from "../../src/core/diagnostic-constants.ts";
import { applyDiagnosticPolicy } from "../../src/core/internal/diagnostic-policy.ts";
import { normalizeDiagnosticFromRuleCode } from "../../src/core/internal/diagnostics.ts";
import type { DoctorRunOptions } from "../../src/core/config.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function finding(root: string, code: string, file: string, fingerprint: string) {
  const diagnostic = normalizeDiagnosticFromRuleCode({
    code,
    ruleId: `test/${code.toLowerCase()}`,
    severity: "warn",
    category: "correctness",
    why: "A fixture finding.",
    suggestion: "Correct the fixture.",
    file: join(root, file),
  });
  diagnostic.fingerprint = fingerprint;
  return diagnostic;
}

function baselineFile(entries: Array<{ code: string; file: string; fingerprint: string }>) {
  return JSON.stringify(
    { version: 3, fingerprintScheme: FINGERPRINT_SCHEME, diagnostics: entries },
    null,
    2,
  );
}

function setup(recorded?: string) {
  const root = mkdtempSync(join(tmpdir(), "doctor-baseline-growth-"));
  roots.push(root);
  const path = join(root, "baseline.json");
  if (recorded !== undefined) writeFileSync(path, recorded);
  const update = (diagnostics: ReturnType<typeof finding>[], options: DoctorRunOptions = {}) =>
    applyDiagnosticPolicy({
      root,
      config: {},
      options: { baseline: "baseline.json", updateBaseline: true, ...options },
      diagnostics,
    });
  return { root, path, update };
}

const known = { code: "TS0023", file: "a.ts", fingerprint: "known" };

test("an update that adds entries writes nothing and names the codes that grew", () => {
  const recorded = baselineFile([known]);
  const { root, path, update } = setup(recorded);
  const next = [
    finding(root, "TS0023", "a.ts", "known"),
    finding(root, "TS0023", "b.ts", "new-clone"),
    finding(root, "VITE0009", "c.ts", "new-env"),
  ];

  expect(() => update(next)).toThrow(
    /would add 2 entries\.\n {2}TS0023: 1 new in b\.ts\n {2}VITE0009: 1 new in c\.ts\n.*--allow-raise TS0023,VITE0009/,
  );
  expect(readFileSync(path, "utf8")).toBe(recorded);
});

test("--allow-raise admits only the codes it names", () => {
  const recorded = baselineFile([known]);
  const { root, path, update } = setup(recorded);
  const next = [
    finding(root, "TS0023", "a.ts", "known"),
    finding(root, "TS0023", "b.ts", "new-clone"),
    finding(root, "VITE0009", "c.ts", "new-env"),
  ];

  expect(() => update(next, { allowRaise: ["TS0023"] })).toThrow(/--allow-raise VITE0009/);
  expect(readFileSync(path, "utf8")).toBe(recorded);

  update(next, { allowRaise: ["TS0023", "VITE0009"] });
  expect(JSON.parse(readFileSync(path, "utf8")).diagnostics).toMatchObject([
    { code: "TS0023", file: "a.ts", fingerprint: "known" },
    { code: "TS0023", file: "b.ts", fingerprint: "new-clone" },
    { code: "VITE0009", file: "c.ts", fingerprint: "new-env" },
  ]);
});

test("an update that keeps or removes entries needs no flag", () => {
  const { root, path, update } = setup(
    baselineFile([known, { code: "TS0023", file: "b.ts", fingerprint: "resolved" }]),
  );

  update([finding(root, "TS0023", "a.ts", "known")]);
  expect(JSON.parse(readFileSync(path, "utf8")).diagnostics).toMatchObject([
    { code: "TS0023", fingerprint: "known" },
  ]);
});

test("a baseline file that does not exist yet is created without the flag", () => {
  const { root, path, update } = setup();

  update([finding(root, "TS0023", "a.ts", "first")]);
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    version: 3,
    diagnostics: [{ code: "TS0023", ruleId: "test/ts0023", file: "a.ts", fingerprint: "first" }],
  });
});

test("a version 2 baseline is an error that names the command to rewrite it", () => {
  const legacy = JSON.stringify({
    version: 2,
    fingerprintScheme: FINGERPRINT_SCHEME,
    diagnostics: [{ ruleId: "test/ts0023", file: "a.ts", fingerprint: "known" }],
  });
  const { root, path, update } = setup(legacy);
  const next = [finding(root, "TS0023", "a.ts", "known")];

  expect(() =>
    applyDiagnosticPolicy({
      root,
      config: {},
      options: { baseline: "baseline.json", newOnly: true },
      diagnostics: next,
    }),
  ).toThrow(
    expect.objectContaining({
      code: "DOC0025",
      message: expect.stringContaining("vite-doctor . --baseline baseline.json --update-baseline"),
    }),
  );
  expect(readFileSync(path, "utf8")).toBe(legacy);

  update(next);
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    version: 3,
    diagnostics: [{ code: "TS0023", fingerprint: "known" }],
  });
});
