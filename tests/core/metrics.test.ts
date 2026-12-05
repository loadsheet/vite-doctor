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
    anyAliasUses: { value: 1 },
    assertions: { value: 3 },
    nonNull: { value: 1 },
    constantCatches: { value: 1 },
    cloneCopies: { value: 0 },
    longestFunction: { value: 7, at: { path: "packages/app/src/typed.ts", line: 6, name: "read" } },
  });
});

test("a function defined with the same body in two files counts as one clone copy", async () => {
  const body = "export function same(a: number) {\n  return a + 1;\n}\n";
  const root = workspace({
    "packages/app/package.json": JSON.stringify({ name: "@workspace/app" }),
    "packages/app/src/one.ts": body,
    "packages/app/src/two.ts": body,
  });
  const report = JSON.parse(createJsonReport(await runViteDoctor({ root, cache: false })));
  const app = report.metrics.packages.find(
    (item: { root: string }) => item.root === "packages/app",
  );

  expect(app.cloneCopies.value).toBe(1);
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
