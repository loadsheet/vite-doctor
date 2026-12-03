import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../../src/core/testkit.ts";
import { requireAbsoluteGeneratedPaths } from "../../../src/rule-packs/nitro/index.ts";

const project = createProjectFixture({ framework: "nuxt", files: { "app/.gitkeep": "" } });
afterAll(() => project.dispose());

async function lines(files: Record<string, string>) {
  const result = await project.run({ rule: requireAbsoluteGeneratedPaths, files });
  return result.diagnostics.map(
    (diagnostic) => `${diagnostic.file.split("/").slice(-2).join("/")}:${diagnostic.range?.line}`,
  );
}

test("reads handler paths through template literals, wrappers and string keys", async () => {
  expect(
    await lines({
      "src/handlers.ts": `import type { Plugin } from "vite"
const wrapped = ("./generated/wrapped.ts") as const
const checked = "./generated/checked.ts" satisfies string
export const handlers = [
  { handler: \`./generated/template.ts\`, route: "/a" },
  { handler: \`./generated/\${"dynamic"}.ts\`, route: "/b" },
  { handler: wrapped, route: "/c" },
  { handler: checked, route: "/d" },
  { "handler": "./generated/string-key.ts", "route": "/e" },
  { ["handler"]: "./generated/computed-key.ts", route: "/f" },
  { handler: "./generated/computed-shape.ts", ["route"]: "/g" },
  { handler: ("./generated/parenthesised.ts"), route: "/h" },
]`,
    }),
  ).toEqual([
    "src/handlers.ts:5",
    "src/handlers.ts:7",
    "src/handlers.ts:8",
    "src/handlers.ts:9",
    "src/handlers.ts:12",
  ]);
});

test("reads plugin arrays with spreads, holes and computed or optional members", async () => {
  expect(
    await lines({
      "src/plugins.ts": `import type { Plugin } from "vite"
const extra: string[] = []
const plugins = "plugins"
export function configure(config: any) {
  config.nitro.plugins.push(...extra, "./generated/after-spread.ts")
  config.nitro["plugins"].push("./generated/string-member.ts")
  config.nitro[plugins].push("./generated/identifier-member.ts")
  config.nitro?.plugins.push("./generated/optional.ts")
  config.nitro.plugins.push()
  config.nitro.plugins = [, "./generated/after-hole.ts"]
  return { nitro: { plugins: [...extra, \`./generated/template.ts\`] } }
}`,
    }),
  ).toEqual([
    "src/plugins.ts:5",
    "src/plugins.ts:7",
    "src/plugins.ts:8",
    "src/plugins.ts:10",
    "src/plugins.ts:11",
  ]);
});

test("reads kit registrations through zero-argument calls, wrappers and template roots", async () => {
  expect(
    await lines({
      "modules/kit.ts": `import { resolve } from "node:path"
import { writeFile } from "node:fs/promises"
import type { Plugin } from "vite"
import { createNitroServerKit } from "./nitro-kit"
const entry = \`./generated/plugin.ts\` as const
export function templateRoot() {
  const kit = createNitroServerKit({ rootDir: \`/nitro\` })
  writeFile(resolve(("/vite"), entry), "")
  kit.addPlugin((entry))
  kit.addPlugin()
}
export function stringKeyRoot() {
  const kit = createNitroServerKit({ "rootDir": "/nitro" } satisfies object)
  writeFile(resolve("/vite", entry), "")
  kit.addServerPlugin(entry)
}
export function computedRoot() {
  const kit = createNitroServerKit({ ["rootDir"]: "/nitro" })
  writeFile(resolve("/vite", entry), "")
  kit.addPlugin(entry)
}
export function spreadConfig() {
  const kit = createNitroServerKit({ ...{ rootDir: "/nitro" } })
  writeFile(resolve("/vite", entry), "")
  kit.addPlugin(entry)
}`,
    }),
  ).toEqual(["modules/kit.ts:9", "modules/kit.ts:15"]);
});

test("reads parameter-rooted kit configs through conditional spreads", async () => {
  expect(
    await lines({
      "modules/params.ts": `import { resolve } from "node:path"
import { writeFile } from "node:fs/promises"
import type { Plugin } from "vite"
import { createNitroServerKit } from "./nitro-kit"
export function spread(nitro: object, ctx: { root: string }, dev: boolean) {
  const kit = createNitroServerKit(dev ? {} : { ...nitro })
  writeFile(resolve(ctx.root, "./generated/spread.ts"), "")
  kit.addPlugin("./generated/spread.ts")
}
export function twoSpreads(nitro: object, root: string, dev: boolean) {
  const kit = createNitroServerKit(dev ? { ...nitro } : { ...nitro, a: 1 })
  writeFile(resolve(root, "./generated/two.ts"), "")
  kit.addPlugin("./generated/two.ts")
}
export function sameParameter(nitro: string) {
  const kit = createNitroServerKit(nitro)
  writeFile(resolve(nitro, "./generated/same.ts"), "")
  kit.addPlugin("./generated/same.ts")
}`,
    }),
  ).toEqual(["modules/params.ts:8"]);
});
