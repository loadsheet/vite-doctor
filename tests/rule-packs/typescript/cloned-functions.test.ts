import { describe, expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.js";
import { noClonedFunctions, typescriptRulePack } from "../../../src/rule-packs/typescript/index.js";

const ruleId = "typescript/strict/no-cloned-functions";

async function run(files: Record<string, string>) {
  const result = await runProjectFixture({
    framework: "vite",
    rules: [noClonedFunctions],
    files,
    config: { extends: [], rules: { [ruleId]: "warn" } },
  });
  return result.diagnostics.filter((item) => item.ruleId === ruleId);
}

const isRecord = `export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}`;

const monorepo = {
  "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
  "packages/internal/package.json": JSON.stringify({
    name: "@acme/internal",
    exports: { ".": "./src/index.ts" },
  }),
  "packages/internal/src/index.ts": 'export { isRecord } from "./object.js";',
  "packages/internal/src/object.ts": isRecord,
  "packages/agent/package.json": JSON.stringify({
    name: "@acme/agent",
    dependencies: { "@acme/internal": "workspace:*" },
  }),
};

describe("cloned functions", () => {
  test("reports a renamed copy across packages and names the copy to keep", async () => {
    const found = await run({
      ...monorepo,
      "packages/agent/src/git.ts": `export function isGitRecord(candidate: unknown): candidate is Record<string, unknown> {
  return typeof candidate === "object" && candidate !== null && !Array.isArray(candidate);
}`,
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      code: "TS0023",
      file: expect.stringContaining("packages/agent/src/git.ts"),
      related: [
        {
          file: expect.stringContaining("packages/internal/src/object.ts"),
          message: "Keep `isRecord`",
        },
      ],
      data: { name: "isGitRecord", keep: { name: "isRecord" } },
    });
    expect(found[0].suggestion).toContain("`isRecord` from");
  });

  test("tells a copier that cannot depend on the owner to move the function", async () => {
    const found = await run({
      ...monorepo,
      "packages/agent/package.json": JSON.stringify({ name: "@acme/agent" }),
      "packages/agent/src/git.ts": isRecord.replace("isRecord", "isGitRecord"),
    });
    expect(found).toHaveLength(1);
    expect(found[0].data).toMatchObject({ action: "move" });
    expect(found[0].suggestion).toContain("Move `isRecord`");
  });

  test("tells a copy in the same package to import the owner's file", async () => {
    const found = await run({
      "src/object.ts": isRecord,
      "src/git.ts": isRecord.replace("isRecord", "isGitRecord"),
    });
    expect(found).toHaveLength(1);
    expect(found[0].data).toMatchObject({ action: "import" });
    expect(found[0].suggestion).toContain("src/");
  });

  test("asks to export an owner that no file exports", async () => {
    const hidden = isRecord.replace("export ", "");
    const found = await run({
      "src/a.ts": hidden,
      "src/b.ts": hidden.replace("isRecord", "isGitRecord"),
    });
    expect(found).toHaveLength(1);
    expect(found[0].suggestion).toContain("Export `isRecord` from src/a.ts");
  });

  test("matches bodies that only rename locals and parameters", async () => {
    const found = await run({
      "src/a.ts": `export const pick = (items: string[], limit: number): string[] => {
  const kept: string[] = [];
  for (const item of items) if (kept.length < limit && item.length > 0) kept.push(item);
  return kept;
};`,
      "src/b.ts": `export const take = (list: string[], max: number): string[] => {
  const out: string[] = [];
  for (const entry of list) if (out.length < max && entry.length > 0) out.push(entry);
  return out;
};`,
    });
    expect(found).toHaveLength(1);
  });

  test("passes helpers that close over different registries", async () => {
    const helper = `export function report(ctx: unknown, node: unknown, why: string): void {
  const diagnostic = diagnostics.fromRule(why);
  (ctx as { report(value: unknown, node: unknown): void }).report(diagnostic, node);
}`;
    const found = await run({
      "src/nitro/diagnostics.ts": "export const diagnostics = { fromRule: (why: string) => why };",
      "src/h3/diagnostics.ts": "export const diagnostics = { fromRule: (why: string) => why };",
      "src/nitro/shared.ts": `import { diagnostics } from "./diagnostics.js";\n${helper}`,
      "src/h3/shared.ts": `import { diagnostics } from "./diagnostics.js";\n${helper}`,
    });
    expect(found).toEqual([]);
  });

  test("passes guards that accept different inputs", async () => {
    const found = await run({
      "src/a.ts": isRecord,
      "src/b.ts": `export function isLooseRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && value !== undefined;
}`,
    });
    expect(found).toEqual([]);
  });

  test("passes functions with different signatures", async () => {
    const found = await run({
      "src/a.ts": isRecord,
      "src/b.ts": isRecord
        .replace("isRecord", "isObject")
        .replace("value is Record<string, unknown>", "value is object"),
    });
    expect(found).toEqual([]);
  });

  test("passes bodies below twelve tokens", async () => {
    const found = await run({
      "src/a.ts": "export const isString = (value: unknown) => typeof value === 'string';",
      "src/b.ts": "export const isText = (value: unknown) => typeof value === 'string';",
    });
    expect(found).toEqual([]);
  });

  test("distinguishes template literals with different segment text", async () => {
    const helper =
      "export function label(value: string) { const result = value.trim(); return `left=${result}`; }";
    expect(
      await run({ "src/a.ts": helper, "src/b.ts": helper.replace("left=", "right=") }),
    ).toEqual([]);
  });

  test.each([
    "export const copy: (value: TYPE) => TYPE = (value) => { const result = value; return result ?? value; };",
    "export function copy(value: TYPE): TYPE; export function copy(value: any) { const result = value; return result ?? value; }",
  ])("skips competing signatures outside the function node", async (helper) => {
    expect(
      await run({
        "src/a.ts": helper.replaceAll("TYPE", "string"),
        "src/b.ts": helper.replaceAll("TYPE", "number"),
      }),
    ).toEqual([]);
  });

  test("compares imports by their graph targets rather than path stems", async () => {
    const helper =
      'import { suffix } from "SOURCE"; export function label(value: string) { return value.trim() + suffix.trim(); }';
    const files = {
      "src/config.ts": 'export const suffix = "file";',
      "src/config/index.ts": 'export const suffix = "index";',
      "src/a.ts": helper.replace("SOURCE", "./config.js"),
    };
    expect(
      await run({ ...files, "src/b.ts": helper.replace("SOURCE", "./config/index.js") }),
    ).toEqual([]);
    expect(
      await run({ ...files, "src/sub/b.ts": helper.replace("SOURCE", "../config.js") }),
    ).toHaveLength(1);
  });

  test("does not equate unresolved package-local imports by spelling", async () => {
    const helper =
      'import { suffix } from "#suffix"; export function label(value: string) { return value.trim() + suffix.trim(); }';
    expect(
      await run({
        ...monorepo,
        "packages/internal/src/label.ts": helper,
        "packages/agent/src/label.ts": helper,
      }),
    ).toEqual([]);
  });

  test("keeps import.meta bound to the declaring file", async () => {
    const helper =
      "export function location() { return new URL('./data.json', import.meta.url).href; }";
    expect(await run({ "src/a/a.ts": helper, "src/b/b.ts": helper })).toEqual([]);
  });

  test("uses the public subpath and aliased name of the runtime export", async () => {
    const found = await run({
      ...monorepo,
      "packages/internal/package.json": JSON.stringify({
        name: "@acme/internal",
        exports: { "./helpers": { types: "./index.d.ts", import: "./src/index.ts" } },
      }),
      "packages/internal/src/index.ts": 'export { isRecord as publicKeep } from "./object.js";',
      "packages/agent/src/git.ts": isRecord.replace("isRecord", "isGitRecord"),
    });
    expect(found).toHaveLength(1);
    expect(found[0].suggestion).toContain('import `publicKeep` from "@acme/internal/helpers"');
  });

  test.each([
    'export type { isRecord } from "./object.js";',
    'export { type isRecord } from "./object.js";',
    'export { isRecord } from "./object/index.js"; export { other } from "./object.js";',
  ])("does not recommend a barrel without the kept value", async (barrel) => {
    const found = await run({
      ...monorepo,
      "packages/internal/src/index.ts": barrel,
      "packages/internal/src/object.ts": isRecord + "\nexport const other = 1;",
      "packages/internal/src/object/index.ts": "export const isRecord = 1;",
      "packages/z-agent/package.json": monorepo["packages/agent/package.json"].replace(
        "@acme/agent",
        "@acme/z-agent",
      ),
      "packages/z-agent/src/git.ts": isRecord.replace("isRecord", "isGitRecord"),
    });
    expect(found).toHaveLength(1);
    expect(found[0].data).toMatchObject({ action: "move" });
  });

  test("recommends a default import when the kept export is default", async () => {
    const found = await run({
      "src/a.ts": isRecord.replace("export function", "export default function"),
      "src/b.ts": isRecord.replace("isRecord", "isGitRecord"),
    });
    expect(found[0].suggestion).toContain("default import from src/a.ts");
  });

  test("reuses the kept local binding without a self-import", async () => {
    const found = await run({
      "src/a.ts": `${isRecord}\n${isRecord.replace("isRecord", "isGitRecord")}`,
    });
    expect(found[0].data).toMatchObject({ action: "reuse" });
    expect(found[0].suggestion).toContain("reuse `isRecord` in this file");
  });

  test.each([
    [
      'const copy = HELPER; export const eager = copy("x"); export const keep = HELPER;',
      "consolidate",
      "Initialize `keep` where `copy` is declared",
    ],
    [
      'export const keep = HELPER; const copy = HELPER; export const eager = copy("x");',
      "reuse",
      "reuse `keep` in this file",
    ],
    [
      'export const eager = copy("x"); function copy PARAMS BODY export function keep PARAMS BODY',
      "reuse",
      "reuse `keep` in this file",
    ],
  ])("accounts for initialization order in %s", async (source, action, advice) => {
    const params = "(value: string)";
    const body = "{ const result = value.trim(); return result.toUpperCase(); }";
    const found = await run({
      "src/a.ts": source
        .replaceAll("HELPER", `${params} => ${body}`)
        .replaceAll("PARAMS", params)
        .replaceAll("BODY", body),
    });
    expect(found).toHaveLength(1);
    expect(found[0].data).toMatchObject({ name: "copy", keep: { name: "keep" }, action });
    expect(found[0].suggestion).toContain(advice);
  });

  test("is in no preset", () => {
    expect(typescriptRulePack.presets.recommended).not.toContain(ruleId);
    expect(typescriptRulePack.presets.strict).not.toContain(ruleId);
    expect(typescriptRulePack.rules.map((rule) => rule.meta.id)).toContain(ruleId);
  });
});
