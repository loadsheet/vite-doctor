import { parseSync } from "oxc-parser";
import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.js";
import {
  noNeverUnderSafety,
  noRepeatedSafetyReason,
  requireSafetyCommentForTypeAssertion,
} from "../../../src/rule-packs/typescript/index.js";

const pasted =
  "// SAFETY: Agent definition normalization establishes the asserted internal Agent contract.";

async function run(
  rule: typeof noRepeatedSafetyReason,
  source: string,
  options?: Record<string, unknown>,
) {
  expect(parseSync("index.ts", source).errors).toEqual([]);
  const result = await runProjectFixture({
    framework: "vite",
    rules: [rule],
    files: { "index.ts": source },
    config: { extends: [], rules: { [rule.meta.id]: options ? ["warn", options] : "warn" } },
  });
  return result.diagnostics.filter((item) => item.ruleId === rule.meta.id);
}

// ViteHub packages/agent/src/index.ts at 777e8d7e carries this reason 96 times.
function repeated(count: number, reason = pasted) {
  return Array.from(
    { length: count },
    (_, index) => `${reason}\nconst v${index} = input as T${index}`,
  ).join("\n");
}

test("TS0018 reports one reason repeated in a file and lists every site", async () => {
  const found = await run(noRepeatedSafetyReason, repeated(96));
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ code: "TS0018", range: { line: 3 } });
  expect(found[0].related).toHaveLength(96);
  expect(found[0].why).toContain("96 times");
});

test("TS0018 allows a reason once by default and up to `max`", async () => {
  expect(await run(noRepeatedSafetyReason, repeated(1))).toHaveLength(0);
  expect(await run(noRepeatedSafetyReason, repeated(2))).toHaveLength(1);
  expect(await run(noRepeatedSafetyReason, repeated(3), { max: 3 })).toHaveLength(0);
  expect(await run(noRepeatedSafetyReason, repeated(4), { max: 3 })).toHaveLength(1);
});

test("TS0018 ignores case, spacing and a closing dot when it compares reasons", async () => {
  const source = [
    "// SAFETY: parseA checked the tag.",
    "const a = input as A",
    "/* SAFETY:   ParseA  checked\n * the tag */",
    "const b = input as B",
  ].join("\n");
  expect(await run(noRepeatedSafetyReason, source)).toHaveLength(1);
});

test("TS0018 keeps different reasons apart", async () => {
  const source = [
    "// SAFETY: parseA checked the tag.",
    "const a = input as A",
    "// SAFETY: parseB checked the shape.",
    "const b = input as B",
  ].join("\n");
  expect(await run(noRepeatedSafetyReason, source)).toHaveLength(0);
});

test("TS0018 is opt-in and rejects unknown options", async () => {
  expect(noRepeatedSafetyReason.meta.category).toBe("strict");
  await expect(run(noRepeatedSafetyReason, repeated(2), { max: 0 })).rejects.toThrow();
  await expect(run(noRepeatedSafetyReason, repeated(2), { limit: 2 })).rejects.toThrow();
});

test("TS0008 stops accepting a reason from its third use in a file", async () => {
  const source = repeated(4);
  const result = await runProjectFixture({
    framework: "vite",
    rules: [requireSafetyCommentForTypeAssertion],
    files: { "index.ts": source },
  });
  expect(result.diagnostics.map((item) => item.range?.line)).toEqual([6, 8]);
  expect(result.diagnostics[0].why).toContain("2 earlier notes");
});

test("TS0008 accepts one reason at two sites", async () => {
  const result = await runProjectFixture({
    framework: "vite",
    rules: [requireSafetyCommentForTypeAssertion],
    files: { "index.ts": repeated(2) },
  });
  expect(result.diagnostics).toHaveLength(0);
});

test("TS0008 and TS0018 count only distinct notes selected by non-const assertions", async () => {
  const source = `${pasted}
decode(a)
${pasted}
decode(b)
${pasted}
const literal = "tag" as const
${pasted}
const [a, b] = [decode(c) as A, decode(d) as B]`;
  expect(await run(requireSafetyCommentForTypeAssertion, source)).toHaveLength(0);
  expect(await run(noRepeatedSafetyReason, source)).toHaveLength(0);
});

test("SAFETY lookup preserves the standalone marker before a different inline marker", async () => {
  const source = `consume(
  // SAFETY: schema validated the payload.
  /* SAFETY: the prefix is constant. */ prefix, value as Payload,
);`;
  expect(await run(requireSafetyCommentForTypeAssertion, source)).toHaveLength(0);
  expect(await run(noNeverUnderSafety, source.replace("as Payload", "as any"))).toHaveLength(1);
});

// ViteHub packages/agent/src/invocation/finish.ts:390 at 777e8d7e.
const finishCast = `declare function createAgentInvocationExtensions(event: unknown, providers: unknown[]): unknown
export function run(eventBase: object, providers: unknown[]) {
  return Promise.resolve().then(
    // SAFETY: Agent definition normalization establishes the asserted internal Agent contract.
    () => createAgentInvocationExtensions(eventBase as never, providers),
  )
}
`;

test("TS0019 reports `as never` under a SAFETY note", async () => {
  const found = await run(noNeverUnderSafety, finishCast);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ code: "TS0019", range: { line: 5 } });
});

test("TS0019 reports `as any`", async () => {
  const found = await run(
    noNeverUnderSafety,
    "// SAFETY: the loader returns a config.\nexport const config = load() as any",
  );
  expect(found).toHaveLength(1);
});

test("TS0019 leaves an assertion with no note to TS0008", async () => {
  expect(await run(noNeverUnderSafety, "export const value = load() as never")).toHaveLength(0);
});

test("TS0019 leaves a specific assertion under a note alone", async () => {
  expect(
    await run(
      noNeverUnderSafety,
      "// SAFETY: parseUser checked the shape.\nexport const user = value as User",
    ),
  ).toHaveLength(0);
});

test("TS0019 recognizes an explicit never parameter in a switch default", async () => {
  const source = `type Shape = { kind: "a" } | { kind: "b" }
export function area(shape: Shape) {
  switch (shape.kind) {
    case "a":
      return 1
    case "b":
      return 2
    default:
      // SAFETY: both kinds are handled above.
      return fail(shape as never)
  }
}
declare function fail(value: never): never
`;
  expect(await run(noNeverUnderSafety, source)).toHaveLength(0);
});

test("TS0019 still reports `as never` in a switch case that is not the default", async () => {
  const source = `export function area(kind: string, value: unknown) {
  switch (kind) {
    case "a":
      // SAFETY: the caller sends an A.
      return use(value as never)
    default:
      return 0
  }
}
declare function use(value: unknown): number
`;
  expect(await run(noNeverUnderSafety, source)).toHaveLength(1);
});

test("TS0019 reports casts in a switch default without evidence of an exhaustiveness check", async () => {
  const source = `export function check(flag: boolean, value: unknown) {
  switch (flag) {
    case true: return 1
    default:
      // SAFETY: the caller checked the input.
      return use(value as any, value as never, flag as never)
  }
}`;
  expect(await run(noNeverUnderSafety, source)).toHaveLength(3);
});

test("TS0019 accepts an argument whose resolved parameter is typed never", async () => {
  const source = `function assertNever(value: never): never {
  throw new Error(String(value))
}
const refuse = (label: string, value: never) => assertNever(value)
export function check(input: unknown) {
  // SAFETY: every variant was narrowed away above.
  assertNever(input as never)
  // SAFETY: every variant was narrowed away above.
  refuse("x", input as never)
}
`;
  expect(await run(noNeverUnderSafety, source)).toHaveLength(0);
});

test("TS0019 reports `as never` for a parameter typed otherwise or not resolved", async () => {
  const source = `import { create } from "./create"
function take(value: string, other: never) {}
export function check(input: unknown) {
  // SAFETY: normalization established the contract.
  take(input as never, input as never)
  // SAFETY: normalization established the contract.
  create(input as never)
}
`;
  expect(await run(noNeverUnderSafety, source)).toHaveLength(2);
});

test("TS0019 requires an unambiguous never parameter at the actual argument position", async () => {
  const source = `declare function assertNever(value: never): never
function take(first: string, second: never, third: string) {}
declare function overloaded(value: never): never
declare function overloaded(value: string): string
export function check(value: unknown, pair: [string, never]) {
  // SAFETY: all variants were handled above.
  assertNever(value as never)
  // SAFETY: normalizing checked the value.
  take(...pair, value as never)
  // SAFETY: normalizing checked the value.
  overloaded(value as never)
}`;
  const found = await run(noNeverUnderSafety, source);
  expect(found.map((item) => item.range?.line)).toEqual([9, 11]);
});

test("TS0019 does not infer a call signature from an overload implementation", async () => {
  const source = `function overloaded(value: never): never;
function overloaded(value: never): never {
  throw new Error(String(value))
}
export function check(value: unknown) {
  // SAFETY: all variants were handled above.
  overloaded(value as never)
}`;
  expect(await run(noNeverUnderSafety, source)).toHaveLength(1);
});
