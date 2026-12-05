import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { maxProps } from "../../../src/rule-packs/vue/rules/vue/max-props.ts";

const MAX_PROPS = "vue/component/max-props";

/** The prop count the report names, or null when the rule reports nothing. */
async function counted(source: string, limit = 1): Promise<number | null> {
  const result = await runProjectFixture({
    framework: "vue",
    rules: [maxProps],
    config: { rules: { [MAX_PROPS]: ["info", { maxProps: limit }] } },
    files: { "Comp.vue": `${source}\n<template><div /></template>` },
  });
  const message = result.diagnostics.find((diagnostic) => diagnostic.ruleId === MAX_PROPS)?.why;
  const count = message ? /declares (\d+) props/.exec(message)?.[1] : undefined;
  return count === undefined ? null : Number(count);
}

const setup = (body: string, lang = "ts") => `<script setup lang="${lang}">\n${body}\n</script>`;
const options = (body: string, lang = "ts") => `<script lang="${lang}">\n${body}\n</script>`;

// Shapes of the macro call and the options object that the count is read from.
test.each([
  ["a type literal", setup("defineProps<{ a: 1; b: 2 }>()"), 2],
  ["a runtime array", setup("defineProps(['a', 'b'])"), 2],
  ["a runtime object", setup("defineProps({ a: String, b: Number })"), 2],
  ["a runtime array with a spread", setup("defineProps([...names])"), null],
  ["a runtime object with a spread", setup("defineProps({ ...shared, a: String })"), null],
  [
    "a runtime object with a computed key",
    setup("defineProps({ [key]: String, a: String })"),
    null,
  ],
  ["a bound result", setup("const props = defineProps<{ a: 1; b: 2 }>()"), 2],
  ["a wrapped call", setup("const props = defineProps<{ a: 1; b: 2 }>() as Readonly<unknown>"), 2],
  ["a non-null call", setup("const props = defineProps<{ a: 1; b: 2 }>()!"), 2],
  [
    "withDefaults",
    setup("const props = withDefaults(defineProps<{ a?: 1; b?: 2 }>(), { a: 1 })"),
    2,
  ],
  [
    "withDefaults around a wrapped call",
    setup("const props = withDefaults(defineProps<{ a?: 1; b?: 2 }>() as any, { a: 1 })"),
    null,
  ],
  ["a call that is not at the top", setup("function f() { defineProps<{ a: 1; b: 2 }>() }"), null],
  ["no macro", setup("const a = 1"), null],
  ["a destructure", setup("const { a, b } = defineProps<{ a: 1; b: 2 }>()"), 2],
  ["a kebab-cased key", setup("defineProps<{ 'a-b': 1; aB: 2; c: 3 }>()"), 2],
  [
    "a model with the default name",
    setup("defineProps<{ a: 1 }>()\nconst m = defineModel<string>()"),
    2,
  ],
  [
    "a model with a string name",
    setup("defineProps<{ a: 1 }>()\nconst m = defineModel<string>('open')"),
    2,
  ],
  [
    "a model with a template name",
    setup("defineProps<{ a: 1 }>()\nconst m = defineModel<string>(`open`)"),
    2,
  ],
  [
    "a model with a computed name",
    setup("defineProps<{ a: 1 }>()\nconst m = defineModel<string>(`open${x}`)"),
    2,
  ],
  [
    "a model with a wrapped name",
    setup("defineProps<{ a: 1 }>()\nconst m = defineModel<string>('open' as const)"),
    2,
  ],
  [
    "props and two models",
    setup("defineProps<{ a: 1 }>()\nconst m1 = defineModel('x')\nconst m2 = defineModel('y')"),
    3,
  ],
  [
    "a model beside a partial runtime declaration",
    setup("defineProps({ ...shared })\nconst m = defineModel()"),
    null,
  ],
  ["a model alone", setup("defineModel('a')\ndefineModel('b')"), 2],
  ["an ignored type", setup("defineProps<{ /* @vue-ignore */ a: 1; b: 2 }>()"), null],
  ["an unresolved type", setup("defineProps<Missing>()"), null],
  [
    "an interface with an extended one",
    setup("interface A { a: 1 }\ninterface B extends A { b: 2 }\ndefineProps<B>()"),
    2,
  ],
  ["an options array", options("export default { props: ['a', 'b'] }"), 2],
  ["an options object", options("export default { props: { a: String, b: Number } }"), 2],
  ["an options string key", options("export default { 'props': ['a', 'b'] }"), 2],
  ["an options computed key", options("export default { ['props']: ['a', 'b'] }"), null],
  ["an options spread", options("export default { props: { ...shared, a: String } }"), null],
  ["an options computed prop", options("export default { props: { [key]: String } }"), null],
  ["an options non-string entry", options("export default { props: ['a', b] }"), null],
  ["an options empty array", options("export default { props: [] }"), null],
  ["an options reference", options("export default { props }"), null],
  ["an options method", options("export default { props() { return 1 } }"), null],
  ["defineComponent", options("export default defineComponent({ props: ['a', 'b'] })"), 2],
  ["defineNuxtComponent", options("export default defineNuxtComponent({ props: ['a', 'b'] })"), 2],
  ["another wrapper", options("export default other({ props: ['a', 'b'] })"), null],
  ["a wrapped export", options("export default { props: ['a', 'b'] } as Component"), null],
  ["no default export", options("export const a = { props: ['a', 'b'] }"), null],
  ["plain JavaScript", options("export default { props: ['a', 'b'] }", "js"), 2],
  ["JSX", options("export default { props: ['a', 'b'], render: () => <div /> }", "jsx"), 2],
  ["a script that does not parse", options("export default {"), null],
])("%s", async (_label, source, expected) => {
  expect(await counted(source)).toBe(expected);
});

// Zero, a fraction and a negative are not thresholds, so the default of 12 applies.
test.each([0, 1.5, -1])("an invalid maxProps option of %s falls back to 12", async (limit) => {
  expect(await counted(setup("defineProps<{ a: 1; b: 2 }>()"), limit)).toBeNull();
});
