import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noShallowRefDeepMutation } from "../../../src/rule-packs/vue/rules/vue/index.ts";
import { noUnusedProps } from "../../../src/rule-packs/vue/rules/vue/no-unused-props.ts";

// Key and wrapper shapes the typed key helpers must read the same way the untyped reads did.

async function unusedProps(script: string) {
  const { diagnostics } = await runRuleFixture({
    rule: noUnusedProps,
    files: {
      "src/Card.vue": `<script setup lang="ts">
import type { PropType } from 'vue'
${script}
</script>
<template><div /></template>`,
    },
  });
  return diagnostics.map(({ why }) => /prop "([^"]+)"|'([^']+)'/.exec(why)?.slice(1).find(Boolean));
}

test.each([
  [
    "a quoted runtime key with an as wrapper",
    `defineProps({ "items": { type: Array as PropType<string[]> }, label: String })`,
  ],
  ["a computed string runtime key", `defineProps({ ["items"]: Array, label: String })`],
  [
    "a satisfies wrapper on the type",
    `defineProps({ items: { type: Array satisfies unknown }, label: String })`,
  ],
  [
    "quoted type-literal keys",
    `defineProps<{ "items": { id: string }[]; 'on-save': () => void; label?: string }>()`,
  ],
  ["an array of constructors", `defineProps({ items: [Array, Object], label: [String, Number] })`],
])("no-unused-props keeps structured props off the root: %s", async (_, script) => {
  expect(await unusedProps(script)).toEqual(["label"]);
});

test("no-unused-props does not unwrap a non-null assertion on a prop type", async () => {
  expect(await unusedProps(`defineProps({ items: { type: Object! }, label: String })`)).toEqual([
    "items",
    "label",
  ]);
});

async function shallowRefMutations(script: string) {
  const { diagnostics } = await runRuleFixture({
    rule: noShallowRefDeepMutation,
    files: {
      "src/Todos.vue": `<script setup lang="ts">
import { onMounted, ref, shallowRef, watch } from 'vue'
${script}
</script>
<template><p>{{ todos }}</p></template>`,
    },
  });
  return diagnostics.length;
}

test.each([
  [
    "a quoted key on the mutated path",
    `const todos = shallowRef({ "items": [] as string[] })\nonMounted(() => { todos.value.items.push('a') })`,
    1,
  ],
  [
    "a number key next to the mutated one",
    `const todos = shallowRef({ 0: 'zero', items: [] as string[] })\nonMounted(() => { todos.value.items.push('a') })`,
    1,
  ],
  [
    "a quoted watch option",
    `const todos = shallowRef([] as string[]); const count = ref(0)\nwatch(count, () => todos.value.push('a'), { "immediate": false })`,
    1,
  ],
  [
    "a computed watch option",
    `const todos = shallowRef([] as string[]); const count = ref(0)\nwatch(count, () => todos.value.push('a'), { ["flush"]: 'post' })`,
    0,
  ],
  [
    "a number watch option key",
    `const todos = shallowRef([] as string[]); const count = ref(0)\nwatch(count, () => todos.value.push('a'), { 1: true })`,
    0,
  ],
])("no-shallow-ref-deep-mutation reads %s", async (_, script, count) => {
  expect(await shallowRefMutations(script)).toBe(count);
});
