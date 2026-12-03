import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../src/core/testkit.ts";
import { noSecretDefine } from "../../src/rule-packs/vite/rules/define/index.ts";

const viteProject = createProjectFixture({ framework: "vite" });
afterAll(() => viteProject.dispose());

const SECRET = "process.env.PRIVATE_TOKEN";

async function flags(body: string): Promise<boolean> {
  const result = await viteProject.run({
    rule: noSecretDefine,
    files: { "vite.config.ts": body },
  });
  return result.diagnostics.some((item) => item.ruleId === noSecretDefine.meta.id);
}

const shapes: Array<[name: string, source: string, flagged: boolean]> = [
  [
    "follows an `as` wrapper",
    `const v = (${SECRET} as string);\nexport default { define: { VALUE: v } }`,
    true,
  ],
  [
    "follows a non-null wrapper",
    `const v = ${SECRET}!;\nexport default { define: { VALUE: v } }`,
    true,
  ],
  [
    "follows a satisfies wrapper",
    `const v = ${SECRET} satisfies string;\nexport default { define: { VALUE: v } }`,
    true,
  ],
  [
    "reads a property through an `as` wrapped object",
    `const o = ({ a: ${SECRET} } as { a: string });\nexport default { define: { VALUE: o.a } }`,
    true,
  ],
  [
    "reads a template literal key",
    `const o = { [\`a\`]: ${SECRET} };\nexport default { define: { VALUE: o.a } }`,
    true,
  ],
  [
    "ignores a template literal key that is not read",
    `const o = { [\`a\`]: ${SECRET} };\nexport default { define: { VALUE: o.b } }`,
    false,
  ],
  [
    "reads an array index",
    `const a = [1, ${SECRET}];\nexport default { define: { VALUE: a[1] } }`,
    true,
  ],
  [
    "ignores an array index that holds a literal",
    `const a = [1, ${SECRET}];\nexport default { define: { VALUE: a[0] } }`,
    false,
  ],
  [
    "reads an array index after a hole",
    `const a = [, ${SECRET}];\nexport default { define: { VALUE: a[1] } }`,
    true,
  ],
  [
    "reads an object spread",
    `const o = { ...{ a: ${SECRET} } };\nexport default { define: { VALUE: o.a } }`,
    true,
  ],
  [
    "lets a later property override a spread",
    `const o = { ...{ a: ${SECRET} }, a: 1 };\nexport default { define: { VALUE: o.a } }`,
    false,
  ],
  [
    "serializes only the listed keys",
    `const o = { a: ${SECRET}, b: 1 };\nexport default { define: { VALUE: JSON.stringify(o, ["b"]) } }`,
    false,
  ],
  [
    "serializes a listed key",
    `const o = { a: ${SECRET}, b: 1 };\nexport default { define: { VALUE: JSON.stringify(o, ["a"]) } }`,
    true,
  ],
  [
    "follows a replacer function",
    `const o = { a: ${SECRET} };\nexport default { define: { VALUE: JSON.stringify(o, (key, value) => value) } }`,
    true,
  ],
  [
    "takes the right side of a nullish left side that is undefined",
    `const v = undefined ?? ${SECRET};\nexport default { define: { VALUE: v } }`,
    true,
  ],
  [
    "skips the right side of a truthy or",
    `const v = "x" || ${SECRET};\nexport default { define: { VALUE: v } }`,
    false,
  ],
  [
    "takes the branch of a literal comparison",
    `const v = "a" === "b" ? ${SECRET} : "safe";\nexport default { define: { VALUE: v } }`,
    false,
  ],
  [
    "takes the other branch of a literal comparison",
    `const v = "a" === "a" ? ${SECRET} : "safe";\nexport default { define: { VALUE: v } }`,
    true,
  ],
  [
    "follows the last expression of a sequence",
    `const v = (1, ${SECRET});\nexport default { define: { VALUE: v } }`,
    true,
  ],
  [
    "reads a rest parameter by index",
    `const pick = (...args) => args[1];\nexport default { define: { VALUE: pick(1, ${SECRET}) } }`,
    true,
  ],
  [
    "ignores a rest parameter index that holds a literal",
    `const pick = (...args) => args[0];\nexport default { define: { VALUE: pick(1, ${SECRET}) } }`,
    false,
  ],
  [
    "follows a spread argument of an array literal",
    `const pick = (a, b) => b;\nexport default { define: { VALUE: pick(...[1, ${SECRET}]) } }`,
    true,
  ],
  [
    "binds this in a method call",
    `const o = { value: ${SECRET}, read() { return this.value } };\nexport default { define: { VALUE: o.read() } }`,
    true,
  ],
  [
    "follows an awaited promise",
    `const read = async () => ${SECRET};\nexport default { define: { VALUE: await read() } }`,
    true,
  ],
  [
    "does not follow a rest property of a top-level destructuring",
    `const { a, ...rest } = { a: 1, b: ${SECRET} };\nexport default { define: { VALUE: rest.b } }`,
    false,
  ],
  [
    "leaves a destructured key out of the rest property",
    `const { b, ...rest } = { a: 1, b: ${SECRET} };\nexport default { define: { VALUE: rest.b } }`,
    false,
  ],
  [
    "follows array destructuring with a rest element",
    `const [first, ...rest] = [1, ${SECRET}];\nexport default { define: { VALUE: rest[0] } }`,
    true,
  ],
];

for (const [name, source, flagged] of shapes) {
  test(`secret alias ${name}`, async () => {
    expect(await flags(source)).toBe(flagged);
  });
}
