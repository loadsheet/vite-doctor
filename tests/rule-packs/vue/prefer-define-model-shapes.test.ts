import { expect, test } from "vite-plus/test";
import { runVueSfcRuleFixture } from "../../rule-fixtures.ts";
import { preferDefineModel } from "../../../src/rule-packs/vue/rules/vue/prefer-define-model.ts";

const MODEL = `const props = defineProps({ modelValue: String })
const emit = defineEmits(['update:modelValue'])`;

async function suggestions(script: string) {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup>\n${script}\n</script>`,
  );
  return result.diagnostics.map((item) => item.suggestion);
}

test.each([
  ["a namespace member", "vueuse.useVModel(props, 'modelValue', emit, { defaultValue: 1 })", []],
  [
    "a string-keyed member",
    "vueuse['useVModel'](props, 'modelValue', emit, { defaultValue: 1 })",
    [],
  ],
  [
    "a template-keyed member",
    "vueuse[`useVModel`](props, 'modelValue', emit, { defaultValue: 1 })",
    [],
  ],
  [
    "a number-keyed member",
    "vueuse[0](props, 'modelValue', emit, { defaultValue: 1 })",
    ["Use defineModel({ type: String })."],
  ],
  [
    "an identifier-keyed member",
    "vueuse[name](props, 'modelValue', emit, { defaultValue: 1 })",
    ["Use defineModel({ type: String })."],
  ],
  [
    "a parenthesised callee",
    "(vueuse.useVModel)(props, 'modelValue', emit, { defaultValue: 1 })",
    ["Use defineModel({ type: String })."],
  ],
  ["an optional call", "vueuse.useVModel?.(props, 'modelValue', emit, { defaultValue: 1 })", []],
  ["a spread argument", "vueuse.useVModel(...args)", []],
  ["no arguments", "vueuse.useVModel()", ["Use defineModel({ type: String })."]],
])("VUE0014 reads a useVModel seed through %s", async (_, call, expected) => {
  const result = await suggestions(
    `import * as vueuse from '@vueuse/core'\nconst name = 'useVModel'\nconst args = []\n${MODEL}\n${call}`,
  );
  expect(result).toEqual(expected);
});

test.each([
  [
    "an `as const` model key",
    "useVModel(props, 'modelValue' as const, emit, { defaultValue: 1 })",
    [],
  ],
  ["a template literal model key", "useVModel(props, `modelValue`, emit, { defaultValue: 1 })", []],
  [
    "`satisfies` options",
    "useVModel(props, 'modelValue', emit, { defaultValue: 1 } satisfies object)",
    [],
  ],
  ["a computed option key", "useVModel(props, 'modelValue', emit, { ['passive']: true })", []],
  ["a spread option", "useVModel(props, 'modelValue', emit, { ...options })", []],
])("VUE0014 reads %s", async (_, call, expected) => {
  const result = await suggestions(
    `import { useVModel } from '@vueuse/core'\nconst options = {}\n${MODEL}\n${call}`,
  );
  expect(result).toEqual(expected);
});

test.each([
  [
    "`as const` emits",
    "defineProps(['modelValue'])\ndefineEmits(['update:modelValue'] as const)",
    [],
  ],
  ["template literal emits", "defineProps(['modelValue'])\ndefineEmits([`update:modelValue`])", []],
  [
    "spread emits",
    "defineProps(['modelValue'])\ndefineEmits([...events, 'update:modelValue'])",
    ["Use defineModel()."],
  ],
  [
    "null emits object",
    "defineProps(['modelValue'])\ndefineEmits({ 'update:modelValue': null })",
    ["Use defineModel()."],
  ],
  [
    "computed prop keys",
    "defineProps({ ['modelValue']: String })\ndefineEmits(['update:modelValue'])",
    ["Use defineModel({ type: String })."],
  ],
  [
    "a quoted model name",
    `defineProps({ ["display'name"]: String })\ndefineEmits(["update:display'name"])`,
    ["Use defineModel('display\\'name', { type: String })."],
  ],
  [
    "a getter option",
    "defineProps({ modelValue: { type: String, get() {} } })\ndefineEmits(['update:modelValue'])",
    [],
  ],
  [
    "constructor arrays",
    "defineProps({ modelValue: [String, Number, null] })\ndefineEmits(['update:modelValue'])",
    [],
  ],
  [
    "a destructure default",
    "const { modelValue = 'a' } = defineProps({ modelValue: String })\ndefineEmits(['update:modelValue'])",
    [],
  ],
])("VUE0014 reads %s", async (_, script, expected) => {
  expect(await suggestions(`const events = []\n${script}`)).toEqual(expected);
});

test("VUE0014 does not move computed prop options into defineModel", async () => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script>function makeValidator() { return () => true }</script>
<script setup>
defineProps({ modelValue: { ['type']: String, validator: makeValidator() } })
defineEmits(['update:modelValue'])
</script>`,
  );
  expect(result.diagnostics).toEqual([]);
});

test("VUE0014 does not replace a VueUse ref with cloned deep updates", async () => {
  expect(
    await suggestions(`import { useVModel } from '@vueuse/core'
const props = defineProps({ modelValue: Object })
const emit = defineEmits(['update:modelValue'])
useVModel(props, 'modelValue', emit, { ['passive']: true, deep: true, clone: true })`),
  ).toEqual([]);
});

test.each([
  [
    "a call-signature emit",
    "defineProps<{ modelValue: string }>()\ndefineEmits<{ (e: 'update:modelValue', value: string): void }>()",
    ["Use defineModel<string>({ required: true })."],
  ],
  [
    "a function-type emit",
    "defineProps<{ modelValue: string }>()\ndefineEmits<(e: 'update:modelValue' | 'change') => void>()",
    ["Use defineModel<string>({ required: true })."],
  ],
  [
    "a rest-parameter emit",
    "defineProps<{ modelValue: string }>()\ndefineEmits<(...e: ['update:modelValue']) => void>()",
    [],
  ],
  [
    "withDefaults",
    "withDefaults(defineProps<{ modelValue?: string }>(), { modelValue: () => ('a', 'b') })\ndefineEmits<{ 'update:modelValue': [string] }>()",
    [],
  ],
  [
    "a getter default",
    "withDefaults(defineProps<{ modelValue?: string }>(), { get modelValue() { return 'a' } })\ndefineEmits<{ 'update:modelValue': [string] }>()",
    [],
  ],
  [
    "a computed template default Vue cannot resolve",
    "withDefaults(defineProps<{value?: string}>(), {[`value`]: 'abc'})\ndefineEmits(['update:value'])",
    [],
  ],
  [
    "a computed string default Vue resolves",
    "withDefaults(defineProps<{value?: string}>(), {['value']: 'abc'})\ndefineEmits(['update:value'])",
    ["Use defineModel<string>('value', { default: 'abc' })."],
  ],
])("VUE0014 reads %s", async (_, script, expected) => {
  const result = await runVueSfcRuleFixture(
    preferDefineModel,
    `<script setup lang="ts">\n${script}\n</script>`,
  );
  expect(result.diagnostics.map((item) => item.suggestion)).toEqual(expected);
});
