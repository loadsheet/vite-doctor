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
