import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noUnusedProps } from "../../../src/rule-packs/vue/rules/vue/no-unused-props.ts";

test("srcdev/nuxt-components app/components/05.forms/input-text/InputPasswordField.vue:51", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: noUnusedProps,
    files: {
      "app/components/InputPasswordField.vue": `<script setup lang="ts">
import InputTextField from './InputTextField.vue'
defineProps<{ type?: string; obsolete?: string }>()
const inputType = computed(() => showPassword.value ? 'text' : 'password')
</script>
<template><InputTextField :type="inputType" /></template>`,
      "app/components/InputTextField.vue": `<script setup lang="ts">
defineProps<{ type?: string }>()
</script>
<template><input :type="type" /></template>`,
    },
  });
  expect(diagnostics.map(({ code, why }) => [code, why])).toEqual([
    ["VUE0037", expect.stringContaining('prop "obsolete"')],
  ]);
});

test("lissy93/dashy src/components/FormElements/TabItem.vue:11", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: noUnusedProps,
    files: {
      "src/components/FormElements/TabItem.vue": `<template><div class="tab-item"><slot /></div></template>
<script>
export default {
  name: 'TabItem',
  props: {
    name: { type: String, required: true },
    obsolete: String,
  },
}
</script>`,
      "src/components/FormElements/Tabs.vue": `<script>
import { h } from 'vue'
export default {
  computed: {
    navItems() {
      const defaultSlot = this.$slots.default
      if (!defaultSlot) return []
      const vnodes = defaultSlot()
      const items = []
      const push = (node) => {
        if (!node.props?.name) return
        items.push({ name: node.props.name, vnode: { render: () => h(node) } })
      }
      vnodes.forEach((vnode) => {
        if (vnode.type === Symbol.for('v-fgt') && Array.isArray(vnode.children)) {
          vnode.children.forEach(push)
          return
        }
        push(vnode)
      })
      return items
    },
  },
}
</script>
<template><div>{{ navItems.length }}</div></template>`,
      "src/components/Configuration/ConfigContainer.vue": `<script>
import Tabs from '@/components/FormElements/Tabs'
import TabItem from '@/components/FormElements/TabItem'
export default { components: { Tabs, TabItem } }
</script>
<template><Tabs><TabItem :name="$t('config.main-tab')" obsolete="unused" /></Tabs></template>`,
    },
  });
  expect(diagnostics.map(({ code, why }) => [code, why])).toEqual([
    ["VUE0037", expect.stringContaining('prop "name"')],
    ["VUE0037", expect.stringContaining('prop "obsolete"')],
  ]);
  const usedByTabs = diagnostics.find(({ why }) => why.includes('prop "name"'));
  expect(usedByTabs?.diagnostic.fix).toContain(
    "check whether a component reads it from a slot VNode",
  );
});

test.each([
  ['<Child v-model.trim="value" />', "modelValue", "modelModifiers", []],
  ['<Child v-model:checked-state.trim="value" />', "checkedState", "checkedStateModifiers", []],
  ['<Child v-model="value" />', "modelValue", "modelModifiers", ["modelModifiers"]],
  [
    '<Child v-model:[key].trim="value" />',
    "modelValue",
    "modelModifiers",
    ["modelValue", "modelModifiers"],
  ],
  [
    '<input v-model.trim="value" />',
    "modelValue",
    "modelModifiers",
    ["modelValue", "modelModifiers"],
  ],
])("accounts for generated root props in %s", async (template, model, modifiers, unused) => {
  const { diagnostics } = await runRuleFixture({
    rule: noUnusedProps,
    files: {
      "src/Wrapper.vue": `<script setup lang="ts">
import { ref } from 'vue'
defineProps<{ ${model}?: string; ${modifiers}?: string; obsolete?: string }>()
const value = ref('')
const key = 'dynamicModel'
</script>
<template>${template}</template>`,
    },
  });
  const reported = diagnostics.map(({ why }) => why);
  const expected = ["obsolete", ...unused];
  expect(reported).toHaveLength(expected.length);
  for (const prop of expected) {
    expect(reported).toContainEqual(expect.stringContaining(`prop "${prop}"`));
  }
});

test.each(["Teleport", "teleport", "Suspense", "suspense"])(
  "reports an unread prop bound on a non-inheriting %s root",
  async (tag) => {
    const { diagnostics } = await runRuleFixture({
      rule: noUnusedProps,
      files: {
        "src/Wrapper.vue": `<script setup lang="ts">
defineProps<{ to?: string }>()
</script>
<template><${tag} to="#fixed"><p /></${tag}></template>`,
      },
    });
    expect(diagnostics.map(({ code, why }) => [code, why])).toEqual([
      ["VUE0037", expect.stringContaining('prop "to"')],
    ]);
  },
);

test("vite-hub/vitehub packages/docs/runtime/app/components/DocsCodePre.vue:8", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: noUnusedProps,
    files: {
      "packages/docs/runtime/app/components/DocsCodePre.vue": `<script setup lang="ts">
const props = defineProps<{
  code?: string
  language?: string | null
  highlights?: number[]
  class?: string | null
}>()
const code = () => props.code ?? ""
</script>

<template>
  <div>
    <pre :class="[language && \`language-\${language}\`, $props.class]"><slot /></pre>
  </div>
</template>`,
    },
  });
  expect(diagnostics.map(({ why }) => why)).toEqual([expect.stringContaining('prop "highlights"')]);
});

test.each([
  ["an array of objects", "{ id: string }[]"],
  ["a generic array of objects", "Array<{ id: string }>"],
  ["an array of arrays", "string[][]"],
  ["a record", "Record<string, number>"],
])(
  "keeps an unread prop typed as %s, which renders [object Object] off the root",
  async (_, type) => {
    const { diagnostics } = await runRuleFixture({
      rule: noUnusedProps,
      files: {
        "src/Card.vue": `<script setup lang="ts">
defineProps<{ label: string; items?: ${type} }>()
</script>
<template><div>{{ label }}</div></template>`,
      },
    });
    expect(diagnostics).toEqual([]);
  },
);

test.each([
  ["number[]", "number[]"],
  ["ReadonlyArray<string>", "ReadonlyArray<string>"],
  ["a union of literals", '("a" | "b")[]'],
])(
  "reports an unread prop typed as %s: it leaves a readable attribute, not [object Object]",
  async (_, type) => {
    const { diagnostics } = await runRuleFixture({
      rule: noUnusedProps,
      files: {
        "src/Card.vue": `<script setup lang="ts">
defineProps<{ label: string; items?: ${type} }>()
</script>
<template><div>{{ label }}</div></template>`,
      },
    });
    expect(diagnostics.map(({ why }) => why)).toEqual([expect.stringContaining('prop "items"')]);
  },
);
