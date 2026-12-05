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

const known = { code: "H30006", file: "a.ts", fingerprint: "known" };

test("an update that adds entries writes nothing and names the codes that grew", () => {
  const recorded = baselineFile([known]);
  const { root, path, update } = setup(recorded);
  const next = [
    finding(root, "H30006", "a.ts", "known"),
    finding(root, "H30006", "b.ts", "new-ip"),
    finding(root, "VITE0009", "c.ts", "new-env"),
  ];

  expect(() => update(next)).toThrow(
    /would add 2 entries\.\n {2}H30006: 1 new in b\.ts\n {2}VITE0009: 1 new in c\.ts\n.*--allow-raise H30006,VITE0009/,
  );
  expect(readFileSync(path, "utf8")).toBe(recorded);
});

test("--allow-raise admits only the codes it names", () => {
  const recorded = baselineFile([known]);
  const { root, path, update } = setup(recorded);
  const next = [
    finding(root, "H30006", "a.ts", "known"),
    finding(root, "H30006", "b.ts", "new-ip"),
    finding(root, "VITE0009", "c.ts", "new-env"),
  ];

  expect(() => update(next, { allowRaise: ["H30006"] })).toThrow(
    /would add 2 entries\.\n {2}H30006: 1 new in b\.ts \(allowed\)\n {2}VITE0009: 1 new in c\.ts\n.*--allow-raise H30006,VITE0009/,
  );
  expect(readFileSync(path, "utf8")).toBe(recorded);

  update(next, { allowRaise: ["H30006", "VITE0009"] });
  expect(JSON.parse(readFileSync(path, "utf8")).diagnostics).toMatchObject([
    { code: "H30006", file: "a.ts", fingerprint: "known" },
    { code: "H30006", file: "b.ts", fingerprint: "new-ip" },
    { code: "VITE0009", file: "c.ts", fingerprint: "new-env" },
  ]);
});

test("an update that keeps or removes entries needs no flag", () => {
  const { root, path, update } = setup(
    baselineFile([known, { code: "H30006", file: "b.ts", fingerprint: "resolved" }]),
  );

  update([finding(root, "H30006", "a.ts", "known")]);
  expect(JSON.parse(readFileSync(path, "utf8")).diagnostics).toMatchObject([
    { code: "H30006", fingerprint: "known" },
  ]);
});

test("a baseline file that does not exist yet is created without the flag", () => {
  const { root, path, update } = setup();

  update([finding(root, "H30006", "a.ts", "first")]);
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    version: 3,
    diagnostics: [{ code: "H30006", ruleId: "test/h30006", file: "a.ts", fingerprint: "first" }],
  });
});

test.each([1, 2])("version %i baselines require explicit, growth-checked migration", (version) => {
  const legacy = JSON.stringify({
    version,
    fingerprintScheme: version === 2 ? FINGERPRINT_SCHEME : undefined,
    diagnostics: [{ ruleId: "test/h30006", file: "a.ts", fingerprint: "known" }],
  });
  const { root, path, update } = setup(legacy);
  const next = [finding(root, "H30006", "a.ts", "known"), finding(root, "VITE0009", "b.ts", "new")];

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

  expect(() => update(next, { allowRaise: ["H30006"] })).toThrow(/--allow-raise VITE0009/);
  expect(readFileSync(path, "utf8")).toBe(legacy);

  update(next, { allowRaise: ["VITE0009"] });
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    version: 3,
    diagnostics: [
      { code: "H30006", fingerprint: "known" },
      { code: "VITE0009", fingerprint: "new" },
    ],
  });
});

test.each([
  { version: 1, diagnostics: [{ fingerprint: "" }] },
  { version: 2, diagnostics: [] },
  { version: 2, fingerprintScheme: FINGERPRINT_SCHEME, diagnostics: {} },
])("malformed legacy baseline cannot be migrated: %j", (baseline) => {
  const legacy = JSON.stringify(baseline);
  const { path, update } = setup(legacy);

  expect(() => update([])).toThrow(expect.objectContaining({ code: "DOC0025" }));
  expect(readFileSync(path, "utf8")).toBe(legacy);
});
