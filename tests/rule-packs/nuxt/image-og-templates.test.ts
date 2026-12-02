import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { preferNuxtImg, requireImageAlt } from "../../../src/rule-packs/nuxt/rules/nuxt-image.ts";

const image = '<template><img src="/example.png"></template>';
const rules = [preferNuxtImg, requireImageAlt];

test("nuxt/nuxt.com app/components/OgImage/Templates.takumi.vue:72 and Nuxter.takumi.vue:46 render to PNG", async () => {
  const preview = `<template><img v-if="image" :src="image" alt="" :style="{ position: 'absolute', left: 0, top: 0, width: 771, height: 433.6875 }"></template>`;
  const avatar =
    '<template><img :src="`https://avatars.githubusercontent.com/u/${nuxter.githubId}?s=256`" class="size-[176px] rounded-full" width="176" height="176"></template>';
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    dependencies: { "nuxt-og-image": "^6.0.0" },
    rules,
    files: {
      "app/components/OgImage/Templates.takumi.vue": preview,
      "app/components/OgImage/Nuxter.takumi.vue": avatar,
      "app/components/Avatar.vue": avatar,
    },
  });
  expect(diagnostics.map(({ code, file }) => [code, file.split("/").pop()])).toEqual([
    ["NUXT0006", "Avatar.vue"],
    ["NUXT0009", "Avatar.vue"],
  ]);
});

test("modern OG Image requires both a default component directory and a raster renderer suffix", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    dependencies: { "nuxt-og-image": "^6.0.0" },
    rules,
    files: {
      "app/components/og-image/SocialCard.satori.vue": image,
      "app/components/OgImageTemplate/Article.takumi.vue": image,
      "app/components/OgImageCommunity/Community.satori.vue": image,
      "app/components/AppCard.satori.vue": image,
      "app/components/OgImage/Plain.vue": image,
      "app/components/OgImage/Browser.browser.vue": image,
    },
  });
  expect(diagnostics.map(({ code, file }) => [code, file.split("/").pop()])).toEqual([
    ["NUXT0006", "AppCard.satori.vue"],
    ["NUXT0006", "Browser.browser.vue"],
    ["NUXT0006", "Plain.vue"],
    ["NUXT0009", "AppCard.satori.vue"],
    ["NUXT0009", "Browser.browser.vue"],
    ["NUXT0009", "Plain.vue"],
  ]);
});

test("legacy OG Image registers unsuffixed templates with Satori by default", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    dependencies: { "nuxt-og-image": "^5.1.12" },
    rules,
    files: {
      "app/components/og-image/SocialCard.vue": image,
      "app/components/OgImageTemplate/Article.vue": image,
    },
  });
  expect(diagnostics).toEqual([]);
});

test("only the workspace package that registers OG Image can exempt its templates", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules,
    files: {
      "pnpm-workspace.yaml": 'packages: ["packages/*"]',
      ".nuxt/doctor.manifest.json": JSON.stringify({
        modules: [{ name: "nuxt-og-image", version: "6.0.0" }],
      }),
      "app/components/OgImage/Root.satori.vue": image,
      "packages/site/package.json": JSON.stringify({
        name: "site",
        dependencies: { nuxt: "^4.0.0" },
      }),
      "packages/site/.nuxt/doctor.manifest.json": JSON.stringify({
        modules: [{ name: "nuxt-og-image", version: "5.1.12" }],
      }),
      "packages/site/app/components/og-image/Site.vue": image,
      "packages/ui/package.json": JSON.stringify({ name: "ui", dependencies: { vue: "^3.5.0" } }),
      "packages/ui/components/OgImage/Preview.satori.vue": image,
    },
  });
  expect(diagnostics.map(({ code, file }) => [code, file.split("/").pop()])).toEqual([
    ["NUXT0006", "Preview.satori.vue"],
    ["NUXT0009", "Preview.satori.vue"],
  ]);
});
