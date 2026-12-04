import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../src/core/testkit.ts";
import { preferTransformFilter, requirePluginName } from "../../src/rules.ts";

async function pluginReports(files: Record<string, string>) {
  const result = await runProjectFixture({
    framework: "vite",
    rules: [preferTransformFilter, requirePluginName],
    files,
  });
  return result.diagnostics
    .map(
      ({ ruleId, file, range }) =>
        `${ruleId.split("/").pop()} ${file.split("/").pop()}:${range?.line}`,
    )
    .sort();
}

test("hook functions are found through type assertions, satisfies and parentheses", async () => {
  expect(
    await pluginReports({
      "packages/kit/src/wrapped.ts": `import type { Plugin } from 'vite'
export const a: Plugin = { name: 'a', transform: ((code: string) => code) as Plugin['transform'] }
export const b: Plugin = { name: 'b', transform: (((code: string, id: string) => code)) satisfies Plugin['transform'] }
export const c: Plugin = { name: 'c', transform: <Plugin['transform']>((code: string) => code) }
export const d: Plugin = { name: 'd', transform: ((code: string) => code)! }
export const e: Plugin = { name: 'e', transform: { handler: ((code: string) => code) as any } }
export const f: Plugin = { name: 'f', transform: { handler: (code: string, id: string) => id } }`,
    }),
  ).toMatchInlineSnapshot(`
    [
      "prefer-transform-filter wrapped.ts:2",
      "prefer-transform-filter wrapped.ts:4",
      "prefer-transform-filter wrapped.ts:5",
      "prefer-transform-filter wrapped.ts:6",
      "prefer-transform-filter wrapped.ts:7",
    ]
  `);
});

test("computed keys name a property only when they are static strings", async () => {
  expect(
    await pluginReports({
      "packages/kit/src/keys.ts": `import type { Plugin } from 'vite'
const key = 'x'
export const a: Plugin = { [key]: 'x', load() {} }
export const b: Plugin = { ['name']: 'b', load() {} }
export const c: Plugin = { [\`name\`]: 'c', load() {} }
export const d: Plugin = { name: 'd', [\`transform\`](code: string) { return code } }
export const e: Plugin = { name: 'e', ['transform'](code: string) { return code } }
export const f: Plugin = { name: 'f', [key](code: string) { return code }, transform: undefined }
export const g: Plugin = { 1: 'one', load() {} }`,
      "packages/kit/src/evidence.ts": `import { loadEnv } from 'vite'
const name = 'x'
export const plain = { [name]: 'z', transform(code: string) { return code } }
export const template = { [\`name\`]: 'z', transform(code: string) { return code } }
console.log(loadEnv('', ''))`,
    }),
  ).toMatchInlineSnapshot(`
    [
      "prefer-transform-filter evidence.ts:3",
      "prefer-transform-filter evidence.ts:4",
      "prefer-transform-filter keys.ts:6",
      "prefer-transform-filter keys.ts:7",
      "require-name keys.ts:3",
      "require-name keys.ts:9",
    ]
  `);
});

test("plugin positions follow wrappers and namespace imports", async () => {
  expect(
    await pluginReports({
      "packages/kit/src/namespace.ts": `import * as vite from 'vite'
export default vite.defineConfig({ plugins: [{ load() {} }] })`,
      "packages/kit/src/aliased-define.ts": `import { defineConfig as define } from 'vite'
export default define({ plugins: [{ load() {} }] })`,
      "packages/kit/src/wrapped-config.ts": `import { defineConfig } from 'vite'
export default (defineConfig({ plugins: [{ load() {} }] }) as unknown)`,
      "packages/kit/src/computed-define.ts": `import * as vite from 'vite'
export default vite['defineConfig']({ plugins: [{ load() {} }] })`,
      "packages/kit/src/qualified.ts": `import type * as V from 'vite'
export const a: V.Plugin = { load() {} }
export const b: V.Plugin[] = [{ load() {} }]
export const c = ({ load() {} }) as V.Plugin | undefined
export function d(flag: boolean): V.PluginOption { return flag ? { load() {} } : null }
export function e(flag: boolean): V.PluginOption { return flag && { load() {} } }
export function f(): Promise<V.PluginOption> { return Promise.resolve({ load() {} }) }
export const g: ReadonlyArray<V.Plugin> = [{ load() {} }]
export const h: V.Plugins = { load() {} }`,
      "packages/kit/src/alias-chain.ts": `import type { Plugin, UserConfig } from 'vite'
type EnvPlugin = Plugin & { api: string }
type Plugins = EnvPlugin[]
type Config = UserConfig
export const a: Plugins = [{ api: '', load() {} }]
export const b: Config = { plugins: [{ load() {} }] }
export const c = <Config>{ plugins: [{ load() {} }] }
export const d = { plugins: [{ load() {} }] } satisfies Config`,
      "packages/kit/src/import-type.ts": `export const a: import('rollup').Plugin = { load() {} }
export const b: import('vite').UserConfig = { plugins: [{ load() {} }] }
export const c: import('other').Plugin = { load() {} }`,
    }),
  ).toMatchInlineSnapshot(`
    [
      "require-name alias-chain.ts:5",
      "require-name alias-chain.ts:6",
      "require-name alias-chain.ts:7",
      "require-name alias-chain.ts:8",
      "require-name import-type.ts:1",
      "require-name import-type.ts:2",
      "require-name namespace.ts:2",
      "require-name qualified.ts:2",
      "require-name qualified.ts:3",
      "require-name qualified.ts:4",
      "require-name qualified.ts:5",
      "require-name qualified.ts:6",
      "require-name qualified.ts:8",
      "require-name wrapped-config.ts:2",
    ]
  `);
});

test("shorthand hooks need a local function", async () => {
  expect(
    await pluginReports({
      "packages/kit/src/shorthand.ts": `import { loadEnv } from 'vite'
function transform(code: string) { return code }
const load = function (id: string) { return id }
let resolveId = (id: string) => id
const writeBundle = ((id: string) => id) as any
export const a = { name: 'a', transform }
export const b = { name: 'b', load }
export const c = { name: 'c', resolveId }
export const d = { name: 'd', writeBundle }
console.log(loadEnv('', ''))`,
    }),
  ).toMatchInlineSnapshot(`
    [
      "prefer-transform-filter shorthand.ts:6",
    ]
  `);
});

test("hook fragments spread into another plugin are not plugins themselves", async () => {
  expect(
    await pluginReports({
      "packages/kit/src/fragments.ts": `import type { Plugin } from 'vite'
export function plugin(flag: boolean): Plugin {
  return {
    name: 'p',
    ...(flag ? { load() {} } : {}),
    ...(flag && { resolveId() {} }),
    ...({ generateBundle() {} }),
    ...(flag ? {} : { writeBundle() {} }),
    ...{ config() {} },
  }
}`,
    }),
  ).toMatchInlineSnapshot(`[]`);
});

test("a destructured transform in a Vite config file is filtered like a hook", async () => {
  expect(
    await pluginReports({
      "vite.config.ts": `const { transform, load: renamed = (a: string, b: string) => a } = tools
const { transform: other = (a: string, b: string) => a } = tools
export default { plugins: [{ transform(code: string) { return code } }, { name: 'n', transform(code: string, id: string) { return id } }] }`,
    }),
  ).toMatchInlineSnapshot(`
    [
      "prefer-transform-filter vite.config.ts:1",
      "prefer-transform-filter vite.config.ts:2",
      "prefer-transform-filter vite.config.ts:3",
      "require-name vite.config.ts:3",
    ]
  `);
});

test("a computed identifier key counts as the identifier's name, whatever binds it", async () => {
  const plugins = `export const a: Plugin = { [name]: 'a', load() {} }
export const b: Plugin = { name: 'b', [transform](code: string) { return code } }`;
  expect(
    await pluginReports({
      "packages/kit/src/param.ts": `import type { Plugin } from 'vite'
export function a(name: string): Plugin { return { [name]: 'a', load() {} } }
export function b(transform: string): Plugin { return { name: 'b', [transform](code: string) { return code } } }`,
      "packages/kit/src/let.ts": `import type { Plugin } from 'vite'
let name = 'x'
let transform = 'x'
${plugins}`,
      "packages/kit/src/import.ts": `import type { Plugin } from 'vite'
import { name, transform } from './keys'
${plugins}`,
      "packages/kit/src/number.ts": `import type { Plugin } from 'vite'
const name = 2
const transform = 2
${plugins}`,
      "packages/kit/src/string.ts": `import type { Plugin } from 'vite'
const name = 'x'
const transform = 'x'
${plugins}`,
    }),
  ).toMatchInlineSnapshot(`
    [
      "prefer-transform-filter import.ts:4",
      "prefer-transform-filter let.ts:5",
      "prefer-transform-filter number.ts:5",
      "prefer-transform-filter param.ts:3",
      "prefer-transform-filter string.ts:5",
    ]
  `);
});

test("a computed key with no static name is no proof that a plugin is nameless", async () => {
  expect(
    await pluginReports({
      "packages/kit/src/dynamic.ts": `import type { Plugin } from 'vite'
export const c: Plugin = { [\`na\${'me'}\`]: 'c', load() {} }`,
    }),
  ).toMatchInlineSnapshot(`[]`);
});

test("a wrapped literal key is a static key, so it names the plugin or leaves it nameless", async () => {
  expect(
    await pluginReports({
      "packages/kit/src/wrapped-keys.ts": `import type { Plugin } from 'vite'
export const a: Plugin = { [('alias')]: 1, load() {} }
export const b: Plugin = { ['alias' as const]: 1, load() {} }
export const c: Plugin = { [('name')]: 'c', load() {} }
export const d: Plugin = { name: 'd', [('transform')](code: string) { return code } }`,
    }),
  ).toMatchInlineSnapshot(`
    [
      "prefer-transform-filter wrapped-keys.ts:5",
      "require-name wrapped-keys.ts:2",
      "require-name wrapped-keys.ts:3",
    ]
  `);
});

test("a template-literal or wrapped key in a Vite config destructure declares no transform hook", async () => {
  expect(
    await pluginReports({
      "vite.config.ts":
        "const { [`transform`]: fn } = tools\nconst { [(`transform`)]: gn } = tools\nconst { [('transform')]: hn } = tools\nexport default { fn, gn, hn }",
    }),
  ).toMatchInlineSnapshot(`[]`);
});

test("a computed identifier key in a Vite config destructure counts as the identifier's name", async () => {
  expect(
    await pluginReports({
      "vite.config.ts":
        "const transform = 'x'\nconst { [transform]: fn } = tools\nexport default { fn }",
    }),
  ).toMatchInlineSnapshot(`
    [
      "prefer-transform-filter vite.config.ts:2",
    ]
  `);
});
