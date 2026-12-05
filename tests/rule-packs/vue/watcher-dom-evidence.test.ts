import { expect, test } from "vite-plus/test";
import { runVueSfcRuleFixture } from "../../rule-fixtures.ts";
import { noAsyncWatchEffectAfterAwaitRead } from "../../../src/rule-packs/vue/rules/vue/no-async-watch-effect-after-await-read.ts";
import { requirePostFlushForDomWatch } from "../../../src/rule-packs/vue/rules/vue/require-post-flush-for-dom-watch/index.ts";

const vue0020 = (script: string, template = "") =>
  runVueSfcRuleFixture(
    requirePostFlushForDomWatch,
    `<script setup lang="ts">${script}</script>${template ? `<template>${template}</template>` : ""}`,
  );

test("chaotic-art/app app/composables/create/useCollectionForm.ts:59 skips a read of the effect's own write", async () => {
  const result = await runVueSfcRuleFixture(
    noAsyncWatchEffectAfterAwaitRead,
    `<script setup>
const state = reactive({ blockchain: 'ahp' })
const balance = reactive({ userBalance: 0n, userBalanceFormatted: '0' })
const isWalletConnected = ref(false)
const isFetchingBalance = ref(false)
watchEffect(async () => {
  if (!isWalletConnected.value)
    return

  isFetchingBalance.value = true

  try {
    const { tokenDecimals, tokenSymbol } = chainSpec[state.blockchain]
    balance.userBalance = await userBalance(state.blockchain)
    balance.userBalanceFormatted = formatBalance(balance.userBalance, { decimals: tokenDecimals, symbol: tokenSymbol })
  }
  finally {
    isFetchingBalance.value = false
  }
})
</script>`,
  );

  expect(result.diagnostics).toEqual([]);
});

test.each([
  "balance.total = await load(); console.log(balance.userBalance)",
  "if (ready) console.log(balance.userBalance); await load(); console.log(balance.userBalance)",
  "await load(); console.log(balance.userBalance); balance.userBalance = 1n",
  "const result = await load(); if (result !== null) balance.total = result; console.log(balance.total)",
  "await load(); { const balance = reactive({ total: 0n }); balance.total = 1n }; console.log(balance.total)",
  "await load(); balance.total = 1n; delete balance.total; console.log(balance.total)",
  "balance.total = 1n; (await load())(balance.total)",
])("VUE0018 still reports other reads after await: %s", async (body) => {
  const result = await runVueSfcRuleFixture(
    noAsyncWatchEffectAfterAwaitRead,
    `<script setup>
const balance = reactive({ userBalance: 0n, total: 0n })
watchEffect(async () => { ${body} })
</script>`,
  );
  expect(result.diagnostics).toHaveLength(1);
});

test("VUE0018 skips a read the effect already tracked before the await", async () => {
  const result = await runVueSfcRuleFixture(
    noAsyncWatchEffectAfterAwaitRead,
    `<script setup>
const balance = reactive({ userBalance: 0n, total: 0n })
watchEffect(async () => { console.log(balance.userBalance); await load(); console.log(balance.userBalance) })
</script>`,
  );
  expect(result.diagnostics).toEqual([]);
});

test("ventic/ventic app/pages/settings.vue:60 treats an awaited timer as after the flush", async () => {
  const result = await vue0020(`
watch(() => [route.query.find, route.query.label], async ([find, label]) => {
  if (!find) return
  for (let tries = 0; tries < 30; tries++) {
    await new Promise(resolve => setTimeout(resolve, 50))
    const heading = [...document.querySelectorAll('section h2')].find(h => h.textContent === find)
    if (heading) break
  }
})`);
  expect(result.diagnostics).toEqual([]);
});

test.each([
  "await new Promise((resolve) => { window.setTimeout(() => resolve(), 0) })",
  "await new Promise(r => requestAnimationFrame(r))",
  "await new Promise(r => requestAnimationFrame(() => r()))",
  "await new Promise((resolve, reject) => setTimeout(resolve, 50))",
])("VUE0020 accepts DOM reads after %s", async (wait) => {
  const result = await vue0020(
    `watch(count, async () => { ${wait}; console.log(el.value.offsetWidth) })`,
  );
  expect(result.diagnostics).toEqual([]);
});

test.each([
  "await new Promise(r => r()); console.log(el.value.offsetWidth)",
  "setTimeout(() => {}, 50); console.log(el.value.offsetWidth)",
  "await new Promise(r => setTimeout(done, 50)); console.log(el.value.offsetWidth)",
  "console.log(el.value.offsetWidth); await new Promise(r => setTimeout(r, 50))",
  "await new Promise(r => { if (cached) r(); else setTimeout(r, 50) }); console.log(el.value.offsetWidth)",
  "await new Promise(r => setTimeout(r, (r(), 50))); console.log(el.value.offsetWidth)",
  "await new Promise(r => setTimeout(r => r(), 50)); console.log(el.value.offsetWidth)",
  "await new Promise((resolve, reject, early = resolve()) => setTimeout(resolve, 50)); console.log(el.value.offsetWidth)",
])("VUE0020 still reports DOM reads not behind a timer: %s", async (body) => {
  const result = await vue0020(`watch(count, async () => { ${body} }, { flush: 'sync' })`);
  expect(result.diagnostics).toHaveLength(1);
});

test.each([
  [
    "ventic/ventic app/components/MpvPlayer.vue:2277",
    "watch(() => behind && started.value, on => { document.documentElement.classList.toggle('ventic-video', on) })",
  ],
  [
    "ventic/ventic app/components/PinDialog.vue:34",
    "let opener; watch(() => profiles.asking, (asking, was) => { const el = document.activeElement; if (asking && !was && el instanceof HTMLElement && el !== document.body) opener = el })",
  ],
  [
    "Ark-Aak/cp-oauth layouts/default.vue:114",
    "watch(open, value => { document.body.style.overflow = value ? 'hidden' : '' })",
  ],
])("%s: writing to or comparing document.body is not a DOM read", async (_, script) => {
  const result = await vue0020(script);
  expect(result.diagnostics).toEqual([]);
});

test.each([
  "watch(open, () => console.log(document.body.scrollHeight))",
  "watch(open, () => console.log(document.documentElement.getBoundingClientRect()))",
  "watch(open, () => console.log(document.querySelector('.panel')))",
  "watch(open, isOpen => { if (isOpen) document.body.querySelector('#panel')?.focus() })",
  "watch(open, () => document['documentElement'].getElementsByClassName('panel'))",
])("VUE0020 still reports layout reads on the root elements: %s", async (script) => {
  const result = await vue0020(script);
  expect(result.diagnostics).toHaveLength(1);
});

test("L33Z22L11/blog-v3 app/components/util/ListTransition.vue:11 skips a FLIP measurement around nextTick", async () => {
  const result = await vue0020(`
watch(() => [props.items, props.state], async () => {
  const outer = container.value
  const inner = content.value
  if (!outer || !inner)
    return
  const elements = () => Array.from(inner.querySelectorAll('[data-list-key]'))
  const before = new Map(elements().map(element => [element.dataset.listKey, element.getBoundingClientRect()]))
  const height = outer.getBoundingClientRect().height
  outer.style.height = \`\${height}px\`
  await nextTick()
  const target = inner.getBoundingClientRect().height
  const after = elements().map(element => ({ element, rect: element.getBoundingClientRect() }))
})`);
  expect(result.diagnostics).toEqual([]);
});

test("VUE0020 skips paired layout measurements of the same target", async () => {
  const result = await vue0020(`
const el = useTemplateRef('list')
watch(items, async () => {
  const before = el.value.offsetHeight
  await nextTick()
  const after = el.value.offsetHeight
  animate(before, after)
})`);
  expect(result.diagnostics).toEqual([]);
});

test.each([
  "watch(items, async () => { const height = el.value.offsetHeight; await nextTick(); log(height) })",
  "watch(items, async () => { const height = el.value.offsetHeight; await load(); const after = el.value.offsetHeight })",
  "watch(items, async () => { const panel = document.querySelector('#panel'); await nextTick(); log(document.querySelector('#header')?.offsetWidth); panel?.focus() })",
  "watch(items, async () => { const height = el.value.offsetHeight; if (false) { await nextTick(); const after = el.value.offsetHeight } })",
  "watch(items, async () => { const height = el.value.offsetHeight; await nextTick(); if (false) { const after = el.value.offsetHeight } })",
  "watch(items, async () => { const height = el.value.offsetHeight; await nextTick(); const after = other.value.offsetHeight })",
])("VUE0020 still reports early reads without a measurement after nextTick: %s", async (script) => {
  const result = await vue0020(script);
  expect(result.diagnostics).toHaveLength(1);
});

test("aksharahegde/ink app/components/presence/VisitorPresence.vue:70 reports the template ref under v-if, not matchMedia", async () => {
  const result = await vue0020(
    `
const showGlobe = ref(false)
const globeCanvas = ref(null)
watch(showGlobe, async (visible) => {
  if (!visible) return
  if (!import.meta.client || !globeCanvas.value) return
  const createGlobe = (await import("cobe")).default
  const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
  createGlobe(globeCanvas.value, { prefersReducedMotion })
})`,
    `<div v-if="showGlobe"><canvas ref="globeCanvas" /></div><button @click="showGlobe = !showGlobe" />`,
  );

  expect(result.diagnostics.map((item) => item.message)).toEqual([
    "This watcher reads the template ref globeCanvas before Vue mounts its v-if element.",
  ]);
});

test.each([
  [
    "a member key that spells a different setup binding",
    `const filters = reactive({ open: false }); const open = ref(true); const box = ref(null); watch(() => filters.open, () => box.value?.focus())`,
    `<input v-if="open" ref="box" />`,
  ],
  [
    "a v-for alias that shadows the watched binding",
    `const open = ref(false); const rows = ref([]); const box = ref(null); watch(open, () => box.value?.focus())`,
    `<div v-for="open in rows"><input v-if="open" ref="box" /></div>`,
  ],
  [
    "a callback-local ref that shadows the template ref",
    `const open = ref(false); const box = ref(null); watch(open, () => { const box = ref(null); box.value?.focus() })`,
    `<input v-if="open" ref="box" />`,
  ],
  [
    "a watched getter using a shadowed setup name",
    `const open = ref(false); const box = ref(null); function start(open) { watch(() => open.value, () => box.value?.focus()) }`,
    `<input v-if="open" ref="box" />`,
  ],
  [
    "matchMedia alone",
    `const visible = ref(false); watch(visible, () => console.log(window.matchMedia('(min-width: 600px)').matches))`,
    "",
  ],
  [
    "a ref under an unrelated v-if",
    `const open = ref(false); const ready = ref(false); const box = ref(null); watch(open, () => { if (box.value) box.value.focus() })`,
    `<div v-if="ready"><input ref="box" /></div>`,
  ],
  [
    "a ref outside any v-if",
    `const open = ref(false); const box = ref(null); watch(open, () => { if (box.value) box.value.focus() })`,
    `<input ref="box" />`,
  ],
  [
    "a ref read after nextTick",
    `const open = ref(false); const box = useTemplateRef('box'); watch(open, async () => { await nextTick(); box.value?.focus() })`,
    `<input v-if="open" ref="box" />`,
  ],
])("VUE0020 ignores %s", async (_, script, template) => {
  const result = await vue0020(script, template);
  expect(result.diagnostics).toEqual([]);
});

test("VUE0020 reports a useTemplateRef() binding under the watched v-if", async () => {
  const result = await vue0020(
    `const open = ref(false); const field = useTemplateRef('box'); watch(open, () => { field.value?.focus() })`,
    `<input v-if="open" ref="box" />`,
  );
  expect(result.diagnostics.map((item) => item.message)).toEqual([
    "This watcher reads the template ref field before Vue mounts its v-if element.",
  ]);
});

test.each([
  ["() => open.value", "open"],
  ["() => filters.open", "filters.open"],
])("VUE0020 connects %s to v-if=%s", async (source, condition) => {
  const result = await vue0020(
    `const open = ref(false); const filters = reactive({ open: false }); const box = ref(null); watch(${source}, () => box.value?.focus())`,
    `<input v-if="${condition}" ref="box" />`,
  );
  expect(result.diagnostics.map((item) => item.message)).toEqual([
    "This watcher reads the template ref box before Vue mounts its v-if element.",
  ]);
});

test.each([
  ["state", "", "state.panel.open"],
  ["[other, state]", "", "state.panel.open"],
  ["state", ", { deep: 2 }", "state.panel.open"],
  ["[other, state]", ", { deep: 3 }", "state.panel.open"],
  ["state", ", { deep: false }", "state.panel"],
])("VUE0020 connects reactive source %s%s to v-if=%s", async (source, options, condition) => {
  const result = await vue0020(
    `import { reactive as makeReactive } from 'vue'
const state = makeReactive({ panel: { open: false } })
const other = ref(false)
const box = ref(null)
watch(${source}, () => { if (${condition}) box.value?.focus() }${options})`,
    `<input v-if="${condition}" ref="box" />`,
  );
  expect(result.diagnostics.map((item) => item.message)).toEqual([
    "This watcher reads the template ref box before Vue mounts its v-if element.",
  ]);
});

test.each([
  ["reactive", "() => state.panel", ""],
  ["reactive", "state", ", { deep: false }"],
  ["reactive", "state", ", { deep: 1 }"],
  ["reactive", "[state]", ", { deep: 2 }"],
  ["shallowRef", "state", ""],
  ["shallowReactive", "state", ""],
])(
  "VUE0020 does not assume nested changes trigger %s with %s%s",
  async (factory, source, options) => {
    const result = await vue0020(
      `const state = ${factory}({ panel: { open: false } }); const box = ref(null); watch(${source}, () => box.value?.focus()${options})`,
      `<input v-if="state.panel.open" ref="box" />`,
    );
    expect(result.diagnostics).toEqual([]);
  },
);

test.each([
  ["a raw branch", "reactive({ panel: markRaw({ open: true }), status: 0 })", "state.panel.open"],
  [
    "a plain child of a shallow branch",
    "reactive({ panel: makeShallow({ details: { open: true } }), status: 0 })",
    "state.panel.details.open",
  ],
  [
    "a shallow source wrapped in reactive",
    "reactive(makeShallow({ panel: { open: true }, status: 0 }))",
    "state.panel.open",
  ],
  [
    "a reactive child of a shallow source without deep",
    "reactive(makeShallow({ panel: reactive({ open: true }), status: 0 }))",
    "state.panel.open",
  ],
  ["an opaque initializer", "reactive(makeState())", "state.panel.open"],
  [
    "a branch possibly overwritten by a spread",
    "reactive({ panel: { open: true }, ...other })",
    "state.panel.open",
  ],
  [
    "an array entry with a non-index key",
    "reactive({ panels: [{ open: true }] })",
    "state.panels['00'].open",
  ],
  [
    "an array entry after a spread",
    "reactive({ panels: [...other, { open: true }] })",
    "state.panels[0].open",
  ],
  [
    "a raw array entry under an assertion",
    "reactive({ panels: [markRaw({ open: true }) as { open: boolean }] })",
    "state.panels[0].open",
  ],
  [
    "a shallow source under an assertion",
    "reactive(makeShallow({ panel: reactive({ open: true }) }) as { panel: { open: boolean } })",
    "state.panel.open",
  ],
])("VUE0020 ignores a deep watch path through %s", async (_, initializer, condition) => {
  const result = await vue0020(
    `import { reactive, shallowReactive as makeShallow, markRaw, ref, watch } from 'vue'
const state = ${initializer}
const box = ref(null)
watch(state, () => box.value?.focus())`,
    `<input v-if="${condition}" ref="box" />`,
  );
  expect(result.diagnostics).toEqual([]);
});

test.each([
  ["reactive({ panel: markRaw({ open: true }) })", "state.panel"],
  ["reactive({ panel: shallowReactive({ open: true }) })", "state.panel.open"],
  ["reactive(shallowReactive({ panel: { open: true } }))", "state.panel"],
  ["reactive({ ...other, panel: { open: true } })", "state.panel.open"],
  ["reactive({ panels: [{ open: false }] })", "state.panels['0'].open"],
  ["reactive({ panels: [{ open: false }, ...other] })", "state.panels[0].open"],
  [
    "reactive({ panel: { open: false } } satisfies { panel: { open: boolean } })",
    "state.panel.open",
  ],
  ["reactive({ panel: ({ open: false } as const) })!", "state.panel.open"],
])("VUE0020 still connects %s to v-if=%s", async (initializer, condition) => {
  const result = await vue0020(
    `const state = ${initializer}; const box = ref(null); watch(state, () => box.value?.focus())`,
    `<input v-if="${condition}" ref="box" />`,
  );
  expect(result.diagnostics).toHaveLength(1);
});
