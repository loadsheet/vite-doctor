import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import {
  preferNuxtImg,
  preferNuxtPictureForFormats,
} from "../../../src/rule-packs/nuxt/rules/nuxt-image.ts";

async function lines(files: Record<string, string>) {
  const result = await runProjectFixture({
    framework: "nuxt",
    files,
    rules: [preferNuxtImg, preferNuxtPictureForFormats],
  });
  return result.diagnostics
    .toSorted((a, b) => (a.range?.line ?? 0) - (b.range?.line ?? 0))
    .map((diagnostic) => `${diagnostic.code}:${diagnostic.range?.line}`);
}

// Rule-34/App: payment icons come from a composable that builds a Google favicon URL.
const faviconUrl = `export function useFaviconUrl(urlOrDomain: string, size = 64) {
  const domain = new URL(urlOrDomain).hostname
  return \`https://www.google.com/s2/favicons?domain=\${encodeURIComponent(domain)}&sz=\${size}\`
}`;
const paymentMethods = `<script setup lang="ts">
const methods = [
  { name: 'Card', icon: useFaviconUrl('mastercard.us') },
  { name: 'Bitcoin', icon: useFaviconUrl('bitcoin.org') },
]
const links = [{ url: 'https://example.com' }]
</script>
<template>
  <div v-for="method in methods">
    <img :alt="method.name" :src="method.icon" width="24" height="24" />
  </div>
  <img v-for="link in links" :src="useFaviconUrl(link.url)" alt="" />
</template>`;

// debbie.codes: YouTube thumbnails from a util that returns an i.ytimg.com URL.
const youtube = `export function youtubeThumbnail(videoId: string, quality = 'mqdefault') {
  const safeId = encodeURIComponent(videoId.trim())
  return \`https://i.ytimg.com/vi/\${safeId}/\${quality}.jpg\`
}`;
const featured = `<script setup lang="ts">
defineProps<{ video: string; cover: string }>()
const avatar = 'https://avatars.githubusercontent.com/u/1?v=4'
</script>
<template>
  <img :src="youtubeThumbnail(video, 'mqdefault')" alt="" width="640" height="360" />
  <img src="https://i.ytimg.com/vi/abc/hqdefault.jpg" alt="" />
  <img :src="avatar" alt="" />
  <NuxtImg :src="youtubeThumbnail(video)" format="webp" alt="" />
  <img src="/images/hero.webp" alt="" />
  <img :src="cover" alt="" />
  <NuxtImg src="/images/broken-connection.webp" format="webp" alt="" />
</template>`;

test("skips images whose source is a remote URL that Nuxt Image would not optimize", async () => {
  expect(
    await lines({
      "app/composables/useFaviconUrl.ts": faviconUrl,
      "app/components/PaymentMethods.vue": paymentMethods,
      "app/utils/youtube.ts": youtube,
      "app/components/FeaturedVideo.vue": featured,
    }),
  ).toEqual(["NUXT0006:10", "NUXT0006:11", "NUXT0007:12"]);
});

test("still reports remote images on a host that image.domains lists", async () => {
  expect(
    await lines({
      "nuxt.config.ts": `export default defineNuxtConfig({
  modules: ['@nuxt/image'],
  image: { domains: ['i.ytimg.com'] },
})`,
      "app/utils/youtube.ts": youtube,
      "app/components/FeaturedVideo.vue": featured,
    }),
  ).toEqual([
    "NUXT0006:6",
    "NUXT0006:7",
    "NUXT0007:9",
    "NUXT0006:10",
    "NUXT0006:11",
    "NUXT0007:12",
  ]);
});

test("still reports remote images when image.domains is computed", async () => {
  expect(
    await lines({
      "nuxt.config.ts": `import { hosts } from './hosts'
export default defineNuxtConfig({ image: { domains: hosts } })`,
      "app/components/Avatar.vue": `<template><img src="https://avatars.githubusercontent.com/u/1" alt="" /></template>`,
    }),
  ).toEqual(["NUXT0006:1"]);
});

test("reports a remote source only when every branch of the binding is remote", async () => {
  expect(
    await lines({
      "app/components/Logo.vue": `<script setup lang="ts">
const props = defineProps<{ dark: boolean; logo?: string }>()
const both = { icon: 'https://cdn.example.com/a.svg' }
const mixed = { icon: '/logo.svg' }
</script>
<template>
  <img :src="props.dark ? 'https://cdn.example.com/dark.svg' : 'https://cdn.example.com/light.svg'" alt="" />
  <img :src="props.dark ? 'https://cdn.example.com/dark.svg' : '/light.svg'" alt="" />
  <img :src="props.logo" alt="" />
</template>`,
    }),
  ).toEqual(["NUXT0006:8", "NUXT0006:9"]);
});
