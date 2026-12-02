import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { preferUseScrollAndElement } from "../../../src/rule-packs/nuxt/rules/vueuse.ts";

test("nuxt/nuxt.com app/pages/nuxters/index.vue:94 keeps before and after layout snapshots", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseScrollAndElement],
    files: {
      "app/pages/nuxters/index.vue": `<script setup lang="ts">
watch(leaderboard, () => {
  if (keepWorld) worldTop = worldSection()?.getBoundingClientRect().top ?? 0
}, { flush: 'pre' })
watch(leaderboard, () => {
  if (!keepWorld) return
  const top = worldSection()?.getBoundingClientRect().top
}, { flush: 'post' })
const size = computed(() => element.value.getBoundingClientRect())
</script>`,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([9]);
});

test("wolfstar-project/wolfstar.rocks BlogReadingProgress.vue:85 keeps a scroll command", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseScrollAndElement],
    files: {
      "app/components/BlogReadingProgress.vue": `<script setup lang="ts">
function update() {
  const rect = target.getBoundingClientRect();
  progress.value = rect.bottom <= window.innerHeight ? 1 : 0;
}
function backToTop() {
  window.scrollTo({ behavior: effectiveReduceMotion.value ? "auto" : "smooth", top: 0 });
}
function inspect() {
  const rect = target.getBoundingClientRect();
  showInspection(rect)
}
useEventListener("scroll", update)
</script>
<template><button @click="backToTop" @contextmenu="inspect" /></template>`,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([3]);
});

test("only reads reached after awaiting nextTick are snapshots", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseScrollAndElement],
    files: {
      "app/components/Anchored.vue": `<script setup lang="ts">
import { nextTick as tick } from 'vue'
watch(rows, async () => {
  const before = element.getBoundingClientRect()
  if (restore) await tick()
  const maybeBefore = element.getBoundingClientRect()
  await tick()
  const after = element.getBoundingClientRect()
  window.addEventListener('scroll', () => window.scrollY)
})
function readBounds() { return element.getBoundingClientRect() }
tick(readBounds)
const readAgain = () => element.getBoundingClientRect()
tick(readAgain)
const alsoLive = () => window.scrollY
tick(alsoLive)
useEventListener('scroll', alsoLive)
watch(rows, async () => {
  if (restore) {
    await nextTick()
    const branch = element.getBoundingClientRect()
  } else {
    await nextTick()
  }
  const afterEither = element.getBoundingClientRect()
})
</script>`,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([4, 6, 9, 15]);
});

test("scheduler exemptions require Vue bindings and an effective pre/post option", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseScrollAndElement],
    files: {
      "app/components/Watchers.vue": `<script setup lang="ts">
import { watch as watchRows } from 'vue'
import * as Vue from 'vue'
const options = { flush: 'sync' }
watchRows(rows, () => window.scrollY, { flush: 'post' })
Vue.nextTick(() => window.scrollY)
watchRows(rows, () => window.scrollY, { flush: 'post', ...options })
watchRows(rows, () => window.scrollY, { ...options, ['flush']: 'pre' })
watchRows(rows, () => window.scrollY, { flush: 'post', flush: 'sync' })
function nextTick(fn) { useEventListener('scroll', fn) }
nextTick(() => window.scrollY)
function setupOther(watch) {
  watch(rows, () => window.scrollY, { flush: 'pre' })
}
</script>`,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([7, 9, 11, 13]);
});

test("gesture exemptions use template locals and the exposed script setup binding", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseScrollAndElement],
    files: {
      "app/components/Gestures.vue": `<script setup lang="ts">
function update() { return window.scrollY }
function inspect() { return element.getBoundingClientRect() }
function measure() { return window.scrollY }
function register() {
  function inspect() { return window.scrollY }
  useEventListener('scroll', inspect)
}
useEventListener('scroll', update)
useEventListener('scroll', measure)
</script>
<template>
  <button v-for="(update, i) in handlers" :key="i" @click="update" />
  <Child v-slot="{ measure }"><button @click="measure()" /></Child>
  <button @click="inspect()" />
</template>`,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([2, 4, 6]);
});

test("named snapshots stay private to schedulers and gesture handlers", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseScrollAndElement],
    files: {
      "app/components/Mixed.vue": `<script setup lang="ts">
function updateBounds() { return element.getBoundingClientRect() }
onMounted(() => nextTick(updateBounds))
const updateScroll = () => window.scrollY
nextTick(updateScroll)
function renderBounds() { return element.getBoundingClientRect() }
nextTick(renderBounds)
function snapshot() { return window.scrollY }
nextTick(snapshot)
function gestureSnapshot() { return window.scrollY }
nextTick(gestureSnapshot)
</script>
<template>
  <div @scroll="updateBounds" />
  <div @scroll="ready = true; updateScroll()" />
  <button @click="updateScroll" @pointerdown="gestureSnapshot()" />
  <div>{{ renderBounds() }}</div>
  <button v-for="snapshot in handlers" @scroll="snapshot()" />
</template>`,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([2, 4, 6]);
});

test("inline gesture statements exempt direct calls but not deferred or escaped callbacks", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseScrollAndElement],
    files: {
      "app/components/InlineGestures.vue": `<script setup lang="ts">
function inspect() { return element.getBoundingClientRect() }
function conditional() { return window.scrollY }
function escaped() { return window.scrollY }
function deferred() { return window.scrollY }
</script>
<template>
  <button @click="inspect" @contextmenu.prevent="open = true; inspect()" />
  <button @click="open = true; if (ready) { top = conditional() }" />
  <button @click="escaped(); setTimeout(escaped)" />
  <button @click="deferred(); setTimeout(() => deferred())" />
</template>`,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([4, 5]);
});

test("exports do not prove a callback is local to the scheduler", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseScrollAndElement],
    files: {
      "app/utils/layout.ts": `import { nextTick } from 'vue'
export function updateBounds() { return element.getBoundingClientRect() }
export const updateScroll = () => window.scrollY
function updateDefault() { return window.scrollY }
function updateAlias() { return window.scrollY }
function snapshot() { return window.scrollY }
export default updateDefault
export { updateAlias as update }
nextTick(updateBounds)
nextTick(updateScroll)
nextTick(updateDefault)
nextTick(updateAlias)
nextTick(snapshot)`,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([2, 3, 4, 5]);
});
