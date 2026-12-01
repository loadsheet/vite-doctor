import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { preferNuxtImg, requireImageAlt } from "../../../src/rule-packs/nuxt/rules/nuxt-image.ts";

test("nuxt/nuxt.com app/components/OgImage/Templates.takumi.vue:72 and Nuxter.takumi.vue:46 render to PNG", async () => {
  const preview = `<template><img v-if="image" :src="image" alt="" :style="{ position: 'absolute', left: 0, top: 0, width: 771, height: 433.6875 }"></template>`;
  const avatar =
    '<template><img :src="`https://avatars.githubusercontent.com/u/${nuxter.githubId}?s=256`" class="size-[176px] rounded-full" width="176" height="176"></template>';
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    dependencies: { "nuxt-og-image": "^6.0.0" },
    rules: [preferNuxtImg, requireImageAlt],
    files: {
      "app/components/OgImage/Templates.takumi.vue": preview,
      "app/components/OgImage/Nuxter.takumi.vue": avatar,
      "app/components/Custom.satori.vue": preview,
      "app/components/Avatar.vue": avatar,
    },
  });
  expect(diagnostics.map(({ code, file }) => [code, file.split("/").pop()])).toEqual([
    ["NUXT0006", "Avatar.vue"],
    ["NUXT0009", "Avatar.vue"],
  ]);
});
