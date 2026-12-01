import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { preferNuxtImg } from "../../../src/rule-packs/nuxt/rules/nuxt-image.ts";

const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';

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
      "public/assets/figure.svg": svg,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([5]);
});

test("distinguishes bundled files from public URLs in a Nuxt Vite project", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferNuxtImg],
    files: {
      "nuxt.config.ts": `import { fileURLToPath } from 'node:url';
export default defineNuxtConfig({ alias: { '@brand': fileURLToPath(new URL('./branding', import.meta.url)) } });`,
      "app/assets/logo.svg": svg,
      "app/assets/collision.svg": svg,
      "public/assets/collision.svg": svg,
      "public/assets/figure.svg": svg,
      "shared/images/logo.svg": svg,
      "branding/logo.svg": svg,
      "app/components/Images.vue": `<template>
  <img src="/assets/logo.svg" alt="" />
  <img src="/assets/collision.svg?v=1#icon" alt="" />
  <img src="~assets/logo.svg" alt="" />
  <img src="#shared/images/logo.svg" alt="" />
  <img src="@brand/logo.svg" alt="" />
  <img src="/assets/figure.svg" alt="" />
  <img src="/assets/missing.svg" alt="" />
  <img :src="imageUrl" alt="" />
</template>`,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([7, 8, 9]);
});

test("reports the public URL when Vue asset transforms are disabled", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferNuxtImg],
    files: {
      "nuxt.config.ts": `export default defineNuxtConfig({
  vite: { vue: { template: { transformAssetUrls: false } } },
});`,
      "app/assets/collision.svg": svg,
      "public/assets/collision.svg": svg,
      "public/assets/figure.svg": svg,
      "app/components/Images.vue": `<template>
  <img src="/assets/collision.svg" alt="" />
  <img src="/assets/figure.svg" alt="" />
</template>`,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([2, 3]);
});
