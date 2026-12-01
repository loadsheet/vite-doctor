import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { requireImageAlt } from "../../../src/rule-packs/nuxt/rules/nuxt-image.ts";

test("nuxt/movies app/components/StarsRate.vue:18 needs empty alt on the aria-hidden stars", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [requireImageAlt],
    files: {
      "app/components/StarsRate.vue": `<template>
  <div relative aspect="11/2" filter-hue-rotate-320deg>
    <img src="/stars.webp" absolute inset-0 aria-hidden="true">
    <img src="/stars-filled.webp" absolute inset-0 aria-hidden="true" :style="style">
  </div>
  <div aria-hidden="true"><span><img src="/hidden.png"></span></div>
  <img src="/presentation.png" role="presentation">
  <img src="/portrait.png">
  <div role="presentation"><img src="/informative.png"></div>
</template>`,
    },
  });
  expect(diagnostics.map(({ range, severity }) => [range?.line, severity])).toEqual([
    [3, "warn"],
    [4, "warn"],
    [6, "warn"],
    [7, "warn"],
    [8, "error"],
    [9, "error"],
  ]);
  expect(diagnostics[0]?.suggestion).toContain('alt=""');
});

test("nuxt/nuxt.com app/pages/deploy/index.vue:67 allows empty alt beside a visible label", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [requireImageAlt],
    files: {
      "app/pages/deploy/index.vue": `<template>
  <UCard :title="deployment.title">
    <template #leading>
      <NuxtImg v-if="deployment.logoSrc" :src="deployment.logoSrc" width="40" height="40" class="w-10 h-10" />
    </template>
  </UCard>
</template>`,
    },
  });
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]?.severity).toBe("error");
  expect(diagnostics[0]?.suggestion).toContain('alt=""');
});

test.each([
  ['<NuxtPicture src="/image.png" role="presentation" />', ["error"]],
  ['<nuxt-picture src="/image.png" role="none" />', ["error"]],
  ['<NuxtPicture src="/image.png" aria-hidden="true" />', ["warn"]],
  ['<NuxtImg src="/image.png" role="none" />', ["warn"]],
  ['<NuxtImg src="/image.png" aria-hidden="true" />', ["warn"]],
  [
    '<NuxtImg custom aria-hidden="true" src="/image.png" v-slot="{ src }"><img :src="src"></NuxtImg>',
    ["error", "error"],
  ],
  ['<NuxtImg :custom="custom" src="/image.png" role="presentation" />', ["error"]],
  [
    '<div aria-hidden="true"><Teleport to="body"><img src="/image.png"></Teleport></div>',
    ["error"],
  ],
  [
    '<div aria-hidden="true"><teleport to="body" disabled><img src="/image.png"></teleport></div>',
    ["warn"],
  ],
  [
    '<div aria-hidden="true"><Teleport to="body" :disabled="inline"><img src="/image.png"></Teleport></div>',
    ["error"],
  ],
  ['<Teleport to="body"><div aria-hidden="true"><img src="/image.png"></div></Teleport>', ["warn"]],
  [
    `<div aria-hidden="true" v-bind="{ 'aria-hidden': false }"><img src="/image.png"></div>`,
    ["error"],
  ],
  [
    `<div v-bind="{ 'aria-hidden': false }" aria-hidden="true"><img src="/image.png"></div>`,
    ["warn"],
  ],
  ['<img src="/image.png" aria-hidden="true" :[attribute]="false">', ["error"]],
  ['<img src="/image.png" :aria-hidden="false" aria-hidden="true">', ["error"]],
  [`<img src="/image.png" role="presentation" v-bind="{ role: 'img' }">`, ["error"]],
  ['<img src="/image.png" role="presentation" aria-live="polite">', ["error"]],
  ['<NuxtImg src="/image.png" role="presentation" :aria-label="label" />', ["error"]],
  ['<img src="/image.png" role="none" tabindex="0">', ["error"]],
  ['<img src="/image.png" role="none" aria-hidden="true" aria-live="polite">', ["warn"]],
])("classifies missing alt in %s", async (template, expected) => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [requireImageAlt],
    files: { "app/app.vue": `<template>${template}</template>` },
  });
  expect(diagnostics.map(({ severity }) => severity)).toEqual(expected);
  expect(
    diagnostics.map(({ suggestion }) => suggestion?.includes("Describe meaningful images")),
  ).toEqual(expected.map((severity) => severity === "error"));
});
