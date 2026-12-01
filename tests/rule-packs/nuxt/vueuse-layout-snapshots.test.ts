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
