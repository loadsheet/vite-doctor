import { describe, expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { noAnyTypeAliases } from "../../../src/rule-packs/typescript/index.ts";

async function run(files: Record<string, string>) {
  const result = await runProjectFixture({ framework: "vite", rules: [noAnyTypeAliases], files });
  return result.diagnostics.map(({ code, file, range }) => [
    code,
    file.replace(/^.*?(?=(packages|src)\/)/, ""),
    range?.line,
  ]);
}

describe("TS0022", () => {
  test("reports an alias once at its definition, not at its uses or re-exports", async () => {
    expect(
      await run({
        "packages/core/package.json": JSON.stringify({
          name: "@acme/core",
          exports: "./src/index.ts",
        }),
        "packages/core/src/types.ts": `export type Payload = any\n`,
        "packages/core/src/index.ts": `export type { Payload } from "./types"\nexport * from "./types"\n`,
        "packages/app/package.json": JSON.stringify({
          name: "@acme/app",
          dependencies: { "@acme/core": "workspace:*" },
        }),
        "packages/app/src/use.ts": `import type { Payload } from "@acme/core"
export type { Payload }
export type Request = Payload
export function handle(value: Payload, other: Payload): Payload {
  return value ?? other
}
export const parse = (input: string): Payload => JSON.parse(input)
`,
      }),
    ).toEqual([["TS0022", "packages/core/src/types.ts", 1]]);
  });

  test("names the alias and says what to do instead", async () => {
    const result = await runProjectFixture({
      framework: "vite",
      rules: [noAnyTypeAliases],
      files: { "src/types.ts": `export type Payload = any\n` },
    });
    const [diagnostic] = result.diagnostics;
    expect(diagnostic?.why).toContain('Type alias "Payload" is `any` under another name');
    expect(diagnostic?.suggestion).toContain("`unknown`");
  });

  test.each([
    ["a plain alias", `type Payload = any`, 1],
    ["a parenthesized alias", `type Payload = (any)`, 1],
    ["an alias of an alias", `type Loose = any\ntype Payload = Loose`, 2],
    ["an alias in a union with any", `type Payload = any | string`, 1],
    ["a generic alias that ignores its argument", `type Payload<T> = any`, 1],
    ["a generic alias whose argument is any", `type Box<T> = T\ntype Payload = Box<any>`, 1],
    ["a default of any", `type Payload<T = any> = T\ntype Same = Payload`, 1],
    ["an alias inside a namespace", `namespace Wire { export type Payload = any }`, 1],
    ["an alias inside a function", `function f() { type Payload = any }`, 1],
    ["a declared alias", `declare type Payload = any`, 1],
  ])("reports %s", async (_, source, count) => {
    expect(await run({ "src/types.ts": source })).toHaveLength(count);
  });

  test.each([
    ["unknown", `type Payload = unknown`],
    ["a concrete type", `type Payload = { id: string }`],
    ["an array of any", `type Payload = any[]`],
    ["a record of any", `type Payload = Record<string, any>`],
    ["a function returning any", `type Payload = () => any`],
    ["a generic identity", `type Payload<T> = T`],
    ["a generic identity used with a type", `type Box<T> = T\ntype Payload = Box<string>`],
    ["an unresolved reference", `type Payload = Imported`],
    ["an imported alias", `import type { Loose } from "./loose"\ntype Payload = Loose`],
    ["an interface", `interface Payload { value: any }`],
    ["a shadowed name", `type Loose = string\nfunction f<Loose>() { type Payload = Loose }`],
    ["a bare any annotation", `export function f(value: any) {}`],
  ])("does not report %s", async (_, source) => {
    expect(await run({ "src/types.ts": source })).toEqual([]);
  });
});
