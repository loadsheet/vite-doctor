import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noMutatingProps } from "../../../src/rule-packs/vue/rules/vue/no-mutating-props.ts";

async function severities(sfc: string) {
  const { diagnostics } = await runRuleFixture({
    rule: noMutatingProps,
    files: { "app/components/Card.vue": sfc },
  });
  return diagnostics.map(({ severity }) => severity);
}

const props = `const { user, model, items, value } = defineProps<{ user: { name: string }; model: { value: number }; items: number[]; value: { a: number } }>()`;

test.each([
  ["assignment through a ref value", `user.value = 1`],
  ["update through a ref value", `user.value++`],
  ["delete through a ref value", `delete user.value.name`],
  ["non-null wrapped receiver", `user!.value.name = 'x'`],
  ["as wrapped receiver", `(user as any).value.name = 'x'`],
  ["satisfies wrapped receiver", `(user satisfies object).value.name = 'x'`],
  ["string-keyed value", `user['value'].name = 'x'`],
  ["template-keyed value", "user[`value`].name = 'x'"],
  ["private value", `user.#value = 1`],
  ["Object.assign receiver", `Object.assign(user.value, { a: 1 })`],
  ["Object.assign with no argument", `Object.assign()`],
  ["Object.assign with a spread", `Object.assign(...items)`],
  ["computed Object.assign", `Object[assign](user.value, {})`],
  ["array push through a ref value", `user.value.items.push(1)`],
  ["plain property mutation", `user.name = 'x'`],
  ["optional chain receiver", `user?.name.first.push(1)`],
  ["computed key", `user[key].value = 1`],
  ["prop named value", `value.a = 1`],
  ["prop named value, replaced", `value.value = 1`],
  ["prop named value, updated", `value.a++`],
  ["call on a function result", `items.map(String).value = 1`],
  ["not a mutation", `console.log(user.value)`],
])("script: %s", async (_label, statement) => {
  const script = `<script setup lang="ts">\n${props}\nfunction run(key: string) {\n  ${statement}\n}\n</script>`;
  expect(await severities(script)).toMatchSnapshot();
});

test.each([
  ["v-model on a ref value", `<input v-model="user.value" />`],
  ["v-model on a plain property", `<input v-model="user.name" />`],
  ["handler assignment", `<button @click="model.value = 2" />`],
  ["handler update", `<button @click="model.value++" />`],
  ["handler call", `<button @click="Object.assign(model.value, {})" />`],
  ["handler non-null", `<button @click="model!.value = 2" />`],
  ["handler as", `<button @click="(model as any).value = 2" />`],
  ["handler on a value prop", `<button @click="value.a = 2" />`],
  ["handler on value.value", `<button @click="value.value = 2" />`],
  ["v-model on a value prop", `<input v-model="value.a" />`],
  ["v-model on a bare value", `<input v-model="value" />`],
  ["v-for scope value", `<input v-for="value in items" v-model="value.a" />`],
])("template: %s", async (_label, template) => {
  const sfc = `<script setup lang="ts">\n${props}\n</script>\n<template>\n  ${template}\n</template>`;
  expect(await severities(sfc)).toMatchSnapshot();
});
