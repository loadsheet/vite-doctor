import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { runVueSfcRuleFixture } from "../../rule-fixtures.ts";
import { preferDefineModel } from "../../../src/rule-packs/vue/rules/vue/prefer-define-model.ts";
import { preferPropsDestructureDefaults } from "../../../src/rule-packs/vue/rules/vue/prefer-props-destructure-defaults.ts";
import { preferTypeProps } from "../../../src/rule-packs/vue/rules/vue/prefer-type-props.ts";
import { preferUseTemplateRef } from "../../../src/rule-packs/vue/rules/vue/prefer-use-template-ref.ts";

test("tranxuanthang/lrcget src/components/common/CheckboxButton.vue:30 keeps the prop options in the defineModel() fix", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup>
defineProps({
  modelValue: {
    type: Boolean,
    required: true,
  },
  name: {
    type: String,
    required: true,
  },
})

defineEmits(['update:modelValue'])
</script>`,
  );

  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    `Use defineModel({
    type: Boolean,
    required: true,
  }).`,
  ]);
});

test("VUE0014 preserves comments and multiline defaults in runtime options", async () => {
  const options =
    "{\n  type: String, // keep the required flag below\n  required: true,\n  default: `two\n  lines`,\n}";
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup>
defineProps({ title: ${options} })
defineEmits(['update:title'])
</script>`,
  );
  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    `Use defineModel('title', ${options}).`,
  ]);
});

test("VUE0014 skips unknown runtime options but keeps constructor arrays", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup>
import { titleOptions, Boolean } from './props'
defineProps({ title: titleOptions, modelValue: Boolean, count: [Number, String] })
defineEmits(['update:title', 'update:modelValue', 'update:count'])
</script>`,
  );
  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    "Use defineModel('count', { type: [Number, String] }).",
  ]);
});

test("VUE0014 skips validated events but still reports explicitly unvalidated events", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup>
defineProps({ title: String, count: Number })
defineEmits({ 'update:title': v => v.length > 0, 'update:count': null })
</script>`,
  );
  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    "Use defineModel('count', { type: Number }).",
  ]);
});

test("VUE0014 preserves requiredness and multiline withDefaults values together", async () => {
  const defaultValue = "`two\n  lines`";
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">
withDefaults(defineProps<{ title: string }>(), { title: ${defaultValue} })
defineEmits<{ 'update:title': [value: string] }>()
</script>`,
  );
  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    `Use defineModel<string>('title', { required: true, default: ${defaultValue} }).`,
  ]);
});

test.each([
  "const { modelValue: value = [] } = defineProps<{ modelValue?: string[] }>()",
  "withDefaults(defineProps<{ modelValue?: string[] }>(), defaults)",
  "withDefaults(defineProps<{ modelValue?: string[] }>(), { ...defaults })",
  "withDefaults(defineProps<{ modelValue?: string[] }>(), { ['modelValue']: () => [] })",
])("VUE0014 skips defaults it cannot safely migrate: %s", async (declaration) => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">
import { defaults } from './props'
${declaration}
defineEmits<{ 'update:modelValue': [value: string[]] }>()
</script>`,
  );
  expect(result.diagnostics).toEqual([]);
});

test("VUE0014 keeps constructor shorthand and names the model in its fix", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup>
defineProps({ modelValue: Boolean, title: { type: String, required: true }, tags: Array })
defineEmits(['update:modelValue', 'update:title', 'update:tags'])
</script>`,
  );

  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    "Use defineModel({ type: Boolean }).",
    "Use defineModel('title', { type: String, required: true }).",
    "Use defineModel('tags', { type: Array }).",
  ]);
});

test("VUE0014 suggests a bare defineModel() for array props", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup>
defineProps(['modelValue'])
defineEmits(['update:modelValue'])
</script>`,
  );

  expect(result.diagnostics.map((item) => item.suggestion)).toEqual(["Use defineModel()."]);
});

test("ventic/ventic app/components/PlayerSlider.vue:6 reports a type-only modelValue", async () => {
  const source = `<script lang="ts" setup>
const props = withDefaults(defineProps<{
  modelValue: number
  max?: number
  buffered?: number
}>(), { max: 100, buffered: 0 })

const emit = defineEmits<{
  /** Live, every frame of a drag. */
  'update:modelValue': [value: number]
  seek: [value: number]
}>()
</script>`;
  const result = await runVueSfcRuleFixture(preferDefineModel, source);

  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    "Use defineModel<number>({ required: true }).",
  ]);
  const range = result.diagnostics[0]!.range!;
  expect(source.slice(range.start, range.end)).toBe("modelValue: number");
});

test("VUE0014 reads type-only props from local interfaces and call-signature emits", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">
interface Props {
  open?: boolean
  title: string
}
defineProps<Props>()
const emit = defineEmits<{
  (event: 'update:open', value: boolean): void
  (event: 'update:title' | 'close', value: string): void
}>()
</script>`,
  );

  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    "Use defineModel<boolean>('open').",
    "Use defineModel<string>('title', { required: true }).",
  ]);
});

test('VUE0015 reads <script lang="ts" setup>', async () => {
  const result = await runVueSfcRuleFixture(
    preferPropsDestructureDefaults,
    `<script lang="ts" setup>
const props = withDefaults(defineProps<{ label?: string }>(), { label: 'Name' })
</script>`,
  );
  expect(result.diagnostics).toHaveLength(1);
});

test("linkcraftstudio/feedlog app/components/shared/FilterChip.vue:12 keeps a withDefaults default in the advice", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">
const props = withDefaults(defineProps<{
  op: string
  values?: string[]
  searchable?: boolean
}>(), {
  values: () => [],
  searchable: false,
})
const emit = defineEmits<{
  'update:op': [value: string]
  'update:values': [value: string[]]
}>()
</script>`,
  );

  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    "Use defineModel<string>('op', { required: true }).",
    "Use defineModel<string[]>('values', { default: () => [] }).",
  ]);
});

test("VUE0014 skips a type-only modelValue with a withDefaults default", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">
withDefaults(defineProps<{ modelValue?: number }>(), { modelValue: 0 })
defineEmits<{ 'update:modelValue': [value: number] }>()
</script>`,
  );

  expect(result.diagnostics).toEqual([]);
});

test("Nagell/portfolio-nuxt app/components/ui/tooltip/TooltipContent.vue:20 skips withDefaults when the props object is forwarded", async () => {
  const result = await runVueSfcRuleFixture(
    preferPropsDestructureDefaults,
    `<template>
  <TooltipContent v-bind="{ ...forwarded, ...$attrs }" :class="props.class"><slot /></TooltipContent>
</template>

<script setup lang="ts">
import { TooltipContent, type TooltipContentEmits, type TooltipContentProps, useForwardPropsEmits } from 'reka-ui'
import { type HTMLAttributes, computed } from 'vue'

const props = withDefaults(defineProps<TooltipContentProps & { class?: HTMLAttributes['class'] }>(), {
  sideOffset: 4,
})

const emits = defineEmits<TooltipContentEmits>()

const delegatedProps = computed(() => {
  const { class: _, ...delegated } = props

  return delegated
})

const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>`,
  );

  expect(result.diagnostics).toEqual([]);
});

test.each([
  ["a spread in script", "const copy = { ...props }"],
  ["a call argument", "useForwardProps(props)"],
  ["an alias", "const all = props"],
])("VUE0015 skips props forwarded through %s", async (_, use) => {
  const result = await runVueSfcRuleFixture(
    preferPropsDestructureDefaults,
    `<script setup lang="ts">
const props = withDefaults(defineProps<{ label?: string }>(), { label: 'Name' })
${use}
</script>`,
  );
  expect(result.diagnostics).toEqual([]);
});

test.each([
  ['<Child v-bind="props" />'],
  ['<Child v-bind="$props" />'],
  ['<Child v-bind="{ ...props, extra: 1 }" />'],
])("VUE0015 skips props forwarded from the template: %s", async (template) => {
  const result = await runVueSfcRuleFixture(
    preferPropsDestructureDefaults,
    `<template>${template}</template>
<script setup lang="ts">
const props = withDefaults(defineProps<{ label?: string }>(), { label: 'Name' })
</script>`,
  );
  expect(result.diagnostics).toEqual([]);
});

test("VUE0015 still reports props read by property", async () => {
  const result = await runVueSfcRuleFixture(
    preferPropsDestructureDefaults,
    `<template><p :title="props.label">{{ label }}</p></template>
<script setup lang="ts">
const props = withDefaults(defineProps<{ label?: string }>(), { label: 'Name' })
const upper = computed(() => props.label.toUpperCase())
const label = toRef(props, 'label')
</script>`,
  );
  expect(result.diagnostics.map((item) => item.ruleId)).toEqual([
    "vue/style/prefer-props-destructure-defaults",
  ]);
});

test.each([
  '<p v-for="(value, key) in props" :key="key">{{ value }}</p>',
  "<button @click=\"send(props); send('done')\" />",
  "<p>{{ JSON.stringify(props) }}</p>",
  "<p>{{ JSON.stringify($props) }}</p>",
  '<p :[keyFor(props)]="label" />',
])("VUE0015 keeps props when the template uses the whole object: %s", async (template) => {
  const result = await runVueSfcRuleFixture(
    preferPropsDestructureDefaults,
    `<template>${template}</template>
<script setup lang="ts">
const props = withDefaults(defineProps<{ label?: string }>(), { label: 'Name' })
</script>`,
  );
  expect(result.diagnostics).toEqual([]);
});

test("VUE0015 reports when a template loop alias shadows the props binding", async () => {
  const result = await runVueSfcRuleFixture(
    preferPropsDestructureDefaults,
    `<template><p v-for="props in props.labels">{{ JSON.stringify(props) }}</p></template>
<script setup lang="ts">
const props = withDefaults(defineProps<{ labels?: string[] }>(), { labels: () => [] })
</script>`,
  );
  expect(result.diagnostics).toHaveLength(1);
});

test("nuxt-themes/typography components/global/ProseImg.vue:5 keeps runtime defaults in the VUE0016 fix", async () => {
  const result = await runVueSfcRuleFixture(
    preferTypeProps,
    `<script setup lang="ts">
const props = defineProps({
  src: {
    type: String,
    default: ''
  },
  alt: {
    type: String,
    default: ''
  },
})
</script>`,
  );

  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    "Use defineProps<Props>() and keep the defaults for src and alt with withDefaults().",
  ]);
});

test("VUE0016 recommends withDefaults on Vue 3.4", async () => {
  const result = await runProjectFixture({
    framework: "vue",
    dependencies: { vue: "3.4.38" },
    rules: [preferTypeProps],
    files: {
      "app.vue": `<script setup lang="ts">
defineProps({ title: { type: String, default: 'Untitled' } })
</script>`,
    },
  });
  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    "Use defineProps<Props>() and keep the defaults for title with withDefaults().",
  ]);
});

test("VUE0016 keeps the plain fix when no prop has a default", async () => {
  const result = await runVueSfcRuleFixture(
    preferTypeProps,
    `<script setup lang="ts">
defineProps({ label: String, count: { type: Number, required: true } })
</script>`,
  );

  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    "Use defineProps<Props>() instead of a runtime props declaration.",
  ]);
});

test("CorentinTh/it-tools src/ui/c-input-text/c-input-text.vue:80 gets no useTemplateRef() advice on Vue 3.3", async () => {
  const source = `<template><input ref="inputRef"></template>
<script setup lang="ts">
const inputRef = ref()
</script>`;
  const vue33 = await runProjectFixture({
    framework: "vue",
    dependencies: { vue: "^3.3.4" },
    rules: [preferUseTemplateRef],
    files: { "app.vue": source },
  });
  const vue35 = await runProjectFixture({
    framework: "vue",
    dependencies: { vue: "^3.5.0" },
    rules: [preferUseTemplateRef],
    files: { "app.vue": source },
  });

  expect(vue33.diagnostics).toEqual([]);
  expect(vue35.diagnostics.map((item) => item.ruleId)).toEqual([
    "vue/template/prefer-use-template-ref",
  ]);
});

test("Nagell/portfolio-nuxt app/components/ui/input/Input.vue:15 skips a useVModel that starts from a sibling defaultValue prop", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">
import { useVModel } from '@vueuse/core'
import type { HTMLAttributes } from 'vue'

const props = defineProps<{
  defaultValue?: string | number
  modelValue?: string | number
  class?: HTMLAttributes['class']
}>()

const emits = defineEmits<{
  (e: 'update:modelValue', payload: string | number): void
}>()

const modelValue = useVModel(props, 'modelValue', emits, {
  passive: true,
  defaultValue: props.defaultValue,
})
</script>`,
  );

  expect(result.diagnostics).toEqual([]);
});

test("Nagell/portfolio-nuxt app/components/ui/sidebar/SidebarProvider.vue:24 skips a useVModel that falls back to defaultOpen", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">
import { useVModel } from '@vueuse/core'
import { type HTMLAttributes, type Ref } from 'vue'

const props = withDefaults(defineProps<{
  defaultOpen?: boolean
  open?: boolean
  class?: HTMLAttributes['class']
}>(), {
  defaultOpen: true,
  open: undefined,
})

const emits = defineEmits<{
  'update:open': [open: boolean]
}>()

const open = useVModel(props, 'open', emits, {
  defaultValue: props.defaultOpen ?? false,
  passive: (props.open === undefined) as false,
}) as Ref<boolean>
</script>`,
  );

  expect(result.diagnostics).toEqual([]);
});

test("VUE0014 skips every model a useVModels defaultValue covers and still reports a plain useVModel", async () => {
  const skipped = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">
import { useVModels } from '@vueuse/core'
const props = defineProps<{ modelValue?: string; seed?: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()
const { modelValue } = useVModels(props, emit, { passive: true, defaultValue: props.seed })
</script>`,
  );
  expect(skipped.diagnostics).toEqual([]);

  const reported = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">
import { useVModel } from '@vueuse/core'
const props = defineProps<{ modelValue?: string; title?: string; defaultTitle?: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: string]; 'update:title': [value: string] }>()
const value = useVModel(props, undefined, emit, { passive: true })
const title = useVModel(props, 'title', emit, { passive: true, defaultValue: props.defaultTitle })
</script>`,
  );
  expect(reported.diagnostics.map((item) => item.suggestion)).toEqual([
    "Use defineModel<string>().",
  ]);
});

test.each([
  [
    "named options",
    "import { useVModel } from '@vueuse/core'",
    "useVModel(props, 'open', emit, seed)",
  ],
  [
    "an aliased import",
    "import { useVModel as useModel } from '@vueuse/core'",
    "useModel(props, 'open', emit, { defaultValue: props.defaultOpen })",
  ],
  [
    "spread options",
    "import { useVModel } from '@vueuse/core'",
    "useVModel(props, 'open', emit, { ...seed })",
  ],
  [
    "computed options",
    "import { useVModel } from '@vueuse/core'",
    "useVModel(props, 'open', emit, { ['defaultValue']: props.defaultOpen })",
  ],
  [
    "a namespace import",
    "import * as vueuse from '@vueuse/core'",
    "vueuse.useVModel(props, 'open', emit, seed)",
  ],
])("VUE0014 withholds only the affected model with %s", async (_, imports, call) => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">
${imports}
const props = defineProps<{ open?: boolean; defaultOpen?: boolean; title?: string }>()
const emit = defineEmits<{ 'update:open': [value: boolean]; 'update:title': [value: string] }>()
const seed = { defaultValue: props.defaultOpen }
const open = ${call}
</script>`,
  );

  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    "Use defineModel<string>('title').",
  ]);
});

test("VUE0014 withholds every model when an aliased useVModels receives unresolved options", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">
import { useVModels as models } from '@vueuse/core'
import { modelOptions } from './options'
const props = defineProps<{ open?: boolean; title?: string }>()
const emit = defineEmits<{ 'update:open': [value: boolean]; 'update:title': [value: string] }>()
const refs = models(props, emit, modelOptions)
</script>`,
  );

  expect(result.diagnostics).toEqual([]);
});

test("VUE0014 still reports seed-free aliases and ignores shadowed or unrelated imports", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">
import { useVModel as model } from '@vueuse/core'
import { useVModel } from './helpers'
const props = defineProps<{ open?: boolean }>()
const emit = defineEmits<{ 'update:open': [value: boolean] }>()
const open = model(props, 'open', emit)
const other = useVModel(props, 'open', emit, { defaultValue: false })
function demo(model: typeof useVModel) {
  return model(props, 'open', emit, { defaultValue: false })
}
</script>`,
  );

  expect(result.diagnostics.map((item) => item.suggestion)).toEqual([
    "Use defineModel<boolean>('open').",
  ]);
});
