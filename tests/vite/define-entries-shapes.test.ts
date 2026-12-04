import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../src/core/testkit.ts";
import {
  noRuntimeObjectDefine,
  noSecretDefine,
} from "../../src/rule-packs/vite/rules/define/index.ts";

const viteProject = createProjectFixture({ framework: "vite" });
afterAll(() => viteProject.dispose());

test("accepts a type-wrapped process.env define value as primitive", async () => {
  const result = await viteProject.run({
    rule: noRuntimeObjectDefine,
    files: {
      "vite.config.ts": `export default { define: { MODE: process.env.NODE_ENV as string } }`,
    },
  });
  expect(result.diagnostics).toEqual([]);
});

test("reports a conditional define value when one branch is an object", async () => {
  const result = await viteProject.run({
    rule: noRuntimeObjectDefine,
    files: {
      "vite.config.ts": `const flag = Boolean(process.env.FLAG)
export default { define: { VALUE: flag ? "1" : { a: 1 } } }`,
    },
  });
  expect(result.diagnostics.map((item) => item.ruleId)).toEqual([noRuntimeObjectDefine.meta.id]);
});

test("reads define values through a type-wrapped Object.assign callee", async () => {
  const result = await viteProject.run({
    rule: noSecretDefine,
    files: {
      "vite.config.ts": `export default {
  define: (Object.assign as typeof Object.assign)({}, { VALUE: process.env.PRIVATE_TOKEN }),
}`,
    },
  });
  expect(result.diagnostics.map((item) => item.ruleId)).toContain(noSecretDefine.meta.id);
});

test.each([false, true])(
  "reads both returns of a destructured config getter (secret first: %s)",
  async (secretFirst) => {
    const secret = `{ define: { PRIVATE_TOKEN: '"dummy"' } }`;
    const safe = `{ define: { LABEL: '"ok"' } }`;
    const result = await viteProject.run({
      rule: noSecretDefine,
      files: {
        "vite.config.ts": `const config = ({ options }) => options;
export default config({
  get options() {
    if (process.env.CI) return ${secretFirst ? secret : safe};
    return ${secretFirst ? safe : secret};
  },
});`,
      },
    });
    expect(result.diagnostics.map((item) => item.ruleId)).toEqual([noSecretDefine.meta.id]);
  },
);

test("reads a define value through a spread of a conditional", async () => {
  const result = await viteProject.run({
    rule: noSecretDefine,
    files: {
      "vite.config.ts": `const extra = process.env.CI ? { VALUE: process.env.PRIVATE_TOKEN } : {}
export default { define: { ...extra } }`,
    },
  });
  expect(result.diagnostics.map((item) => item.ruleId)).toContain(noSecretDefine.meta.id);
});

test.each([
  ["token", "token"],
  ["1", '"1"'],
  ["[1]", "1"],
])("reads define values from a destructured local call (%s from %s)", async (pattern, property) => {
  const result = await viteProject.run({
    rule: noSecretDefine,
    files: {
      "vite.config.ts": `const build = ({ ${pattern}: token }) => ({ define: { VALUE: token } })
export default build({ ${property}: process.env.PRIVATE_TOKEN })`,
    },
  });
  expect(result.diagnostics.map((item) => item.ruleId)).toContain(noSecretDefine.meta.id);
});
