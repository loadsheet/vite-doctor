import { describe, expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { noIdentityHelperAssertion } from "../../../src/rule-packs/typescript/index.ts";

const identityHelper = `/** Marks an intentional structural boundary that TypeScript cannot express. */
export function asUnknownBoundary(value: unknown): unknown {
  return value
}
`;

async function run(files: Record<string, string>) {
  const result = await runProjectFixture({
    framework: "vite",
    rules: [noIdentityHelperAssertion],
    files,
  });
  return result.diagnostics.map(({ code, file, range }) => [
    code,
    file.replace(/^.*?(?=src\/)/, ""),
    range?.line,
  ]);
}

describe("TS0021", () => {
  test("vite-hub/vitehub agent finish-delivery.ts:314 through runtime-type.ts:27", async () => {
    expect(
      await run({
        "src/internal/runtime-type.ts": identityHelper,
        "src/invocation/finish-delivery.ts": `import { asUnknownBoundary } from "../internal/runtime-type.js"
type AgentFinishExtensions = { get(): undefined }
export function finish() {
  return {
    extensions: asUnknownBoundary({ get: () => undefined }) as AgentFinishExtensions,
  }
}`,
      }),
    ).toEqual([["TS0021", "src/invocation/finish-delivery.ts", 5]]);
  });

  test("names the helper, where it lives and what it widens to", async () => {
    const result = await runProjectFixture({
      framework: "vite",
      rules: [noIdentityHelperAssertion],
      files: {
        "src/internal/runtime-type.ts": identityHelper,
        "src/use.ts": `import { asUnknownBoundary } from "./internal/runtime-type"
export const user = asUnknownBoundary(input()) as { id: string }
declare function input(): object`,
      },
    });
    expect(result.diagnostics.map(({ why }) => why)).toEqual([
      expect.stringContaining(
        "`asUnknownBoundary` (declared in src/internal/runtime-type.ts) returns its argument unchanged as `unknown`",
      ),
    ]);
  });

  test.each([
    ["a local function", `function widen(value: unknown): unknown { return value }`],
    ["a local arrow", `const widen = (value: unknown): unknown => value`],
    [
      "a local arrow with a block body",
      `const widen = (value: unknown): unknown => { return (value) }`,
    ],
    ["a function expression", `const widen = function (value: any): any { return value }`],
    ["a parameter typed unknown with no return type", `const widen = (value: unknown) => value`],
  ])("reports %s", async (_, helper) => {
    expect(
      await run({
        "src/use.ts": `${helper}
type User = { id: string }
export const user = widen({ id: 1 }) as User
export const alsoUser = <User>widen({ id: 1 })`,
      }),
    ).toEqual([
      ["TS0021", "src/use.ts", 3],
      ["TS0021", "src/use.ts", 4],
    ]);
  });

  test.each([
    ["a named re-export", `export { asUnknownBoundary } from "./runtime-type.js"`],
    ["a renamed re-export", `export { asUnknownBoundary as boundary } from "./runtime-type.js"`],
    ["a star re-export", `export * from "./runtime-type.js"`],
    [
      "an export of an imported function",
      `import { asUnknownBoundary } from "./runtime-type.js"\nexport { asUnknownBoundary as boundary }`,
    ],
  ])("follows %s", async (_, barrel) => {
    const name = barrel.includes("as boundary") ? "boundary" : "asUnknownBoundary";
    expect(
      await run({
        "src/runtime-type.ts": identityHelper,
        "src/barrel.ts": barrel,
        "src/use.ts": `import { ${name} } from "./barrel"
type User = { id: string }
export const user = ${name}({}) as User`,
      }),
    ).toEqual([["TS0021", "src/use.ts", 3]]);
  });

  test("reads a helper from another workspace package", async () => {
    expect(
      await run({
        "node_modules/@acme/runtime/package.json": JSON.stringify({
          name: "@acme/runtime",
          exports: { ".": "./src/index.ts" },
        }),
        "node_modules/@acme/runtime/src/index.ts": `export default function boundary(value: unknown): unknown { return value }`,
        "src/use.ts": `import boundary from "@acme/runtime"
type User = { id: string }
export const user = boundary({}) as User`,
      }),
    ).toEqual([["TS0021", "src/use.ts", 3]]);
  });

  describe("controls", () => {
    test.each([
      [
        "a helper that validates",
        `export function asUser(value: unknown): unknown {
  if (typeof value !== "object" || value === null) throw new TypeError("not an object")
  return value
}`,
      ],
      [
        "a helper that parses",
        `export const asUser = (value: unknown): unknown => JSON.parse(String(value))`,
      ],
      ["an empty body", `export function asUser(value: unknown): unknown {}`],
      ["a generic identity", `export const asUser = <T>(value: T): T => value`],
      [
        "an identity typed to its argument",
        `export const asUser = (value: object): object => value`,
      ],
      ["a type guard", `export function asUser(value: unknown): value is object { return true }`],
      [
        "a helper with a second parameter",
        `export const asUser = (value: unknown, _hint: string): unknown => value`,
      ],
      [
        "a helper with a side effect",
        `export function asUser(value: unknown): unknown {
  console.log(value)
  return value
}`,
      ],
      [
        "an async helper",
        `export async function asUser(value: unknown): Promise<unknown> { return value }`,
      ],
      [
        "an overloaded helper",
        `export function asUser(value: string): string
export function asUser(value: unknown): unknown
export function asUser(value: unknown): unknown { return value }`,
      ],
    ])("does not report %s", async (_, helper) => {
      expect(
        await run({
          "src/helper.ts": helper,
          "src/use.ts": `import { asUser } from "./helper"
type User = { id: string }
export const user = asUser({}) as User`,
        }),
      ).toEqual([]);
    });

    test.each([
      [
        "an import Doctor cannot resolve",
        `import { widen } from "missing-package"\nexport const user = widen({}) as User`,
      ],
      [
        "a type-only import",
        `import type { widen } from "./helper"\nexport const user = widen({}) as User`,
      ],
      [
        "a function that is not exported",
        `import { widen } from "./helper"\nexport const user = widen({}) as User`,
      ],
      ["a plain assertion", `export const user = {} as User`],
      [
        "an assertion to unknown",
        `import { widen } from "./helper"\nexport const user = widen({}) as unknown`,
      ],
      [
        "a const assertion",
        `import { widen } from "./helper"\nexport const user = widen(["a"]) as const`,
      ],
      [
        "a spread argument",
        `import { widen } from "./helper"\nexport const user = widen(...[{}]) as User`,
      ],
      [
        "a method call",
        `import * as helper from "./helper"\nexport const user = helper.widen({}) as User`,
      ],
      [
        "a shadowing parameter",
        `import { widen } from "./helper"\nexport const user = (widen: (value: unknown) => User) => widen({}) as User`,
      ],
    ])("does not report %s", async (_, use) => {
      expect(
        await run({
          "src/helper.ts": `function widen(value: unknown): unknown { return value }\nexport { widen as hidden }`,
          "src/use.ts": `type User = { id: string }\n${use}`,
        }),
      ).toEqual([]);
    });

    test("does not report an assertion in a JavaScript file", async () => {
      expect(
        await run({
          "src/internal/runtime-type.ts": identityHelper,
          "src/use.js": `import { asUnknownBoundary } from "./internal/runtime-type.js"\nexport const user = asUnknownBoundary({})`,
        }),
      ).toEqual([]);
    });
  });
});
