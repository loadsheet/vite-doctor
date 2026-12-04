import { expect, test } from "vite-plus/test";
import { runVueSfcRuleFixture } from "../../rule-fixtures.ts";
import { requirePostFlushForDomWatch } from "../../../src/rule-packs/vue/rules/vue/require-post-flush-for-dom-watch/index.ts";

const messages = async (script: string, template = "") =>
  (
    await runVueSfcRuleFixture(
      requirePostFlushForDomWatch,
      `<script setup lang="ts">${script}</script>${template ? `<template>${template}</template>` : ""}`,
    )
  ).diagnostics.map((diagnostic) => diagnostic.message);

const DOM = "This watcher reads DOM state before Vue has flushed owner DOM updates.";
const BOX = "This watcher reads the template ref box before Vue mounts its v-if element.";

test.each([
  [
    "a string import name",
    `import { "watch" as w } from 'vue'; w(count, () => el.value.offsetWidth)`,
    [DOM],
  ],
  [
    "a type-only import",
    `import { type watch as w } from 'vue'; w(count, () => el.value.offsetWidth)`,
    [],
  ],
  [
    "a Nuxt #imports import outside Nuxt",
    `import { watch as w } from '#imports'; w(count, () => el.value.offsetWidth)`,
    [],
  ],
  [
    "a quoted namespace member",
    `import * as Vue from 'vue'; Vue['watch'](count, () => el.value.offsetWidth)`,
    [DOM],
  ],
  [
    "a template-literal namespace member",
    "import * as Vue from 'vue'; Vue[`watch`](count, () => el.value.offsetWidth)",
    [DOM],
  ],
  ["a parenthesised callee", `(watch)(count, () => el.value.offsetWidth)`, [DOM]],
  ["an as-wrapped callee", `(watch as any)(count, () => el.value.offsetWidth)`, []],
  ["an optional call", `watch?.(count, () => el.value.offsetWidth)`, [DOM]],
  ["no arguments", `watch()`, []],
  ["a spread argument", `watch(...args)`, []],
  ["a spread callback", `watch(count, ...callbacks)`, []],
  [
    "a string-literal flush key",
    `watch(count, () => el.value.offsetWidth, { 'flush': 'post' })`,
    [],
  ],
  [
    "a computed literal flush key",
    `watch(count, () => el.value.offsetWidth, { ['flush']: 'post' })`,
    [],
  ],
  [
    "a template-literal flush key",
    "watch(count, () => el.value.offsetWidth, { [`flush`]: 'post' })",
    [DOM],
  ],
  [
    "a computed identifier flush key",
    `watch(count, () => el.value.offsetWidth, { [flush]: 'post' })`,
    [DOM],
  ],
  [
    "a later spread over flush",
    `watch(count, () => el.value.offsetWidth, { flush: 'post', ...options })`,
    [DOM],
  ],
  [
    "an as const flush value",
    `watch(count, () => el.value.offsetWidth, { flush: 'post' as const })`,
    [DOM],
  ],
  ["a template-literal DOM property", "watch(count, () => el.value[`offsetWidth`])", []],
  ["a computed identifier DOM property", "watch(count, () => el.value[offsetWidth])", []],
  [
    "a private DOM-like field",
    "class A { #offsetWidth = 1; f() { watch(count, () => this.#offsetWidth) } }",
    [DOM],
  ],
  ["an optional DOM read", "watch(count, () => el.value?.offsetWidth)", [DOM]],
  ["a document query", "watch(count, () => document.querySelector('a'))", [DOM]],
  ["a document body query", "watch(count, () => document['body'].querySelector('a'))", [DOM]],
  ["window.getComputedStyle", "watch(count, () => window.getComputedStyle(el.value))", [DOM]],
  ["a DOM write", "watch(count, () => { el.value.scrollTop = 0 })", []],
  ["a deleted DOM property", "watch(count, () => { delete el.value.scrollTop })", []],
  [
    "a constant true branch",
    "watch(count, async () => { if (true) await nextTick(); el.value.offsetWidth })",
    [],
  ],
  [
    "a constant false branch",
    "watch(count, async () => { if (false) await nextTick(); el.value.offsetWidth })",
    [DOM],
  ],
  [
    "a constant || that skips the right",
    "watch(count, async () => { true || await nextTick(); el.value.offsetWidth })",
    [DOM],
  ],
  [
    "a constant ?? that enters the right",
    "watch(count, async () => { null ?? await nextTick(); el.value.offsetWidth })",
    [],
  ],
  [
    "a for-of loop body flush",
    "watch(count, async () => { for (const x of xs) await nextTick(); el.value.offsetWidth })",
    [DOM],
  ],
  [
    "a parenthesised nextTick await",
    "watch(count, async () => { await (nextTick()); el.value.offsetWidth })",
    [],
  ],
  [
    "a catch-handled flush",
    "watch(count, async () => { try { await nextTick() } catch { await nextTick() } el.value.offsetWidth })",
    [],
  ],
  [
    "window['setTimeout'] in a promise",
    "watch(count, async () => { await new Promise(r => window['setTimeout'](r)); el.value.offsetWidth })",
    [],
  ],
  [
    "window?.setTimeout in a promise",
    "watch(count, async () => { await new Promise(r => window?.setTimeout(r)); el.value.offsetWidth })",
    [DOM],
  ],
  [
    "an optional timer call",
    "watch(count, async () => { await new Promise(r => setTimeout?.(r)); el.value.offsetWidth })",
    [DOM],
  ],
  [
    "a promise without an executor",
    "watch(count, async () => { await new Promise(); el.value.offsetWidth })",
    [DOM],
  ],
  [
    "a spread promise executor",
    "watch(count, async () => { await new Promise(...executors); el.value.offsetWidth })",
    [DOM],
  ],
  [
    "an async executor",
    "watch(count, async () => { await new Promise(async r => setTimeout(r)); el.value.offsetWidth })",
    [DOM],
  ],
  [
    "a function executor",
    "watch(count, async () => { await new Promise(function (r) { return setTimeout(r) }); el.value.offsetWidth })",
    [],
  ],
  [
    "a destructured executor parameter",
    "watch(count, async () => { await new Promise(({ r }) => setTimeout(r)); el.value.offsetWidth })",
    [DOM],
  ],
] as const)("%s", async (_name, script, expected) => {
  expect(await messages(script)).toEqual(expected);
});

test.each([
  [
    "useTemplateRef with a string",
    "const open = ref(false); const box = useTemplateRef('box'); watch(open, () => box.value?.focus())",
    [BOX],
  ],
  [
    "useTemplateRef with a template literal",
    "const open = ref(false); const box = useTemplateRef(`box`); watch(open, () => box.value?.focus())",
    [],
  ],
  [
    "useTemplateRef with no argument",
    "const open = ref(false); const box = useTemplateRef(); watch(open, () => box.value?.focus())",
    [],
  ],
  [
    "a shallowRef template ref",
    "const open = ref(false); const box = shallowRef(null); watch(open, () => box.value?.focus())",
    [BOX],
  ],
  [
    "a computed-key template ref read",
    "const open = ref(false); const box = ref(null); watch(open, () => box['value']?.focus())",
    [BOX],
  ],
  [
    "a reassigned template ref",
    "const open = ref(false); let box = ref(null); box = ref(null); watch(open, () => box.value?.focus())",
    [],
  ],
  [
    "a getter on a ref's value",
    "const open = ref(false); const box = ref(null); watch(() => open.value, () => box.value?.focus())",
    [BOX],
  ],
  [
    "a getter in an array source",
    "const open = ref(false); const box = ref(null); watch([() => open.value], () => box.value?.focus())",
    [BOX],
  ],
  [
    "a parenthesised ref init",
    "const open = (ref(false)); const box = ref(null); watch(() => open.value, () => box.value?.focus())",
    [BOX],
  ],
  [
    "an as-wrapped computed init",
    "const open = computed(() => true) as any; const box = ref(null); watch(() => open.value, () => box.value?.focus())",
    [BOX],
  ],
] as const)("%s", async (_name, script, expected) => {
  expect(await messages(script, `<input v-if="open" ref="box" />`)).toEqual(expected);
});

test.each([
  [
    "a reactive source",
    "const state = reactive({ open: false }); const box = ref(null); watch(state, () => box.value?.focus())",
    [BOX],
  ],
  [
    "a deep: false reactive source",
    "const state = reactive({ open: false }); const box = ref(null); watch(state, () => box.value?.focus(), { deep: false })",
    [BOX],
  ],
  [
    "a deep: 0 reactive source",
    "const state = reactive({ open: false }); const box = ref(null); watch(state, () => box.value?.focus(), { deep: 0 })",
    [BOX],
  ],
  [
    "a deep: 1 reactive source in an array",
    "const state = reactive({ open: false }); const box = ref(null); watch([state], () => box.value?.focus(), { deep: 1 })",
    [],
  ],
  [
    "a deep: 2 reactive source in an array",
    "const state = reactive({ open: false }); const box = ref(null); watch([state], () => box.value?.focus(), { 'deep': 2 })",
    [BOX],
  ],
  [
    "a computed deep key",
    "const state = reactive({ open: false }); const box = ref(null); watch(state, () => box.value?.focus(), { [deep]: true })",
    [],
  ],
  [
    "a shallowReactive source",
    "const state = reactive(shallowReactive({ open: false })); const box = ref(null); watch(state, () => box.value?.focus())",
    [BOX],
  ],
  [
    "a quoted reactive key",
    "const state = reactive({ 'open': false }); const box = ref(null); watch(state, () => box.value?.focus())",
    [BOX],
  ],
  [
    "a computed reactive key",
    "const state = reactive({ ['open']: false }); const box = ref(null); watch(state, () => box.value?.focus())",
    [BOX],
  ],
  [
    "a spread before the reactive key",
    "const state = reactive({ ...rest, open: false }); const box = ref(null); watch(state, () => box.value?.focus())",
    [BOX],
  ],
  [
    "a spread after the reactive key",
    "const state = reactive({ open: false, ...rest }); const box = ref(null); watch(state, () => box.value?.focus())",
    [],
  ],
  [
    "a reactive getter key",
    "const state = reactive({ get open() { return false } }); const box = ref(null); watch(state, () => box.value?.focus())",
    [],
  ],
  [
    "a satisfies-wrapped reactive object",
    "const state = reactive({ open: false } satisfies object); const box = ref(null); watch(state, () => box.value?.focus())",
    [BOX],
  ],
] as const)("%s", async (_name, script, expected) => {
  expect(await messages(script, `<input v-if="state.open" ref="box" />`)).toEqual(expected);
});

test.each([
  [
    "an array index",
    "const state = reactive({ rows: [true] }); const box = ref(null); watch(state, () => box.value?.focus())",
    [BOX],
  ],
  [
    "a spread before the index",
    "const state = reactive({ rows: [...rest, true] }); const box = ref(null); watch(state, () => box.value?.focus())",
    [],
  ],
  [
    "a hole at the index",
    "const state = reactive({ rows: [, true] }); const box = ref(null); watch(state, () => box.value?.focus())",
    [],
  ],
] as const)("%s", async (_name, script, expected) => {
  expect(await messages(script, `<input v-if="state.rows[0]" ref="box" />`)).toEqual(expected);
});

test.each([
  [
    "a measured height pinned across the flush",
    "watch(count, async () => { const height = el.value.getBoundingClientRect().height; el.value.style.height = `${height}px`; await nextTick(); const next = el.value.getBoundingClientRect().height })",
    [],
  ],
  [
    "a measured height with no pin",
    "watch(count, async () => { const height = el.value.getBoundingClientRect().height; await nextTick(); const next = other.value.getBoundingClientRect().height })",
    [DOM],
  ],
  [
    "the same metric before and after the flush",
    "watch(count, async () => { const a = el.value.offsetWidth; await nextTick(); const b = el.value.offsetWidth })",
    [],
  ],
  [
    "a different metric after the flush",
    "watch(count, async () => { const a = el.value.offsetWidth; await nextTick(); const b = el.value.offsetHeight })",
    [DOM],
  ],
  [
    "a quoted rect call",
    "watch(count, async () => { const a = el.value['getBoundingClientRect']().top; await nextTick(); const b = el.value.getBoundingClientRect().top })",
    [],
  ],
] as const)("%s", async (_name, script, expected) => {
  expect(await messages(`const el = ref(); const other = ref(); ${script}`)).toEqual(expected);
});
