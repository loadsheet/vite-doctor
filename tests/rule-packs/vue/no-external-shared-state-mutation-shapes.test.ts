import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noExternalSharedStateMutation } from "../../../src/rule-packs/vue/rules/vue/no-external-shared-state-mutation.ts";

const writer = `import { store } from './store'; store.count++`;

async function reports(store: string, write = writer) {
  const { diagnostics } = await runRuleFixture({
    rule: noExternalSharedStateMutation,
    files: { "src/store.ts": store, "src/a.ts": write, "src/b.ts": write },
  });
  return diagnostics.map(({ why }) => why);
}

const resets = (initial: string, action: string, name = "resetCount") =>
  `export const store = reactive(${initial})\nexport function ${name}() { ${action} }`;

test.each([
  ["nested object path", resets(`{ a: { b: 1 } }`, `store.a.b = 1`)],
  ["nested object path, other value", resets(`{ a: { b: 1 } }`, `store.a.b = 2`)],
  ["array element", resets(`{ list: [1, 2] }`, `store.list[1] = 2`)],
  ["array element past the end", resets(`{ list: [1, 2] }`, `store.list[2] = 2`)],
  ["array element after a spread", resets(`{ list: [...x, 2] }`, `store.list[1] = 2`)],
  ["array hole", resets(`{ list: [, 2] }`, `store.list[0] = undefined`)],
  ["computed path", resets(`{ a: 1 }`, `store[key] = 1`)],
  ["object destructuring", resets(`{ a: 1 }`, `({ a: store.a } = { a: 1 })`)],
  [
    "object destructuring, computed string key",
    resets(`{ a: 1 }`, `({ ['a']: store.a } = { a: 1 })`),
  ],
  ["object destructuring, unknown key", resets(`{ a: 1 }`, `({ [k]: store.a } = { a: 1 })`)],
  ["nested array destructuring", resets(`{ a: [1] }`, `({ a: [store.a] } = { a: [1] })`)],
  ["array pattern over an object", resets(`{ a: 1 }`, `[store.a] = { 0: 1 }`)],
  ["array pattern over an array", resets(`{ a: 1 }`, `[store.a] = [1]`)],
  ["array pattern with a hole", resets(`{ a: 1 }`, `[, store.a] = [0, 1]`)],
  ["destructuring default", resets(`{ a: 1 }`, `({ a: store.a = 1 } = {})`)],
  ["rest destructuring", resets(`{ a: 1 }`, `({ ...store.a } = { a: 1 })`)],
  ["compound assignment", resets(`{ a: 1 }`, `store.a += 0`)],
  ["type wrappers on both sides", resets(`{ a: 1 as number }`, `store.a = (1 satisfies number)!`)],
  ["parenthesized value", resets(`{ a: 1 }`, `store.a = (1)`)],
  ["regex literal", resets(`{ a: /x/g }`, `store.a = /x/g`)],
  ["template literal", resets("{ a: `x` }", "store.a = `x`")],
  ["template literal with expression", resets("{ a: `x${y}` }", "store.a = `x${y}`")],
  ["undefined", resets(`{ a: undefined }`, `store.a = undefined`)],
  [
    "shadowed undefined",
    `const undefined_ = 1\n${resets(`{ a: undefined }`, `store.a = undefined`)}`,
  ],
  ["global name", resets(`{ a: NaN }`, `store.a = NaN`)],
  ["unresolved name", resets(`{ a: unknownName }`, `store.a = unknownName`)],
  [
    "function parameter",
    resets(`{ a: 0 }`, `store.a = 0`, "resetCount").replace("()", "(a: number)"),
  ],
  ["object assign with a spread", resets(`{ a: 1 }`, `Object.assign(store, { a: 1, ...x })`)],
  ["object assign with a computed key", resets(`{ a: 1 }`, `Object.assign(store, { [k]: 1 })`)],
  [
    "object assign with a proto key",
    resets(`{ a: 1 }`, `Object.assign(store, { __proto__: null })`),
  ],
  [
    "object assign with a getter",
    resets(`{ a: 1 }`, `Object.assign(store, { get a() { return 1 } })`),
  ],
  ["object assign with a method", resets(`{ a: 1 }`, `Object.assign(store, { a() {} })`)],
  ["object assign with a non-object source", resets(`{ a: 1 }`, `Object.assign(store, x)`)],
  ["object assign without a source", resets(`{ a: 1 }`, `Object.assign(store)`)],
  ["object assign from another target", resets(`{ a: 1 }`, `Object.assign(other, { a: 1 })`)],
  ["duplicate initial keys", resets(`{ a: 1, a: 0 }`, `store.a = 0`)],
  ["computed initial key", resets(`{ [k]: 1, a: 1 }`, `store.a = 1`)],
  ["computed initial key after", resets(`{ a: 1, [k]: 1 }`, `store.a = 1`)],
  ["initial spread", resets(`{ ...x, a: 1 }`, `store.a = 1`)],
  ["initial proto key", resets(`{ __proto__: null, a: 1 }`, `store.a = 1`)],
  ["initial getter", resets(`{ get a() { return 1 } }`, `store.a = 1`)],
  ["reset suffix", resets(`{ count: 0 }`, `store.count = 0`, "resetAll")],
  ["reset with an underscore", resets(`{ count: 0 }`, `store.count = 0`, "reset_all")],
  ["reset with a digit", resets(`{ count: 0 }`, `store.count = 0`, "reset2")],
  ["reset with a lowercase continuation", resets(`{ count: 0 }`, `store.count = 0`, "resetter")],
  ["a reset plus another write", resets(`{ count: 0 }`, `store.count = 0; store.other = 1`)],
  ["update expression", resets(`{ count: 0 }`, `store.count++`)],
  ["delete", resets(`{ count: 0 }`, `delete store.count`)],
  [
    "const defaults, nested",
    `const d = { a: { b: 'x' } }\n${resets(`{ a: d.a.b }`, `store.a = d.a.b`)}`,
  ],
  [
    "const defaults, string key",
    `const d = { a: { b: 'x' } }\n${resets(`{ a: d['a'].b }`, `store.a = d['a'].b`)}`,
  ],
  [
    "const defaults, computed key",
    `const d = { a: 1 }\n${resets(`{ a: d[k] }`, `store.a = d[k]`)}`,
  ],
  ["const defaults, object value", `const d = { a: {} }\n${resets(`{ a: d.a }`, `store.a = d.a`)}`],
  ["const defaults, bigint", `const d = -1n\n${resets(`{ a: d }`, `store.a = d`)}`],
  ["const defaults, string negation", `const d = -'1'\n${resets(`{ a: d }`, `store.a = d`)}`],
  ["const defaults, regex", `const d = /x/\n${resets(`{ a: d }`, `store.a = d`)}`],
  ["const defaults, typed", `const d = 1 as number\n${resets(`{ a: d }`, `store.a = d`)}`],
  [
    "const defaults, no initializer",
    `declare const d: number\n${resets(`{ a: d }`, `store.a = d`)}`,
  ],
  ["const defaults, destructured", `const { d } = x\n${resets(`{ a: d }`, `store.a = d`)}`],
  [
    "const defaults, deleted",
    `const d = { a: 1 }\ndelete d.a\n${resets(`{ a: d.a }`, `store.a = d.a`)}`,
  ],
  ["const defaults, updated", `const d = 1\nd++\n${resets(`{ a: d }`, `store.a = d`)}`],
  [
    "const defaults, member of a read",
    `const d = { a: 1 }\nconst e = d\n${resets(`{ a: d.a }`, `store.a = d.a`)}`,
  ],
  ["const defaults, called", `const d = { a: 1 }\nd.a()\n${resets(`{ a: d.a }`, `store.a = d.a`)}`],
  [
    "const defaults, exported",
    `export const d = { a: 1 }\n${resets(`{ a: d.a }`, `store.a = d.a`)}`,
  ],
  [
    "const defaults, other binding",
    `const d = { a: 1 }, e = { a: 1 }\n${resets(`{ a: d.a }`, `store.a = e.a`)}`,
  ],
])("reset shape: %s", async (_label, source) => {
  expect(await reports(source)).toMatchSnapshot();
});

test.each([
  [
    "aliased import",
    `import { reactive as r } from 'vue'\nexport const store = r({ count: 0 })\nexport function up() { store.count++ }`,
  ],
  [
    "reactivity import",
    `import { ref } from '@vue/reactivity'\nexport const store = ref(0)\nexport function up() { store.value++ }`,
    `import { store } from './store'; store.value++`,
  ],
  [
    "other import",
    `import { reactive } from 'other'\nexport const store = reactive({ count: 0 })\nexport function up() { store.count++ }`,
  ],
  [
    "namespace import",
    `import * as vue from 'vue'\nexport const store = vue.reactive({ count: 0 })\nexport function up() { store.count++ }`,
  ],
  [
    "default import",
    `import reactive from 'vue'\nexport const store = reactive({ count: 0 })\nexport function up() { store.count++ }`,
  ],
  [
    "string-named import",
    `import { 'reactive' as r } from 'vue'\nexport const store = r({ count: 0 })\nexport function up() { store.count++ }`,
  ],
  [
    "imports-virtual",
    `import { reactive } from '#imports'\nexport const store = reactive({ count: 0 })\nexport function up() { store.count++ }`,
  ],
  [
    "type import",
    `import type { reactive } from 'vue'\nexport const store = reactive({ count: 0 })\nexport function up() { store.count++ }`,
  ],
  [
    "local factory",
    `function reactive(x) { return x }\nexport const store = reactive({ count: 0 })\nexport function up() { store.count++ }`,
  ],
  [
    "wrapped call",
    `export const store = (reactive({ count: 0 }) as any)\nexport function up() { store.count++ }`,
  ],
  [
    "member callee",
    `export const store = vue.reactive({ count: 0 })\nexport function up() { store.count++ }`,
  ],
  [
    "let state",
    `export let store = reactive({ count: 0 })\nexport function up() { store.count++ }`,
  ],
  [
    "unexported state",
    `const store = reactive({ count: 0 })\nexport function up() { store.count++ }`,
  ],
  [
    "exported later",
    `const store = reactive({ count: 0 })\nexport { store }\nexport function up() { store.count++ }`,
  ],
  [
    "exported twice",
    `const store = reactive({ count: 0 })\nexport { store, store as alias }\nexport function up() { store.count++ }`,
  ],
  [
    "exported by default",
    `const store = reactive({ count: 0 })\nexport default store\nexport function up() { store.count++ }`,
    `import store from './store'; store.count++`,
  ],
  [
    "exported as a string",
    `const store = reactive({ count: 0 })\nexport { store as 'my store' }\nexport function up() { store.count++ }`,
  ],
  ["re-exported source", `export { store } from './other'\nexport function up() {}`],
  [
    "type export",
    `const store = reactive({ count: 0 })\nexport type { store }\nexport function up() { store.count++ }`,
  ],
  [
    "declaration export of a destructure",
    `export const { store } = reactive({ count: 0 })\nexport function up() { store.count++ }`,
  ],
  [
    "ref state",
    `export const store = ref({ count: 0 })\nexport function up() { store.value.count++ }`,
  ],
  [
    "ref state, other writer",
    `export const store = ref({ count: 0 })\nexport function up() { store.value = { count: 1 } }`,
    `import { store } from './store'; store.value = { count: 2 }`,
  ],
])("state shape: %s", async (_label: string, source: string, write?: string) => {
  expect(await reports(source, write)).toMatchSnapshot();
});

test.each([
  ["function declaration", `export function up() { store.count++ }`],
  ["arrow", `export const up = () => { store.count++ }`],
  ["function expression", `export const up = function () { store.count++ }`],
  ["wrapped arrow", `export const up = (() => { store.count++ }) as () => void`],
  ["let arrow", `export let up = () => { store.count++ }`],
  ["generator", `export function* up() { store.count++ }`],
  ["async", `export async function up() { store.count++ }`],
  ["export list", `function up() { store.count++ }\nexport { up }`],
  ["export alias", `function up() { store.count++ }\nexport { up as bump }`],
  ["export alias string", `function up() { store.count++ }\nexport { up as 'bump it' }`],
  ["export list const", `const up = () => { store.count++ }\nexport { up }`],
  ["export of a missing local", `export { up }`],
  ["type export list", `function up() { store.count++ }\nexport { type up }`],
  ["default function", `export default function up() { store.count++ }`],
  ["default anonymous", `export default function () { store.count++ }`],
  ["default arrow", `export default () => { store.count++ }`],
  ["default identifier", `const up = () => { store.count++ }\nexport default up`],
  ["default wrapped", `export default (() => { store.count++ }) as any`],
  ["default class", `export default class { up() { store.count++ } }`],
  ["not exported", `function up() { store.count++ }`],
  ["nested function", `export function up() { return () => store.count++ }`],
  ["declared after", `export { up }\nfunction up() { store.count++ }`],
  ["default plus named", `export function up() { store.count++ }\nexport default up`],
  ["two names", `export function up() { store.count++ }\nexport function down() { store.count-- }`],
  ["two names, same function", `function up() { store.count++ }\nexport { up, up as bump }`],
  [
    "three names",
    `export const a = () => { store.count++ }\nexport const b = () => { store.count++ }\nexport const c = () => { store.count++ }`,
  ],
])("function shape: %s", async (_label, action) => {
  expect(await reports(`export const store = reactive({ count: 0 })\n${action}`)).toMatchSnapshot();
});

test.each([
  ["method", `{ count: 0, up() { this.count++ } }`],
  ["arrow", `{ count: 0, up: () => { store.count++ } }`],
  ["function value", `{ count: 0, up: function () { this.count++ } }`],
  ["wrapped value", `{ count: 0, up: (function () { this.count++ }) as any }`],
  ["generator", `{ count: 0, *up() { this.count++ } }`],
  ["getter", `{ count: 0, get up() { return this.count++ } }`],
  ["setter", `{ count: 0, set up(v) { this.count = v } }`],
  ["computed const key", `{ count: 0, [key]() { this.count++ } }`],
  ["computed let key", `{ count: 0, [letKey]() { this.count++ } }`],
  ["computed unknown key", `{ count: 0, [other]() { this.count++ } }`],
  ["computed string key", `{ count: 0, ['up']() { this.count++ } }`],
  ["computed template key", "{ count: 0, [`up`]() { this.count++ } }"],
  ["string key", `{ count: 0, 'up-now'() { this.count++ } }`],
  ["numeric key", `{ count: 0, 1() { this.count++ } }`],
  ["leading digit key", `{ count: 0, '1a'() { this.count++ } }`],
  ["dollar key", `{ count: 0, $up() { this.count++ } }`],
  ["unicode key", `{ count: 0, 'ü'() { this.count++ } }`],
  ["spread clears members", `{ up() { this.count++ }, ...x, count: 0 }`],
  ["computed clears members", `{ up() { this.count++ }, [unknown]: 0, count: 0 }`],
  ["spread before members", `{ ...x, up() { this.count++ } }`],
  ["duplicate member", `{ count: 0, up() { this.count++ }, up() { this.count-- } }`],
  ["duplicate member, last non-writer", `{ count: 0, up() { this.count++ }, up() {} }`],
  ["reset method", `{ count: 0, reset() { this.count = 0 } }`],
  ["resetAll method", `{ count: 0, resetAll() { this.count = 0 } }`],
  ["reset method that is not a reset", `{ count: 0, reset() { this.count = 1 } }`],
  ["nested function this", `{ count: 0, up() { return function () { this.count++ } } }`],
  ["nested arrow this", `{ count: 0, up() { return () => this.count++ } }`],
  ["class this", `{ count: 0, up() { class A { x = this.count++ } } }`],
  ["wrapped initializer", `({ count: 0, up() { this.count++ } }) as any`],
])("member shape: %s", async (_label, initial) => {
  const source = `const key = 'up'\nlet letKey = 'up'\nexport const store = reactive(${initial})`;
  expect(await reports(source)).toMatchSnapshot();
});

test.each([
  ["ref", `export const store = ref(0)\nexport function up() { store.value++ }`],
  ["ref reset", `export const store = ref(0)\nexport function reset() { store.value = 0 }`],
  [
    "ref reset of an object",
    `export const store = ref({ a: 1 })\nexport function reset() { store.value = { a: 1 } }`,
  ],
  [
    "ref members are not actions",
    `export const store = ref({ up() { this.count++ } })\nexport function up() { store.value.count++ }`,
  ],
])("ref shape: %s", async (_label, source) => {
  expect(await reports(source, `import { store } from './store'; store.value++`)).toMatchSnapshot();
});
