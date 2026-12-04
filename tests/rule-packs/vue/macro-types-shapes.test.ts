import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../../src/core/testkit.ts";
import { requireExplicitEmits } from "../../../src/rule-packs/vue/rules/vue/require-explicit-emits/index.ts";

const RULE_ID = "vue/attrs/require-explicit-emits";

const project = createProjectFixture({ framework: "vue" });
afterAll(() => project.dispose());

async function reported(declarations: string, macro: string) {
  const source = `<script setup lang="ts">\n${declarations}\n${macro}\n</script>\n<template>\n  <button @click="$emit('click', 1)">x</button>\n</template>`;
  const result = await project.run({ rule: requireExplicitEmits, files: { "Comp.vue": source } });
  return result.diagnostics.filter((diagnostic) => diagnostic.ruleId === RULE_ID).length;
}

// Shapes of `defineEmits<...>()` type arguments that `typeMembers` and `localTypes` resolve.
// The `click` event is emitted by the template, so a declared `click` means no report.
test.each([
  ["an inline literal with the event", "", `defineEmits<{ click: [n: number] }>()`, 0],
  ["an inline literal without the event", "", `defineEmits<{ close: [] }>()`, 1],
  ["a quoted key", "", `defineEmits<{ 'click': [] }>()`, 0],
  ["a computed key", "const k = 'click'", `defineEmits<{ [k]: [] }>()`, 0],
  ["an exported interface", `export interface E { (e: 'click'): void }`, `defineEmits<E>()`, 0],
  ["a method signature", `interface E { click(n: number): void }`, `defineEmits<E>()`, 0],
  [
    "an interface that extends a local interface",
    `interface Base { (e: 'click'): void }\ninterface E extends Base { (e: 'close'): void }`,
    `defineEmits<E>()`,
    0,
  ],
  [
    "an interface that extends an unknown name",
    `interface E extends Missing { (e: 'close'): void }`,
    `defineEmits<E>()`,
    0,
  ],
  [
    "an interface that extends a generic reference",
    `interface Base<T> { (e: 'click'): T }\ninterface E extends Base<number> { (e: 'close'): void }`,
    `defineEmits<E>()`,
    0,
  ],
  ["a generic interface", `interface E<T> { (e: 'click'): T }`, `defineEmits<E<number>>()`, 0],
  [
    "an intersection of a literal and a local alias",
    `type Base = { (e: 'click'): void }`,
    `defineEmits<Base & { (e: 'close'): void }>()`,
    0,
  ],
  [
    "an intersection with an unresolved part",
    `type Base = { (e: 'click'): void }`,
    `defineEmits<Base & Missing>()`,
    0,
  ],
  ["a cyclic alias", `type A = B\ntype B = A`, `defineEmits<A>()`, 0],
  [
    "a qualified type name",
    `namespace N { export interface E { (e: 'close'): void } }`,
    `defineEmits<N.E>()`,
    0,
  ],
  ["a union of string literal events", "", `defineEmits<{ (e: 'close' | 'open'): void }>()`, 1],
  ["a union that includes the event", "", `defineEmits<{ (e: 'close' | 'click'): void }>()`, 0],
  ["a template literal event", "", "defineEmits<{ (e: `click`): void }>()", 0],
])("%s", async (_label, declarations, macro, expected) => {
  expect(await reported(declarations, macro)).toBe(expected);
});
