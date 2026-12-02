import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noUnpassedProps } from "../../../src/rule-packs/vue/rules/vue/no-unpassed-props.ts";

test("swingmx/webclient src/components/SettingsView/Components/SecretInput.vue:27", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: noUnpassedProps,
    files: {
      "src/components/SettingsView/Components/SecretInput.vue": `<script setup lang="ts">
import { computed } from 'vue'
const props = defineProps<{ text?: string; placeholder?: string; showHideButton?: boolean }>()
const showHideButton = computed(() => {
  if (props.showHideButton === undefined) return true
  return props.showHideButton
})
</script>
<template><input :placeholder="props.placeholder" /><button v-if="showHideButton" /></template>`,
      "src/components/SettingsView/Group.vue": `<script setup>
import SecretInput from './Components/SecretInput.vue'
</script>
<template><SecretInput text="value" /></template>`,
    },
  });
  expect(diagnostics).toHaveLength(2);
  expect(diagnostics.find(({ why }) => why.includes('"showHideButton"'))?.why).toContain(
    "renders with false",
  );
  expect(diagnostics.find(({ why }) => why.includes('"placeholder"'))?.why).toContain(
    "renders with undefined",
  );
});

test.each([
  {
    label: "yeonjulee1005/dewdew_v5 app/components/a/ThemeChange.client.vue:10-12",
    file: "app/components/a/ThemeChange.client.vue",
    props: "iconLeadClass?: string; buttonVariant?: string; ariaLabel?: string",
    explicit: "ThemeChange",
    auto: '<AThemeChange icon-lead-class="w-8 h-8" button-variant="ghost" :aria-label="label" />',
  },
  {
    label: "chaotic-art/app app/components/common/card/TokenCard.client.vue:12,13,18",
    file: "app/components/common/card/TokenCard.client.vue",
    props: "price?: string | null; currentOwner?: string | null; rarity?: string | null",
    explicit: "TokenCard",
    auto: '<TokenCard :price="nft.price" :current-owner="nft.currentOwner" :rarity="getRarity(nft)" />',
  },
  {
    label: "Nuxt strips stacked component suffixes",
    file: "app/components/Widget.client.global.vue",
    props: "label?: string",
    explicit: "Widget",
    auto: '<Widget label="value" />',
  },
  {
    label: "Nuxt strips stacked island suffixes",
    file: "app/components/Feature.server.island.vue",
    props: "label?: string",
    explicit: "Feature",
    auto: '<Feature label="value" />',
  },
])("$label", async ({ file, props, explicit, auto }) => {
  const { diagnostics } = await runRuleFixture({
    rule: noUnpassedProps,
    framework: "nuxt",
    files: {
      [file]: `<script setup lang="ts">defineProps<{ ${props} }>()</script>`,
      "app/components/ExplicitCaller.vue": `<script setup>
import ${explicit} from '../${file.replace("app/", "")}'
import ExplicitOnly from './ExplicitOnly.server.vue'
</script>
<template><${explicit} /><ExplicitOnly /></template>`,
      "app/components/AutoCaller.vue": `<template>${auto}</template>`,
      "app/components/ExplicitOnly.server.vue":
        '<script setup lang="ts">defineProps<{ label?: string }>()</script>',
    },
  });
  expect(diagnostics.map(({ code, why }) => [code, why])).toEqual([
    ["VUE0039", expect.stringContaining('No caller passes prop "label" to ExplicitOnly:')],
  ]);
});

test("uses Vue's absent value for runtime Boolean constructors and honors explicit defaults", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: noUnpassedProps,
    files: {
      "src/Toggle.vue": `<script setup lang="ts">
const props = defineProps({
  active: Boolean,
  highlighted: { type: [String, Boolean] },
  enabled: { type: Boolean, default: undefined },
})
</script>
<template><button /></template>`,
      "src/App.vue": `<script setup>
import Toggle from './Toggle.vue'
</script>
<template><Toggle /></template>`,
    },
  });
  const whyFor = (name: string) => diagnostics.find(({ why }) => why.includes(`"${name}"`))?.why;
  expect(whyFor("active")).toContain("renders with false");
  expect(whyFor("highlighted")).toContain("renders with false");
  expect(whyFor("enabled")).toContain("renders with its default value");
  expect(diagnostics.find(({ why }) => why.includes('"active"'))?.diagnostic.fix).toContain(
    "use false directly",
  );
});

test.each([
  [
    "an imported spread can supply a default",
    "",
    "import { defaults } from './defaults'; defineProps({ flag: { ...defaults, type: Boolean } })",
  ],
  [
    "an imported spread can override an explicit default",
    "",
    "import { defaults } from './defaults'; defineProps({ flag: { default: false, ...defaults } })",
  ],
  ["a script binding shadows Boolean", "const Boolean = String", "defineProps({ flag: Boolean })"],
  ["a member expression may be Boolean", "", "defineProps({ flag: globalThis.Boolean })"],
  [
    "an unresolved generic can infer Boolean",
    "",
    "type Identity<T> = T; defineProps<{ flag?: Identity<boolean> }>()",
  ],
  [
    "withDefaults can supply a default through a spread",
    "",
    "import { defaults } from './defaults'; withDefaults(defineProps<{ flag?: boolean }>(), { ...defaults })",
  ],
  [
    "an interface narrows an inherited prop",
    "",
    "interface Base { flag?: boolean | string }; interface Props extends Base { flag?: string }; defineProps<Props>()",
  ],
  [
    "an intersection combines overlapping props",
    "",
    "type Props = { flag?: boolean | string } & { flag?: string }; defineProps<Props>()",
  ],
])("keeps omission advice conditional when %s", async (_label, script, setup) => {
  const { diagnostics } = await runRuleFixture({
    rule: noUnpassedProps,
    files: {
      "src/Toggle.vue": `${script ? `<script lang="ts">${script}</script>` : ""}
<script setup lang="ts">${setup}</script>
<template><button /></template>`,
      "src/defaults.ts": "export const defaults = { default: true, flag: true }",
      "src/App.vue": `<script setup>
import Toggle from './Toggle.vue'
</script>
<template><Toggle /></template>`,
    },
  });
  expect(diagnostics).toHaveLength(1);
  const [diagnostic] = diagnostics;
  expect(diagnostic!.why).toContain('No caller passes prop "flag"');
  expect(diagnostic!.why).not.toContain("renders with");
  expect(diagnostic!.diagnostic.fix).toContain(
    'Verify how Toggle behaves when "flag" is omitted before removing it',
  );
});
