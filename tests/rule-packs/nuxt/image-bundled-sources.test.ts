import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { preferNuxtImg } from "../../../src/rule-packs/nuxt/rules/nuxt-image.ts";

test("cgwire/website app/components/CarbonReport.vue:242 keeps Vite asset URL handling", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferNuxtImg],
    files: {
      "app/components/CarbonReport.vue": `<template>
  <img class="small-graph" src="~/assets/images/carbon-report/small-graph-with-plane-travels.png" :alt="graphAlt" v-show="locale === 'fr'" />
  <img src="@/assets/figure.svg" alt="" />
  <img src="../assets/figure.png" alt="" />
  <img src="/assets/figure.svg" alt="" />
</template>`,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([5]);
});
