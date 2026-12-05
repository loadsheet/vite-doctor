import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { dirname, join } from "pathe";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { FINGERPRINT_SCHEME } from "../../src/core/diagnostic-constants.ts";
import { allDiagnostics, runDoctor } from "../../src/core/index.ts";
import type { DoctorRunOptions } from "../../src/core/config.ts";
import { createRule, defineDoctorExtension, defineRulePack } from "../../src/extension.ts";

const roots: string[] = [];

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, openSync: vi.fn(fs.openSync) };
});

afterEach(() => {
  vi.mocked(openSync).mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Reports on every file whose path contains the marker, so deleting the file resolves the finding.
function markerRule(id: string, marker: string, reportScope: "file" | "project") {
  return createRule({
    meta: {
      id,
      title: id,
      category: "correctness",
      severity: "warn",
      reportScope,
      includeTestFiles: reportScope === "project",
      requires: { script: true },
    },
    create(ctx) {
      return {
        Program() {
          if (!ctx.file.path.includes(marker)) return;
          ctx.report(allDiagnostics.DOC9999({ why: `${id} reports.`, fix: `Remove ${marker}.` }), {
            ruleId: id,
            severity: "warn",
            category: "correctness",
            file:
              reportScope === "project" ? join(ctx.project.root, "package.json") : ctx.file.path,
          });
        },
      };
    },
  });
}

const fileRule = markerRule("test/prune-file", "bad", "file");
const projectRule = markerRule("test/prune-project", "proj", "project");
const extensions = [
  defineDoctorExtension({
    name: "test/prune",
    rulePacks: [
      defineRulePack({
        name: "test/prune",
        version: "0.0.0",
        rules: [fileRule, projectRule],
        presets: { recommended: [fileRule.meta.id, projectRule.meta.id] },
      }),
    ],
  }),
];

function project(files: string[]) {
  const root = mkdtempSync(join(tmpdir(), "doctor-baseline-prune-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
  const write = (name: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), "export const value = true;\n");
  };
  for (const name of files) write(name);
  const run = (options: Partial<DoctorRunOptions> = {}) =>
    runDoctor({
      root,
      framework: "vite",
      cache: false,
      extensions,
      baseline: "baseline.json",
      ...options,
    });
  const baseline = () => readFileSync(join(root, "baseline.json"), "utf8");
  return { root, write, remove: (name: string) => rmSync(join(root, name)), run, baseline };
}

test("--prune-baseline drops resolved entries, keeps the rest, and adds nothing", async () => {
  const { write, remove, run, baseline } = project(["src/bad1.ts", "src/bad2.ts", "src/proj.ts"]);
  await run({ updateBaseline: true });
  expect(JSON.parse(baseline()).diagnostics).toHaveLength(3);
  expect(JSON.parse(baseline()).diagnostics).toContainEqual(
    expect.objectContaining({ ruleId: "test/prune-project", file: "package.json" }),
  );

  remove("src/bad1.ts");
  remove("src/proj.ts");
  write("src/bad3.ts");
  const result = await run({ pruneBaseline: true });

  expect(JSON.parse(baseline())).toMatchObject({
    version: 3,
    diagnostics: [{ code: "DOC9999", ruleId: "test/prune-file", file: "src/bad2.ts" }],
  });
  expect(JSON.parse(baseline()).diagnostics).toHaveLength(1);
  expect(result.summary.baseline).toEqual({ recorded: 3, resolved: 2, added: 1 });
});

test("a prune that resolves nothing leaves the file byte-identical", async () => {
  const { run, baseline } = project(["src/bad1.ts", "src/proj.ts"]);
  await run({ updateBaseline: true });
  const recorded = baseline();

  const result = await run({ pruneBaseline: true });

  expect(baseline()).toBe(recorded);
  expect(result.summary.baseline).toEqual({ recorded: 2, resolved: 0, added: 0 });
});

test.each([{ exclude: ["src/proj.ts"] }, { include: ["src/other.ts"] }])(
  "prune preserves a project-scoped finding when its input is skipped by %j",
  async (config) => {
    const { run, baseline } = project(["src/proj.ts", "src/other.ts"]);
    await run({ updateBaseline: true });
    const recorded = baseline();

    const result = await run({ pruneBaseline: true, config });

    expect(result.summary.baseline).toEqual({ recorded: 1, resolved: 0, added: 0 });
    expect(baseline()).toBe(recorded);
    expect((await run({ newOnly: true })).diagnostics).toHaveLength(0);
  },
);

test("prune preserves project-scoped entries when another input may have been skipped", async () => {
  const { remove, run, baseline } = project(["src/proj.ts", "src/other.ts"]);
  await run({ updateBaseline: true });
  const recorded = baseline();
  remove("src/proj.ts");

  const result = await run({ pruneBaseline: true, config: { exclude: ["src/other.ts"] } });

  expect(result.summary.baseline?.resolved).toBe(0);
  expect(baseline()).toBe(recorded);
});

test("prune preserves cross-file findings from opted-in Git-ignored test files", async () => {
  const { root, remove, run, baseline } = project(["src/proj.test.ts"]);
  await promisify(execFile)("git", ["init", "-q"], { cwd: root });
  await run({ updateBaseline: true });
  const recorded = baseline();
  expect(JSON.parse(recorded).diagnostics).toMatchObject([
    { ruleId: projectRule.meta.id, file: "package.json" },
  ]);
  writeFileSync(join(root, ".gitignore"), "src/proj.test.ts\n");

  const result = await run({ pruneBaseline: true });

  expect(result.summary.baseline?.resolved).toBe(0);
  expect(baseline()).toBe(recorded);
  remove(".gitignore");
  const unrestricted = await run({ newOnly: true });
  expect(
    unrestricted.diagnostics.some((diagnostic) => diagnostic.ruleId === projectRule.meta.id),
  ).toBe(false);
});

test.each([false, true])(
  "prune preserves project entries with an ignored input (unreadable: %s)",
  async (unreadable) => {
    const { root, remove, run, baseline } = project(["src/proj.ts", "src/other.ts"]);
    execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
    await run({ updateBaseline: true });
    const recorded = baseline();
    remove("src/proj.ts");
    writeFileSync(join(root, ".gitignore"), "src/other.ts\n");
    if (unreadable) {
      const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
      vi.mocked(openSync).mockImplementation((path, flags, mode) => {
        if (path === join(root, "src/other.ts")) {
          throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
        }
        return actualFs.openSync(path, flags, mode);
      });
      await expect(run({ baseline: undefined })).resolves.toBeDefined();
    }

    const result = await run({ pruneBaseline: true });

    expect(result.summary.baseline?.resolved).toBe(0);
    expect(baseline()).toBe(recorded);
  },
);

test.each([
  ["changed", { changed: true }, "--changed"],
  ["since", { since: "HEAD" }, "--since"],
  ["rules", { rules: "test/prune-file" }, "--rules"],
  ["analyses", { analyses: "dead-code" }, "--analyses"],
  ["a severity above info", { severity: "warn" as const }, "--severity warn"],
  ["affected files", { affectedFiles: ["src/bad1.ts"] }, "affectedFiles"],
])("--prune-baseline refuses a run scoped by %s", async (_name, scope, flag) => {
  const { remove, run, baseline } = project(["src/bad1.ts", "src/bad2.ts"]);
  await run({ updateBaseline: true });
  remove("src/bad1.ts");
  const recorded = baseline();

  await expect(run({ pruneBaseline: true, ...scope })).rejects.toThrow(
    new RegExp(`complete run.*${flag}`),
  );
  expect(baseline()).toBe(recorded);
});

test("--prune-baseline accepts a severity threshold of info", async () => {
  const { remove, run, baseline } = project(["src/bad1.ts", "src/bad2.ts"]);
  await run({ updateBaseline: true });
  remove("src/bad1.ts");

  await run({ pruneBaseline: true, severity: "info" });
  expect(JSON.parse(baseline()).diagnostics).toHaveLength(1);
});

test("--prune-baseline cannot combine with --update-baseline", async () => {
  const { run } = project(["src/bad1.ts"]);
  await expect(run({ pruneBaseline: true, updateBaseline: true })).rejects.toThrow(
    "--prune-baseline cannot be combined with --update-baseline",
  );
});

test("a scoped run reports no resolved count, because it cannot prove one", async () => {
  const { remove, run } = project(["src/bad1.ts", "src/proj.ts"]);
  await run({ updateBaseline: true });
  remove("src/proj.ts");

  const scoped = await run({ rules: "test/prune-project" });
  expect(scoped.summary.baseline).toEqual({ recorded: 2, added: 0 });
  const complete = await run();
  expect(complete.summary.baseline).toEqual({ recorded: 2, resolved: 1, added: 0 });
});

test("a baseline from another fingerprint scheme is not pruned", async () => {
  const { root, run, baseline } = project(["src/bad1.ts"]);
  const old = JSON.stringify({
    version: 3,
    fingerprintScheme: FINGERPRINT_SCHEME - 1,
    diagnostics: [
      { code: "DOC9999", ruleId: "test/prune-file", file: "src/gone.ts", fingerprint: "x" },
    ],
  });
  writeFileSync(join(root, "baseline.json"), old);

  await expect(run({ pruneBaseline: true })).rejects.toThrow(
    "vite-doctor . --baseline baseline.json --update-baseline",
  );
  expect(baseline()).toBe(old);
});

test("stale-scheme recovery explains how to approve changed fingerprints", async () => {
  const { root, run, baseline } = project(["src/bad1.ts"]);
  await run({ updateBaseline: true });
  const old = JSON.parse(baseline());
  old.fingerprintScheme = FINGERPRINT_SCHEME - 1;
  old.diagnostics[0].fingerprint = "old-fingerprint";
  writeFileSync(join(root, "baseline.json"), JSON.stringify(old));
  const recorded = baseline();

  await expect(run({ pruneBaseline: true })).rejects.toThrow(/review.*--allow-raise/i);
  const result = await run({ newOnly: true });
  expect(result.diagnostics.find(({ code }) => code === "DOC0032")?.suggestion).toMatch(
    /review.*--allow-raise/i,
  );
  expect(result.summary.baseline).toEqual({ recorded: 1, added: 1 });
  await expect(run({ updateBaseline: true })).rejects.toThrow("--allow-raise DOC9999");
  expect(baseline()).toBe(recorded);

  await run({ updateBaseline: true, allowRaise: ["DOC9999"] });

  expect(JSON.parse(baseline()).fingerprintScheme).toBe(FINGERPRINT_SCHEME);
});

test("a run without a baseline file reports no baseline totals", async () => {
  const { run } = project(["src/bad1.ts"]);
  expect((await run({ baseline: undefined })).summary.baseline).toBeUndefined();
});
