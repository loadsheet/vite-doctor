import { describe, expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.js";
import { noClonedFunctions, typescriptRulePack } from "../../../src/rule-packs/typescript/index.js";

const ruleId = "typescript/strict/no-cloned-functions";

async function run(files: Record<string, string>, options?: unknown) {
  const result = await runProjectFixture({
    framework: "vite",
    rules: [noClonedFunctions],
    files,
    config: { extends: [], rules: { [ruleId]: options ? ["warn", options] : "warn" } },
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

  test("keeps the helper a project names canonical, whatever its path order", async () => {
    const found = await run(
      {
        "src/a-copy.ts": isRecord.replace("isRecord", "isGitRecord"),
        "src/shared/object.ts": isRecord,
      },
      { canonical: [{ name: "isRecord", file: "src/shared/object.ts", import: "#shared/object" }] },
    );
    expect(found).toHaveLength(1);
    expect(found[0].file).toContain("src/a-copy.ts");
    expect(found[0].data).toMatchObject({
      keep: { file: "src/shared/object.ts", name: "isRecord" },
    });
    expect(found[0].suggestion).toContain('`isRecord` from "#shared/object"');
  });

  test("names the configured import for a package that can depend on the owner", async () => {
    const found = await run(
      {
        ...monorepo,
        "packages/agent/src/git.ts": isRecord.replace("isRecord", "isGitRecord"),
      },
      {
        canonical: [
          {
            name: "isRecord",
            file: "packages/internal/src/object.ts",
            import: "@acme/internal/object",
          },
        ],
      },
    );
    expect(found[0].suggestion).toContain('`isRecord` from "@acme/internal/object"');
  });

  test("still tells a package without the dependency to move the function", async () => {
    const found = await run(
      {
        ...monorepo,
        "packages/agent/package.json": JSON.stringify({ name: "@acme/agent" }),
        "packages/agent/src/git.ts": isRecord.replace("isRecord", "isGitRecord"),
      },
      {
        canonical: [
          {
            name: "isRecord",
            file: "packages/internal/src/object.ts",
            import: "@acme/internal/object",
          },
        ],
      },
    );
    expect(found[0].data).toMatchObject({ action: "move" });
  });

  test.each([
    ["a string", /options must be an object/],
    [{ canonical: "isRecord" }, /`canonical` must be an array/],
    [{ canonical: [{ name: "isRecord" }] }, /`canonical\[0\].file` must be a path/],
    [{ canonical: [{ file: "src/a.ts" }] }, /`canonical\[0\].name`/],
    [{ canonical: [{ name: "a", file: "/abs.ts" }] }, /relative to the project root/],
    [{ canonical: [{ name: "a", file: "a.ts", import: 3 }] }, /module specifier/],
    [{ canonical: [{ name: "a", file: "a.ts", from: "x" }] }, /unknown option `from`/],
    [{ canon: [] }, /unknown option `canon`/],
  ])("rejects invalid options %#", (options, message) => {
    expect(() => noClonedFunctions.validateOptions?.(options)).toThrow(message);
  });

  test("is in no preset", () => {
    expect(typescriptRulePack.presets.recommended).not.toContain(ruleId);
    expect(typescriptRulePack.presets.strict).not.toContain(ruleId);
    expect(typescriptRulePack.rules.map((rule) => rule.meta.id)).toContain(ruleId);
  });
});
