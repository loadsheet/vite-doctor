import { expect, test } from "vite-plus/test";
import { htmlButtonHasType } from "../../../src/rule-packs/vue/rules/vue/html-button-has-type.ts";
import { runVueSfcRuleFixture } from "../../rule-fixtures.ts";

test("wolfstar-project/wolfstar.rocks app/components/discord/chat-message-composer.vue:80,88", async () => {
  const { diagnostics } = await runVueSfcRuleFixture(
    htmlButtonHasType,
    `<script setup>
import { computed } from 'vue'
const DECORATION = { "type": "button" }
const appsButton = computed(() => ({ "type": "button" }))
</script>
<template>
  <button v-bind="DECORATION" />
  <button v-bind="appsButton" :class="inFieldButton" />
  <button :class="inFieldButton" />
</template>`,
  );
  expect(diagnostics.map(({ code, range }) => [code, range?.line])).toEqual([["VUE0022", 9]]);
});

test("reports when an inline object binding cannot supply type", async () => {
  const { diagnostics } = await runVueSfcRuleFixture(
    htmlButtonHasType,
    `<template>
  <form>
    <button v-bind="{ class: 'secondary' }">Cancel</button>
    <button v-bind="{ ['class']: buttonClass }" />
    <button v-bind="{}" />
    <button v-bind="{ type: 'button' }" />
    <button v-bind="{ '^TYPE': 'button' }" />
    <button v-bind="{ [\`type\`]: 'button' }" />
    <button v-bind="{ [key]: value }" />
    <button v-bind="{ ...attrs, class: 'secondary' }" />
    <button v-bind="{ class: 'secondary' }" :type="buttonType" />
    <button v-bind="{ __proto__: attrs }" />
  </form>
</template>`,
  );
  expect(diagnostics.map(({ code, range }) => [code, range?.line])).toEqual([
    ["VUE0022", 3],
    ["VUE0022", 4],
    ["VUE0022", 5],
  ]);
});

test("names number, string and template keys of an inline object binding", async () => {
  const { diagnostics } = await runVueSfcRuleFixture(
    htmlButtonHasType,
    `<template>
  <form>
    <button v-bind="{ 1: value }" />
    <button v-bind="{ [1]: value }" />
    <button v-bind="{ ['type']: value }" />
    <button v-bind="{ [\`\${key}\`]: value }" />
    <button v-bind="{ type }" />
    <button v-bind="{ [type]: value }" />
  </form>
</template>`,
  );
  expect(diagnostics.map(({ code, range }) => [code, range?.line])).toEqual([
    ["VUE0022", 3],
    ["VUE0022", 4],
  ]);
});
