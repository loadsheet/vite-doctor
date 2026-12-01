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
  expect(diagnostics[0]?.suggestion).toContain('alt=""');
});
