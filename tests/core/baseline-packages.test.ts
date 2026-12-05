import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "pathe";
import { afterEach, expect, test } from "vite-plus/test";
import { allDiagnostics, runDoctor } from "../../src/core/index.ts";
import type { DoctorRunOptions } from "../../src/core/config.ts";
import { runViteDoctor } from "../../src/doctor.ts";
import { createRule, defineDoctorExtension, defineRulePack } from "../../src/extension.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function markerRule(id: string, marker: string, reportScope: "file" | "project") {
  return createRule({
    meta: {
      id,
      title: id,
      category: "correctness",
      severity: "warn",
      reportScope,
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
            file: ctx.file.path,
          });
        },
      };
    },
  });
}

const fileRule = markerRule("test/pkg-file", "bad", "file");
const projectRule = markerRule("test/pkg-project", "proj", "project");
const extensions = [
  defineDoctorExtension({
    name: "test/pkg",
    rulePacks: [
      defineRulePack({
        name: "test/pkg",
        version: "0.0.0",
        rules: [fileRule, projectRule],
        presets: { recommended: [fileRule.meta.id, projectRule.meta.id] },
      }),
    ],
  }),
];

function workspace(files: string[]) {
  const root = mkdtempSync(join(tmpdir(), "doctor-baseline-packages-"));
  roots.push(root);
  const put = (name: string, text: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  };
  put("package.json", JSON.stringify({ type: "module", workspaces: ["packages/*"] }));
  for (const name of ["a", "b"])
    put(`packages/${name}/package.json`, JSON.stringify({ name, type: "module" }));
  for (const name of files) put(name, "export const value = true;\n");
  const run = (options: Partial<DoctorRunOptions> = {}) =>
    runDoctor({
      root,
      framework: "vite",
      cache: false,
      extensions,
      baseline: "baseline.json",
      ...options,
    });
  const read = (name: string) => readFileSync(join(root, name), "utf8");
  const entries = (name: string) =>
    (JSON.parse(read(name)).diagnostics as Array<{ file: string }>).map((entry) => entry.file);
  return {
    root,
    put: (name: string, text = "export const value = true;\n") => put(name, text),
    remove: (name: string) => rmSync(join(root, name)),
    run,
    read,
    entries,
  };
}

test("findings in two packages change two files, one beside each package", async () => {
  const { root, run, entries } = workspace([
    "packages/a/src/bad1.ts",
    "packages/a/src/bad2.ts",
    "packages/b/src/bad3.ts",
  ]);

  await run({ updateBaseline: true });

  expect(entries("packages/a/baseline.json")).toEqual([
    "packages/a/src/bad1.ts",
    "packages/a/src/bad2.ts",
  ]);
  expect(entries("packages/b/baseline.json")).toEqual(["packages/b/src/bad3.ts"]);
  expect(existsSync(join(root, "baseline.json"))).toBe(false);
});

test("--new-only reads every package's file", async () => {
  const { run } = workspace(["packages/a/src/bad1.ts", "packages/b/src/bad2.ts"]);
  await run({ updateBaseline: true });

  const result = await run({ newOnly: true });

  expect(result.diagnostics).toEqual([]);
  expect(result.suppressedDiagnostics).toHaveLength(2);
});

test("a project-scoped finding goes to the file of its primary file's package", async () => {
  const { run, entries } = workspace(["packages/b/src/proj.ts", "packages/a/src/bad1.ts"]);

  await run({ updateBaseline: true });

  expect(entries("packages/b/baseline.json")).toEqual(["packages/b/src/proj.ts"]);
  expect(entries("packages/a/baseline.json")).toEqual(["packages/a/src/bad1.ts"]);
});

test("a partial run leaves the files of packages it did not report alone", async () => {
  const { put, run, read, entries } = workspace([
    "packages/a/src/bad1.ts",
    "packages/b/src/bad2.ts",
  ]);
  await run({ updateBaseline: true });
  const untouched = read("packages/b/baseline.json");
  put("packages/a/src/bad3.ts");

  await run({
    updateBaseline: true,
    allowRaise: ["DOC9999"],
    affectedFiles: ["packages/a/src/bad3.ts"],
  });

  expect(entries("packages/a/baseline.json")).toContain("packages/a/src/bad3.ts");
  expect(read("packages/b/baseline.json")).toBe(untouched);
});

test("a complete run empties the file of a package whose findings are gone", async () => {
  const { remove, run, entries } = workspace(["packages/a/src/bad1.ts", "packages/b/src/bad2.ts"]);
  await run({ updateBaseline: true });
  remove("packages/b/src/bad2.ts");

  await run({ updateBaseline: true });

  expect(entries("packages/b/baseline.json")).toEqual([]);
  expect(entries("packages/a/baseline.json")).toEqual(["packages/a/src/bad1.ts"]);
});

test("a refusal in one package writes none of the files", async () => {
  const { put, remove, run, read } = workspace([
    "packages/a/src/bad1.ts",
    "packages/b/src/bad2.ts",
  ]);
  await run({ updateBaseline: true });
  const a = read("packages/a/baseline.json");
  const b = read("packages/b/baseline.json");
  remove("packages/a/src/bad1.ts");
  put("packages/b/src/bad3.ts");

  await expect(run({ updateBaseline: true })).rejects.toThrow(
    /packages\/b\/baseline\.json" was not updated/,
  );
  expect(read("packages/a/baseline.json")).toBe(a);
  expect(read("packages/b/baseline.json")).toBe(b);
});

test("--prune-baseline prunes each package's file and totals them", async () => {
  const { remove, run, entries } = workspace([
    "packages/a/src/bad1.ts",
    "packages/a/src/bad2.ts",
    "packages/b/src/bad3.ts",
  ]);
  await run({ updateBaseline: true });
  remove("packages/a/src/bad1.ts");
  remove("packages/b/src/bad3.ts");

  const result = await run({ pruneBaseline: true });

  expect(entries("packages/a/baseline.json")).toEqual(["packages/a/src/bad2.ts"]);
  expect(entries("packages/b/baseline.json")).toEqual([]);
  expect(result.summary.baseline).toEqual({ recorded: 3, resolved: 2, added: 0 });
});

test("an absolute --baseline path names one file for the whole workspace", async () => {
  const { root, run, entries } = workspace(["packages/a/src/bad1.ts", "packages/b/src/bad2.ts"]);
  const baseline = join(root, "all.json");

  await run({ updateBaseline: true, baseline });

  expect(entries("all.json")).toEqual(["packages/a/src/bad1.ts", "packages/b/src/bad2.ts"]);
  expect(existsSync(join(root, "packages/a/baseline.json"))).toBe(false);
});

test("workspace and package-local runs agree on live and resolved entries", async () => {
  const { root, run, remove, entries } = workspace([
    "packages/a/src/bad1.ts",
    "packages/a/src/bad2.ts",
    "packages/b/src/bad3.ts",
  ]);
  await run({ updateBaseline: true });
  const local = { root: join(root, "packages/a") };
  const filtered = await run({ ...local, newOnly: true });
  expect(filtered.diagnostics).toEqual([]);
  expect(filtered.suppressedDiagnostics).toHaveLength(2);
  expect(filtered.summary.baseline).toEqual({ recorded: 2, resolved: 0, added: 0 });

  remove("packages/a/src/bad1.ts");
  const pruned = await run({ ...local, pruneBaseline: true });
  expect(pruned.summary.baseline).toEqual({ recorded: 2, resolved: 1, added: 0 });
  expect(entries("packages/a/baseline.json")).toEqual(["packages/a/src/bad2.ts"]);
  expect((await run({ newOnly: true })).diagnostics).toEqual([]);
});

test("a workspace recognizes a baseline first written from a package", async () => {
  const { root, run } = workspace(["packages/a/src/bad1.ts", "packages/b/src/bad2.ts"]);
  await run({ root: join(root, "packages/a"), updateBaseline: true });

  const result = await run({ newOnly: true });
  expect(result.suppressedDiagnostics).toHaveLength(1);
  expect(result.summary.baseline).toEqual({ recorded: 1, resolved: 0, added: 1 });
});

test.each(["ordinary source", "Nuxt module source"])(
  "workspace and package-local runs agree on comment fingerprints for %s",
  async (sourceKind) => {
    const live = "packages/a/src/live.ts";
    const gone = "packages/a/src/gone.ts";
    const { root, put, remove, entries } = workspace([]);
    const baseline = "packages/a/baseline.json";
    put(live, "// same note\n// same note\nexport const a = 1;\n");
    put(gone, "// gone note\nexport const b = 1;\n");
    if (sourceKind === "Nuxt module source") {
      put("packages/b/package.json", JSON.stringify({ name: "b", dependencies: { nuxt: "^4" } }));
      put("packages/b/nuxt.config.ts", "export default {};\n");
      put(
        "packages/b/.nuxt/doctor.manifest.json",
        JSON.stringify({
          moduleSources: [{ module: "widget", root: join(root, "packages/a/src") }],
        }),
      );
    }
    const config: DoctorRunOptions["config"] = {
      extends: [],
      rules: { "typescript/strict/no-comments": "warn" },
    };
    const run = (options: DoctorRunOptions) =>
      runViteDoctor({
        root,
        cache: false,
        baseline: "baseline.json",
        config,
        ...options,
      });
    const local = { root: join(root, "packages/a") };

    await run({ updateBaseline: true });
    const filtered = await run({ ...local, newOnly: true });
    expect(filtered.summary.baseline).toEqual({ recorded: 3, resolved: 0, added: 0 });
    expect(filtered.diagnostics).toEqual([]);
    expect(filtered.suppressedDiagnostics?.map(({ code }) => code)).toEqual([
      "TS0017",
      "TS0017",
      "TS0017",
    ]);

    remove(gone);
    const pruned = await run({ ...local, pruneBaseline: true });
    expect(pruned.summary.baseline).toEqual({ recorded: 3, resolved: 1, added: 0 });
    expect(entries(baseline)).toEqual([live, live]);

    await run({ ...local, updateBaseline: true });
    expect(entries(baseline)).toEqual(["src/live.ts", "src/live.ts"]);
    const workspaceFiltered = await run({ newOnly: true });
    expect(workspaceFiltered.diagnostics).toEqual([]);
    expect(
      workspaceFiltered.suppressedDiagnostics?.filter(({ code }) => code === "TS0017"),
    ).toHaveLength(2);
    expect(workspaceFiltered.summary.baseline).toMatchObject({ resolved: 0, added: 0 });
  },
);

test("colliding relative baseline destinations are rejected before writes", async () => {
  const { root, run } = workspace(["packages/a/src/bad1.ts", "packages/b/src/bad2.ts"]);

  await expect(run({ baseline: "../shared.json", updateBaseline: true })).rejects.toThrow(
    /shared\.json.*packages\/a.*packages\/b/,
  );
  expect(existsSync(join(root, "packages/shared.json"))).toBe(false);
});

test("regeneration commands preserve an absolute baseline argument", async () => {
  const { root, run } = workspace(["packages/a/src/bad1.ts"]);
  const baseline = join(root, "absolute.json");
  writeFileSync(baseline, JSON.stringify({ version: 2, diagnostics: [] }));
  await expect(run({ baseline, newOnly: true })).rejects.toThrow(
    `--baseline ${baseline} --update-baseline`,
  );

  writeFileSync(
    baseline,
    JSON.stringify({ version: 3, fingerprintScheme: 0, diagnostics: ["stale"] }),
  );
  const filtered = await run({ baseline, newOnly: true });
  expect(filtered.diagnostics.find(({ code }) => code === "DOC0032")?.suggestion).toContain(
    `--baseline ${baseline} --update-baseline`,
  );
  await expect(run({ baseline, pruneBaseline: true })).rejects.toThrow(
    `--baseline ${baseline} --update-baseline`,
  );
});
