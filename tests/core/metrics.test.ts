import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "pathe";
import { afterEach, expect, test } from "vite-plus/test";
import { createJsonReport } from "../../src/core/index.ts";
import { runViteDoctor } from "../../src/doctor.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "doctor-metrics-"));
  roots.push(root);
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ name: "workspace", private: true }),
    "pnpm-workspace.yaml": 'packages:\n  - "packages/*"\n',
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const typed = `type Loose = any;
export const a: any = 1;
export const b = a as Loose;
export const c = <number>(a as unknown);
export const d = [1] as const;
export function read(map: Map<string, string>) {
  try {
    return map.get("x")!;
  } catch {
    return [];
  }
}
export function longest() {
  const lines = 1;
  const more = 2;
  return lines + more;
}
`;

test("the JSON report counts each package's types, casts and catches with the run's scope", async () => {
  const root = workspace({
    "packages/app/package.json": JSON.stringify({ name: "@workspace/app" }),
    "packages/app/src/typed.ts": typed,
    "packages/lib/package.json": JSON.stringify({ name: "@workspace/lib" }),
    "packages/lib/src/clean.ts": "export const ok = 1;\n",
    "packages/lib/src/typed.ts": typed,
  });
  const report = JSON.parse(createJsonReport(await runViteDoctor({ root, cache: false })));
  const app = report.metrics.packages.find(
    (item: { root: string }) => item.root === "packages/app",
  );

  expect(report.metrics.packages.map((item: { root: string }) => item.root)).toEqual([
    "packages/app",
    "packages/lib",
  ]);
  expect(app).toMatchObject({
    name: "@workspace/app",
    files: 1,
    any: { value: 2, scope: "all", coverage: "complete" },
    assertions: { value: 3 },
    nonNull: { value: 1 },
    constantCatches: { value: 1 },
    cloneCopies: { value: 0 },
    longestFunction: { value: 7, at: { path: "packages/app/src/typed.ts", line: 6, name: "read" } },
  });
  expect(app).not.toHaveProperty("anyAliasUses");
});

test("a function defined with the same body in two files counts as one clone copy", async () => {
  const body = "export function same(a: number) {\n  return a + 1;\n}\n";
  const root = workspace({
    "packages/app/package.json": JSON.stringify({ name: "@workspace/app" }),
    "packages/app/src/one.ts": body,
    "packages/app/src/two.ts": "export function renamed(a: number) { /* copy */ return a+1 }",
  });
  const report = JSON.parse(createJsonReport(await runViteDoctor({ root, cache: false })));
  const app = report.metrics.packages.find(
    (item: { root: string }) => item.root === "packages/app",
  );

  expect(app.cloneCopies.value).toBe(1);
});

test("clone groups distinguish literal contents and require matching bodies in different files", async () => {
  const root = workspace({
    "src/one.ts": `export function literal() { return "a b" }
function first() { function local() { return 1 } }
function second() { function local() { return 1 } }`,
    "src/two.ts": `export function literal() { return "a  b" }
function local() { return 2 }`,
  });
  const result = await runViteDoctor({ root, cache: false });

  expect(result.metrics?.packages[0].cloneCopies.value).toBe(0);
});

test("clone groups match JavaScript, TypeScript and Vue script bodies", async () => {
  const definition = "function read(input) { const { value } = input; return value?.trim(); }";
  const root = workspace({
    "src/one.js": definition,
    "src/two.ts": definition,
    "src/Three.vue": `<script setup>${definition}</script>`,
    "src/different.ts": definition.replace("value?.trim()", "value.trim()"),
    "src/annotated.ts": definition.replace("{ value } =", "{ value }: { value: string } ="),
  });
  const cold = await runViteDoctor({ root, cache: true });
  const warm = await runViteDoctor({ root, cache: true });

  expect(cold.metrics?.packages[0].cloneCopies).toMatchObject({ value: 2, coverage: "complete" });
  expect(warm.metrics).toEqual(cold.metrics);
});

test("clone attribution uses code-unit path order", async () => {
  const definition = "export function read() { return 1; }";
  const root = workspace({
    "packages/z/package.json": JSON.stringify({ name: "z" }),
    "packages/z/src.ts": definition,
    "packages/ä/package.json": JSON.stringify({ name: "accented" }),
    "packages/ä/src.ts": definition,
  });
  const result = await runViteDoctor({ root, cache: false });

  const packages = result.metrics?.packages;
  expect(packages?.find((item) => item.root === "packages/z")?.cloneCopies.value).toBe(0);
  expect(packages?.find((item) => item.root === "packages/ä")?.cloneCopies.value).toBe(1);
});

test("scoped metrics retain parser coverage beyond scoped Diagnostic evidence", async () => {
  const root = workspace({
    "packages/a/package.json": JSON.stringify({ name: "a" }),
    "packages/a/broken.ts": "export const broken = ;",
    "packages/b/package.json": JSON.stringify({ name: "b" }),
    "packages/b/ok.ts": "export const ok: any = 1;",
  });
  const options = { root, affectedFiles: ["packages/b/ok.ts"], cache: true };
  const cold = await runViteDoctor(options);
  const warm = await runViteDoctor(options);

  expect(cold.project.evidenceGaps ?? []).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ source: "script-parser" })]),
  );
  expect(cold.metrics?.packages).toMatchObject([
    { root: "packages/a", any: { coverage: "partial", scope: "affected" } },
    {
      root: "packages/b",
      any: { value: 1, coverage: "complete" },
      cloneCopies: { value: 0, coverage: "partial" },
    },
  ]);
  expect(warm.metrics).toEqual(cold.metrics);
});

test("module mock coverage distinguishes unselected tests, partial coverage and a measured zero", async () => {
  const root = workspace({
    "packages/a/package.json": JSON.stringify({ name: "a" }),
    "packages/a/selected.test.ts": 'vi.mock("a");',
    "packages/a/skipped.test.ts": 'vitest.mock("skipped");',
    "packages/b/package.json": JSON.stringify({ name: "b" }),
    "packages/b/src.ts": "export {};",
    "packages/b/skipped.test.ts": 'vi.mock("b");',
    "packages/c/package.json": JSON.stringify({ name: "c" }),
    "packages/c/selected.test.ts": "export {};",
    "packages/d/package.json": JSON.stringify({ name: "d" }),
    "packages/d/selected.test.ts": 'vitest.mock("d");',
    "packages/d/broken.test.ts": "export const broken = ;",
  });
  const rule = "typescript/strict/no-comments";
  const result = await runViteDoctor({
    root,
    cache: false,
    config: {
      rules: { [rule]: "warn" },
      overrides: [{ files: ["**/skipped.test.ts"], rules: { [rule]: "off" } }],
    },
  });

  expect(result.metrics?.packages).toMatchObject([
    { root: "packages/a", moduleMocks: { value: 1, coverage: "partial" } },
    { root: "packages/b", moduleMocks: { value: null, coverage: "none" } },
    { root: "packages/c", moduleMocks: { value: 0, coverage: "complete" } },
    { root: "packages/d", moduleMocks: { value: 1, coverage: "partial" } },
  ]);
});

test("Nuxt module sources keep their display path but count in their owning package", async () => {
  const root = workspace({
    "package.json": JSON.stringify({ name: "workspace", dependencies: { nuxt: "^4.1.0" } }),
    "nuxt.config.ts": "export default {};",
    "packages/a/package.json": JSON.stringify({ name: "a" }),
    "packages/a/modules/widget/index.ts": "export function widget(): any { return 1; }",
    "packages/b/package.json": JSON.stringify({ name: "b" }),
    "packages/b/src.ts": "export function copy(): any { return 1; }",
  });
  mkdirSync(join(root, ".nuxt"));
  writeFileSync(
    join(root, ".nuxt/doctor.manifest.json"),
    JSON.stringify({
      moduleSources: [{ module: "widget", root: join(root, "packages/a/modules/widget") }],
    }),
  );
  const result = await runViteDoctor({ root, cache: false });

  expect(result.metrics?.packages).toMatchObject([
    { root: ".", any: { value: 0 } },
    {
      root: "packages/a",
      any: { value: 1 },
      cloneCopies: { value: 0 },
      longestFunction: { at: { path: "widget:index.ts" } },
    },
    { root: "packages/b", any: { value: 1 }, cloneCopies: { value: 1 } },
  ]);
});

test("a warm cache reports the same counts as a cold run", async () => {
  const root = workspace({
    "packages/app/package.json": JSON.stringify({ name: "@workspace/app" }),
    "packages/app/src/typed.ts": typed,
  });
  const cold = await runViteDoctor({ root, cache: true });
  const warm = await runViteDoctor({ root, cache: true });

  expect(warm.metrics).toEqual(cold.metrics);
});
