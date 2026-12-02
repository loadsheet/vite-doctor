import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noMutatingProps } from "../../../src/rule-packs/vue/rules/vue/no-mutating-props.ts";

test("taovc/pr-cockpit app/components/RunPromptCards.vue:20,33,36,49,52", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: noMutatingProps,
    files: {
      "app/components/RunPromptCards.vue": `<script setup lang="ts">
import type { RunHost } from '../composables/useRunHost'
defineProps<{ host: RunHost; user: { name: string } }>()
</script>
<template>
  <input v-model="host.otherAnswer.value[\`\${p.id}:\${q.question}\`]" />
  <button @click="host.denying.value = host.denying.value === p.id ? null : p.id" />
  <input v-model="host.denyNote.value[p.id]" />
  <input v-model="user.name" />
</template>`,
      "app/composables/useRunHost.ts": `import { ref } from 'vue'
export function useRunHost() {
  const denying = ref<string | null>(null)
  const denyNote = ref<Record<string, string>>({})
  const otherAnswer = ref<Record<string, string>>({})
  return { denying, denyNote, otherAnswer }
}
export type RunHost = ReturnType<typeof useRunHost>`,
      "app/components/session/SessionView.vue": `<script setup>
import RunPromptCards from '../RunPromptCards.vue'
import { useRunHost } from '../../composables/useRunHost'
const host = useRunHost()
</script>
<template><RunPromptCards :host="host" :user="{ name: 'Owner' }" /></template>`,
    },
  });
  expect(diagnostics.map(({ code, severity, confidence }) => [code, severity, confidence])).toEqual(
    [
      ["VUE0027", "warn", "heuristic-medium"],
      ["VUE0027", "warn", "heuristic-medium"],
      ["VUE0027", "warn", "heuristic-medium"],
      ["VUE0027", "error", "proven"],
    ],
  );
});

test.each([
  {
    label: "wolfstar-project/wolfstar.rocks app/components/guild/settings/Form.vue:217",
    sfc: `<script setup lang="ts">
const { state } = defineProps<{ state: GuildSettings }>()
watch(resetCounter, async () => {
  if (!isOriginalStateInitialized.value || !originalState.value) return
  Object.assign(state, structuredClone(toRaw(originalState.value)))
})
</script>`,
  },
  {
    label: "bpolaszek/meiliweb app/components/settings/SynonymEntry.vue:20",
    sfc: `<script setup lang="ts">
type Props = { synonym: [string, string[]] }
defineProps<Props>()
</script>
<template><SplitLinesTextarea v-model="synonym[1]" /></template>`,
  },
])("$label", async ({ sfc }) => {
  const { diagnostics } = await runRuleFixture({
    rule: noMutatingProps,
    files: { "app.vue": sfc },
  });
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toMatchObject({ code: "VUE0027", severity: "error" });
  expect(diagnostics[0]!.diagnostic.fix).toContain("clone");
  expect(diagnostics[0]!.diagnostic.fix).toContain("nested values");
});

test("keeps proven errors when value is the prop name or appears only on the right", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: noMutatingProps,
    files: {
      "app.vue": `<script setup lang="ts">
import { ref } from 'vue'
const props = defineProps<{ value: string; user: { name: string } }>()
const draft = ref('')
function update() {
  props.value = 'changed'
  props.user.name = draft.value
}
</script>`,
    },
  });
  expect(diagnostics.map(({ severity, confidence }) => [severity, confidence])).toEqual([
    ["error", "proven"],
    ["error", "proven"],
  ]);
});

test.each([
  ["props.value.count.value++", "warn"],
  ["props.value.count++", "error"],
  ["props[`value`]++", "error"],
  ["props.host.count[`value`]++", "warn"],
  ["props.host.count['val\\u0075e']++", "warn"],
  ["props.host.count['val&#117;e']++", "error"],
])("classifies script target %s as %s", async (target, severity) => {
  const { diagnostics } = await runRuleFixture({
    rule: noMutatingProps,
    files: {
      "app.vue": `<script setup lang="ts">
const props = defineProps<{ value: any; host: any }>()
function update() { ${target} }
</script>`,
    },
  });
  expect(diagnostics.map(({ severity, confidence }) => [severity, confidence])).toEqual([
    [severity, severity === "warn" ? "heuristic-medium" : "proven"],
  ]);
});

test("classifies decoded template targets without changing their source ranges", async () => {
  const handler = "host.count.value = host.count.value &lt; 10 ? 10 : 20";
  const model = "host.count[&quot;value&quot;]";
  const source = `<script setup lang="ts">
defineProps<{ host: any; value: any }>()
</script>
<template>
  <button @click="${handler}" />
  <input v-model="${model}" />
  <input v-model="value.value" />
</template>`;
  const { diagnostics } = await runRuleFixture({
    rule: noMutatingProps,
    files: { "app.vue": source },
  });
  expect(
    diagnostics.map(({ severity, confidence, range }) => [
      severity,
      confidence,
      range && source.slice(range.start, range.end),
    ]),
  ).toEqual([handler, model, "value.value"].map((target) => ["warn", "heuristic-medium", target]));
});

test("distinguishes selecting the value prop from writing through a destructured prop", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: noMutatingProps,
    files: {
      "alias.vue": `<script setup lang="ts">
const { value: host } = defineProps<{ value: { value: number } }>()
function update() { host.value++ }
</script>
<template><input v-model="host.value" /></template>`,
      "props.vue": `<script setup lang="ts">
const props = defineProps<{ value: number }>()
</script>
<template><input v-model="props[&quot;value&quot;]" /></template>`,
    },
  });
  expect(diagnostics.map(({ severity, confidence }) => [severity, confidence])).toEqual([
    ["warn", "heuristic-medium"],
    ["warn", "heuristic-medium"],
    ["error", "proven"],
  ]);
});
