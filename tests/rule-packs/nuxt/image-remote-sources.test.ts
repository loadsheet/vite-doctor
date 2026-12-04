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
    .toSorted((a, b) => (a.range?.line ?? 0) - (b.range?.line ?? 0) || a.code.localeCompare(b.code))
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

const ipx = "export default defineNuxtConfig({ image: { provider: 'ipx' } })";

test("skips images whose source is a remote URL that Nuxt Image would not optimize", async () => {
  expect(
    await lines({
      "nuxt.config.ts": ipx,
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2100-01-01T00:00:00.000Z",
        autoImportEnabled: true,
        autoImports: [{ name: "youtubeThumbnail", from: "app/utils/youtube.ts", kind: "app" }],
      }),
      "app/composables/useFaviconUrl.ts": faviconUrl,
      "app/components/PaymentMethods.vue": paymentMethods,
      "app/utils/youtube.ts": youtube,
      "app/components/FeaturedVideo.vue": featured,
    }),
  ).toEqual(["NUXT0006:10", "NUXT0006:10", "NUXT0006:11", "NUXT0006:12", "NUXT0007:12"]);
});

test("still reports remote images on a host that image.domains lists", async () => {
  expect(
    await lines({
      "nuxt.config.ts": `export default defineNuxtConfig({
  modules: ['@nuxt/image'],
  image: { provider: 'ipx', domains: ['i.ytimg.com'] },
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
export default defineNuxtConfig({ image: { provider: 'ipx', domains: hosts } })`,
      "app/components/Avatar.vue": `<template><img src="https://avatars.githubusercontent.com/u/1" alt="" /></template>`,
    }),
  ).toEqual(["NUXT0006:1"]);
});

test("matches exact IPX hosts and leaves scoped template bindings unresolved", async () => {
  expect(
    await lines({
      "nuxt.config.ts":
        "export default defineNuxtConfig({ image: { provider: 'ipx', domains: ['example.com'] } })",
      "app/components/Logo.vue": `<script setup>
const src = 'https://cdn.example.com/avatar.png'
</script>
<template>
<img src="https://example.com/avatar.png" alt="" />
<img :src="src" alt="" />
<img v-for="src in ['/avatar.png']" :src="src" alt="" />
</template>`,
    }),
  ).toEqual(["NUXT0006:5", "NUXT0006:7"]);
});

test("reads a plain attribute named bind as an attribute, not as v-bind", async () => {
  expect(
    await lines({
      "nuxt.config.ts": ipx,
      "app/components/Logo.vue": `<template><img bind src="https://example.com/avatar.png" alt="" /></template>`,
    }),
  ).toEqual([]);
});

test.each([
  "const image = { provider: 'ipx', domains: ['example.com'] }; export default defineNuxtConfig({ image })",
  "export default defineNuxtConfig({ image: { provider: 'cloudinary' } })",
  "export default defineNuxtConfig({ ...otherConfig })",
  "export default defineNuxtConfig({ extends: ['./layer'] })",
  "export default defineNuxtConfig({ image: { provider: 'auto' } })",
  "export default defineNuxtConfig({ modules: [['@nuxt/image', { provider: 'cloudinary' }]], image: { provider: 'ipx' } })",
])("keeps remote diagnostics with %s", async (config) => {
  expect(
    await lines({
      "nuxt.config.ts": config,
      "app/components/Logo.vue": `<template>
<img src="https://example.com/avatar.png" alt="" />
<NuxtImg src="https://example.com/avatar.png" format="webp" alt="" />
</template>`,
    }),
  ).toEqual(["NUXT0006:2", "NUXT0007:3"]);
});

test("keeps diagnostics for provider overrides and unresolved source bindings", async () => {
  expect(
    await lines({
      "nuxt.config.ts": ipx,
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2100-01-01T00:00:00.000Z",
        autoImportEnabled: true,
        autoImports: [{ name: "getLogo", from: "app/utils/getLogo.ts", kind: "app" }],
      }),
      "app/utils/getLogo.ts": "export const getLogo = () => 'https://example.com/avatar.png'",
      "app/components/Logo.vue": `<script setup>
import { getLogo } from './local'
const props = defineProps(['profile'])
const fallback = { icon: 'https://example.com/avatar.png' }
let src = 'https://example.com/avatar.png'
src = '/avatar.png'
</script>
<template>
<img :src="props.profile.icon" alt="" />
<img :src="src" alt="" />
<img :src="getLogo()" alt="" />
<NuxtImg src="https://example.com/avatar.png" provider="cloudinary" format="webp" alt="" />
</template>`,
    }),
  ).toEqual(["NUXT0006:9", "NUXT0006:10", "NUXT0006:11", "NUXT0007:12"]);
});

test("keeps remote diagnostics when Nuxt RC can supply domains", async () => {
  expect(
    await lines({
      "nuxt.config.ts": ipx,
      ".nuxtrc": 'image.domains=["example.com"]',
      "app/components/Logo.vue": `<template>
<img src="https://example.com/avatar.png" alt="" />
<NuxtImg src="https://example.com/avatar.png" format="webp" alt="" />
</template>`,
    }),
  ).toEqual(["NUXT0006:2", "NUXT0007:3"]);
});

test("reports a remote source only when every branch of the binding is remote", async () => {
  expect(
    await lines({
      "nuxt.config.ts": ipx,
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
