import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import {
  noBrowserGlobalInUniversalCode,
  noBrowserSideEffectsInSetup,
  noClientConditionalInTemplate,
  noTimeDependentRenderWithoutNuxtTimeOrClientOnly,
  preferUseCookieForInitialClientState,
} from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

const rules = [
  noBrowserGlobalInUniversalCode,
  noBrowserSideEffectsInSetup,
  noClientConditionalInTemplate,
  noTimeDependentRenderWithoutNuxtTimeOrClientOnly,
  preferUseCookieForInitialClientState,
];

// One finding for each hydration rule, in the shapes the benchmark apps use.
const hydrationFindings = {
  "app/utils/ground.ts": "export const saved = localStorage.getItem('ground')",
  "app/components/Scene.vue": `<script setup lang="ts">
const width = window.innerWidth
localStorage.setItem('opened', '1')
const date = new Date().toDateString()
</script>
<template><div v-if="import.meta.client">{{ width }} {{ date }}</div></template>`,
};

async function codes(files: Record<string, string>) {
  const result = await runProjectFixture({ framework: "nuxt", files, rules });
  return [...new Set(result.diagnostics.map((diagnostic) => diagnostic.code))].sort();
}

function manifest(pages: Array<{ path: string; file: string }>, routeRules: object) {
  return JSON.stringify({
    generatedAt: "2100-01-01T00:00:00.000Z",
    appDir: "app",
    pages,
    routeRules,
    resolvedRouteRules: routeRules,
    routeRulePageMtimes: {},
  });
}

test("hydration rules report in an SSR app", async () => {
  expect(await codes(hydrationFindings)).toEqual([
    "NUXT0029",
    "NUXT0030",
    "NUXT0031",
    "NUXT0032",
    "NUXT0033",
  ]);
});

test("hydration rules skip an app with ssr: false", async () => {
  expect(
    await codes({
      ...hydrationFindings,
      "nuxt.config.ts":
        "export default defineNuxtConfig({ ssr: false, devtools: { enabled: true } })",
    }),
  ).toEqual([]);
});

test("hydration rules skip a page whose every route turns SSR off", async () => {
  const page = `<script setup lang="ts">
const width = window.innerWidth
</script>
<template><div>{{ width }}</div></template>`;
  const files = (rule: object) => ({
    "app/pages/admin.vue": page,
    "app/pages/index.vue": page,
    ".nuxt/doctor.manifest.json": manifest(
      [
        { path: "/admin", file: "app/pages/admin.vue" },
        { path: "/", file: "app/pages/index.vue" },
      ],
      rule,
    ),
  });
  const result = await runProjectFixture({
    framework: "nuxt",
    files: files({ "/admin/**": { ssr: false }, "/admin": { ssr: false } }),
    rules: [noBrowserGlobalInUniversalCode],
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.file?.split("/").pop())).toEqual([
    "index.vue",
  ]);
});

async function browserGlobals(files: Record<string, string>) {
  const result = await runProjectFixture({
    framework: "nuxt",
    files,
    rules: [noBrowserGlobalInUniversalCode],
  });
  return result.diagnostics.map((diagnostic) => diagnostic.range?.line);
}

test("an import.meta.browser ternary guards the browser global", async () => {
  expect(
    await browserGlobals({
      "app/utils/environment.ts": `export const isMobileDevice = import.meta.browser
  ? /Android|iPhone/i.test(navigator.userAgent)
  : false
export const isTouch = import.meta.client ? navigator.maxTouchPoints > 0 : false
export const language = navigator.language`,
    }),
  ).toEqual([5]);
});

test("a watchEffect that returns while its template refs are empty does not run on the server", async () => {
  expect(
    await browserGlobals({
      "app/components/barcode/ZxingReader.vue": `<script setup lang="ts">
const video = ref<HTMLVideoElement | null>(null)
const overlay = ref<HTMLCanvasElement | null>(null)
const panel = useTemplateRef('panel')
const count = ref<number | null>(null)
watchEffect(() => {
  const vid = video.value, cvs = overlay.value
  if (!vid || !cvs) return
  const ro = new ResizeObserver(() => {
    cvs.width = vid.videoWidth
  })
  ro.observe(vid)
})
watchEffect(() => {
  if (!panel.value) return
  window.scrollTo(0, panel.value.offsetTop)
})
watchEffect(() => {
  if (!count.value) return
  document.title = String(count.value)
})
</script>
<template><div ref="panel"><video ref="video" /><canvas ref="overlay" /></div></template>`,
    }),
  ).toEqual([20]);
});

test("callbacks passed to defineShortcuts run on keydown", async () => {
  expect(
    await browserGlobals({
      "app/pages/[...slug].vue": `<script setup lang="ts">
const slug = ref('note')
defineShortcuts({
  o: () => {
    window.open('https://example.com', '_blank')
  },
  shift_l: {
    usingInput: true,
    handler: () => {
      void navigator.clipboard.writeText(slug.value)
    },
  },
})
</script>
<template><div /></template>`,
    }),
  ).toEqual([]);
});

test.each([
  "app/__test-utils__/setup-browser.ts",
  "app/__tests__/helpers.ts",
  "app/components/Scene.test.ts",
  "app/vitest.setup.ts",
])("skips test support file %s", async (file) => {
  expect(
    await browserGlobals({
      [file]: "const style = document.createElement('style')\ndocument.head.append(style)",
    }),
  ).toEqual([]);
});
