import { parseSync } from "oxc-parser";
import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.js";
import { safetyWitnessRunsFirst } from "../../../src/rule-packs/typescript/index.js";

async function run(source: string) {
  expect(parseSync("index.ts", source).errors).toEqual([]);
  const result = await runProjectFixture({
    framework: "vite",
    rules: [safetyWitnessRunsFirst],
    files: { "index.ts": source },
    config: { extends: [], rules: { [safetyWitnessRunsFirst.meta.id]: "warn" } },
  });
  return result.diagnostics.filter((item) => item.ruleId === safetyWitnessRunsFirst.meta.id);
}

// ViteHub packages/presets/src/babysitter/inbox/store.ts:85 at 777e8d7e.
const storeCast = `export function parseSnapshot(input: Record<string, unknown>) {
  // SAFETY: Number.isInteger above guarantees this unknown value is a finite integer for the range check.
  const number = input.number as number
  if (!Number.isInteger(input.number) || number < 1) throw new Error("number")
  return number
}
`;

test("TS0020 reports a cited check that runs after the assertion", async () => {
  const found = await run(storeCast);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ code: "TS0020", range: { line: 3 } });
  expect(found[0].why).toContain("Number.isInteger");
  expect(found[0].related).toHaveLength(1);
  expect(found[0].related?.[0].range?.line).toBe(4);
});

test("TS0020 passes when the cited check runs first", async () => {
  const source = `export function parseSnapshot(input: Record<string, unknown>) {
  if (!Number.isInteger(input.number)) throw new Error("number")
  // SAFETY: Number.isInteger above guarantees this unknown value is a finite integer.
  return input.number as number
}
`;
  expect(await run(source)).toHaveLength(0);
});

test("TS0020 passes when any matching check comes first", async () => {
  const source = `export function parse(input: Record<string, unknown>) {
  if (!Number.isInteger(input.n)) throw new Error("n")
  // SAFETY: Number.isInteger guards the value.
  const n = input.n as number
  return Number.isInteger(input.n) ? n : 0
}
`;
  expect(await run(source)).toHaveLength(0);
});

test("TS0020 never reports a check it cannot find", async () => {
  const unresolved = `import { isCount } from "./guards"
export function parse(input: Record<string, unknown>) {
  // SAFETY: isCount() above guarantees the value.
  return input.n as number
}
`;
  expect(await run(unresolved)).toHaveLength(0);
  const otherValue = `export function parse(input: Record<string, unknown>) {
  // SAFETY: Number.isInteger above guarantees the value.
  const n = input.n as number
  return Number.isInteger(input.m) ? n : 0
}
`;
  expect(await run(otherValue)).toHaveLength(0);
  const nested = `export function parse(input: Record<string, unknown>) {
  // SAFETY: Number.isInteger above guarantees the value.
  const n = input.n as number
  return () => Number.isInteger(input.n)
}
`;
  expect(await run(nested)).toHaveLength(0);
});

test("TS0020 reads a note that points to a later step as a claim about order", async () => {
  const source = `export function parse(input: Record<string, unknown>) {
  // SAFETY: Number.isInteger below rejects every other value before this result is used.
  const n = input.n as number
  if (!Number.isInteger(input.n)) throw new Error("n")
  return n
}
`;
  expect(await run(source)).toHaveLength(0);
});

test("TS0020 leaves an assertion in a loop alone", async () => {
  const source = `export function parse(rows: Record<string, unknown>[]) {
  let total = 0
  for (const input of rows) {
    // SAFETY: Number.isInteger rejected the value on the previous row.
    total += input.n as number
    if (!Number.isInteger(input.n)) throw new Error("n")
  }
  return total
}
`;
  expect(await run(source)).toHaveLength(0);
});

test("TS0020 leaves a call or a note with no cited check alone", async () => {
  const source = `export function parse(input: Record<string, unknown>) {
  // SAFETY: the caller sends a number.
  const a = input.a as number
  // SAFETY: Number.isInteger above guarantees the value.
  const b = load(input) as number
  return Number.isInteger(load(input)) ? a + b : 0
}
declare function load(input: unknown): unknown
`;
  expect(await run(source)).toHaveLength(0);
});

test("TS0020 leaves an assertion that is the argument of the cited check alone", async () => {
  const source = `export function parse(input: Record<string, unknown>) {
  // SAFETY: Number.isInteger above guarantees the value.
  return Number.isInteger(input.n as number) ? 1 : 0
}
`;
  expect(await run(source)).toHaveLength(0);
});

test("TS0020 does not match a shadowed parameter", async () => {
  expect(
    await run(`export function parse(value: unknown) {
  // SAFETY: Number.isInteger above guarantees the value.
  const n = value as number
  if (n > 0) {
    const value = 0
    Number.isInteger(value)
  }
  return n
}`),
  ).toHaveLength(0);
});

test.each([
  ["'ab'", 0],
  ['"a b"', 1],
])("TS0020 preserves spaces in property keys (%s)", async (key, count) => {
  expect(
    await run(`export function parse(row: Record<string, unknown>) {
  // SAFETY: Number.isInteger above guarantees the value.
  const n = row['a b'] as number
  if (!Number.isInteger(row[${key}])) throw new Error("n")
  return n
}`),
  ).toHaveLength(count);
});

test("TS0020 does not order a destructuring default before its initializer", async () => {
  expect(
    await run(`export function parse(value: unknown) {
  // SAFETY: Number.isInteger above guarantees the value.
  const { n = value as number } = Number.isInteger(value) ? {} : { n: 0 }
  return n
}`),
  ).toHaveLength(0);
});

test("TS0020 does not order a switch default before a later case test", async () => {
  expect(
    await run(`export function parse(value: unknown) {
  switch (true) {
    default:
      // SAFETY: Number.isInteger guards the value.
      return value as number
    case !Number.isInteger(value):
      throw new Error("n")
  }
}`),
  ).toHaveLength(0);
});

test("TS0020 does not let an incidental order word override an explicit prior witness", async () => {
  const source = storeCast.replace("for the range check", "for the following calculation");
  expect(await run(source)).toHaveLength(1);
});
