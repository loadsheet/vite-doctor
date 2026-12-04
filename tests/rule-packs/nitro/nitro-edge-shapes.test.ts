import { describe, expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import {
  declareNitroDependency,
  preferNitroH3Import,
} from "../../../src/rule-packs/nitro/rules/index.ts";

function workspace(packages: Record<string, object>, files: Record<string, string>) {
  return {
    "package.json": JSON.stringify({ private: true, devDependencies: { nitro: "3.0.0" } }),
    "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
    ...Object.fromEntries(
      Object.entries(packages).map(([root, manifest]) => [
        `${root}/package.json`,
        JSON.stringify(manifest),
      ]),
    ),
    ...files,
  };
}

const docs = {
  name: "@acme/docs",
  type: "module",
  exports: { ".": "./dist/module.mjs" },
  dependencies: { "@nuxt/kit": "^5.0.0", h3: "^2.0.8" },
  peerDependencies: { nuxt: ">=5.0.0-0" },
  devDependencies: { "@nuxt/module-builder": "^1.0.0", nuxt: "^5.0.0" },
};

describe("Kit registration edge shapes", () => {
  test.each([
    [
      "template-literal resolver path",
      "addServerHandler({ handler: resolver.resolve(`./tpl`) })",
      ["tpl.ts"],
    ],
    [
      "template-literal file URL",
      "addServerHandler({ handler: toPath(new URL(`./tpl.ts`, import.meta.url)) })",
      ["tpl.ts"],
    ],
    [
      "template literal with an expression",
      "addServerHandler({ handler: resolver.resolve(`./${name}`) })",
      [],
    ],
    [
      "string-literal key",
      'addServerHandler({ "handler": resolver.resolve("./tpl") })',
      ["tpl.ts"],
    ],
    ["computed handler key", 'addServerHandler({ ["handler"]: resolver.resolve("./tpl") })', []],
    [
      "computed variant key",
      'addServerHandler({ handler: { ["nitro3"]: resolver.resolve("./tpl") } })',
      [],
    ],
    [
      "spread after handler",
      'addServerHandler({ handler: resolver.resolve("./tpl"), ...rest })',
      [],
    ],
    [
      "parenthesised resolver call",
      'addServerHandler({ handler: (resolver.resolve("./tpl")) })',
      ["tpl.ts"],
    ],
    [
      "as-wrapped resolver path",
      'addServerHandler({ handler: resolver.resolve("./tpl" as string) })',
      [],
    ],
    ["computed resolve member", 'addServerHandler({ handler: resolver["resolve"]("./tpl") })', []],
    ["optional resolve call", 'addServerHandler({ handler: resolver?.resolve("./tpl") })', []],
    ["zero-argument resolve", "addServerHandler({ handler: resolver.resolve() })", []],
    [
      "Kit namespace import",
      'kit.addServerHandler({ handler: resolver.resolve("./tpl") })',
      ["tpl.ts"],
    ],
    [
      "computed Kit namespace member",
      'kit["addServerHandler"]({ handler: resolver.resolve("./tpl") })',
      [],
    ],
  ])("%s", async (_name, registration, expected) => {
    const result = await runRuleFixture({
      rule: preferNitroH3Import,
      framework: "nitro",
      dependencies: { nitro: "3.0.261103-rc" },
      files: workspace(
        { "packages/docs": docs },
        {
          "packages/docs/src/module.ts": `import { addServerHandler, createResolver, defineNuxtModule } from "@nuxt/kit"
import * as kit from "@nuxt/kit"
import { fileURLToPath as toPath } from "node:url"
const name = "tpl"
const rest = {}
export default defineNuxtModule({ setup() {
  const resolver = createResolver(import.meta.url)
  ${registration}
} })`,
          "packages/docs/src/tpl.ts": 'export { defineHandler } from "h3"',
        },
      ),
    });
    expect(result.diagnostics.map(({ file }) => file.split("/").at(-1))).toEqual(expected);
  });
});

describe("Vite config trace edge shapes", () => {
  test.each([
    [
      "template-literal key",
      "config[`nitro`] = { handlers: [{ handler: health }] }",
      ["health.ts"],
    ],
    [
      "template-literal handlers key",
      "config.nitro[`handlers`] = [{ handler: health }]",
      ["health.ts"],
    ],
    ["parenthesised receiver", "(config.nitro).handlers = [{ handler: health }]", []],
    ["as-wrapped receiver", "(config.nitro as any).handlers = [{ handler: health }]", []],
    ["non-null receiver", "config.nitro!.handlers = [{ handler: health }]", []],
    ["parenthesised push", "(config.nitro.handlers.push)({ handler: health })", []],
    ["as-wrapped push", "(config.nitro.handlers.push as any)({ handler: health })", []],
    [
      "instantiated push",
      "config.nitro.handlers.push<object>({ handler: health })",
      ["example.ts", "health.ts"],
    ],
    ["optional push", "config.nitro?.handlers?.push({ handler: health })", []],
    [
      "spread handlers",
      "config.nitro.handlers = [...config.nitro.handlers, { handler: health }]",
      [],
    ],
    ["computed handler key", 'config.nitro.handlers = [{ ["handler"]: health }]', []],
    [
      "template-literal handler path",
      "config.nitro.handlers = [{ handler: `/generated/health.ts` }]",
      ["health.ts"],
    ],
    [
      "satisfies-wrapped options",
      "config.nitro = { handlers: [{ handler: health }] } satisfies object",
      [],
    ],
  ])("%s", async (_name, update, expected) => {
    const result = await runRuleFixture({
      rule: declareNitroDependency,
      framework: "nitro",
      files: workspace(
        {
          "packages/realtime": {
            name: "@acme/realtime",
            exports: { "./example": "./dist/example.js", "./health": "./dist/health.js" },
            dependencies: { nitro: "^3.0.0" },
          },
        },
        {
          "packages/realtime/src/example.ts": 'export { H3 as app } from "nitro/h3"',
          "packages/realtime/src/health.ts": 'export { H3 as app } from "nitro/h3"',
          "packages/realtime/src/vite.ts": `import type { Plugin } from "vite"
import { writeFileSync } from "node:fs"
export const realtime = (): Plugin => ({ name: "realtime", enforce: "pre", config(config) {
  const example = "/generated/example.ts"
  const health = "/generated/health.ts"
  writeFileSync(example, 'import { app } from "@acme/realtime/example"; export default app')
  writeFileSync(health, 'import { app } from "@acme/realtime/health"; export default app')
  config.nitro = { handlers: [{ route: "/example", handler: example }] }
  ${update}
} })`,
        },
      ),
    });
    expect(result.diagnostics.map(({ file }) => file.split("/").at(-1))).toEqual(expected);
  });
});
