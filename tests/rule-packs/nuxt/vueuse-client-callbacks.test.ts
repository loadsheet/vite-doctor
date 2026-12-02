import { expect, test } from "vite-plus/test";
import { noBrowserGlobalInUniversalCode } from "../../../src/rule-packs/nuxt/rules/nuxt.ts";
import { runRuleFixture } from "../../../src/core/testkit.ts";

test("NUXT0029 treats VueUse timer, frame and mutation callbacks as client-only", async () => {
  const result = await runRuleFixture({
    rule: noBrowserGlobalInUniversalCode,
    framework: "nuxt",
    files: {
      "app/components/Sparks.vue": `<script setup lang="ts">
import { useIntervalFn, useMutationObserver, useRafFn, useTimeoutFn } from '@vueuse/core'

function seat() {
  const puff = document.createElement('span')
  document.body.append(puff)
}
const later = useTimeoutFn(() => seat(), 200, { immediate: false })
useIntervalFn(() => {
  const width = window.innerWidth
})
useRafFn(({ delta }) => {
  const ratio = window.devicePixelRatio * delta
})
useMutationObserver(null, () => {
  const focused = document.activeElement
}, { childList: true })
</script>`,
    },
  });

  expect(result.diagnostics.map((item) => item.message)).toEqual([]);
});

test("NUXT0029 checks eager arguments, shadowed APIs, and server-startable callbacks", async () => {
  const result = await runRuleFixture({
    rule: noBrowserGlobalInUniversalCode,
    framework: "nuxt",
    files: {
      "app/components/Callbacks.vue": `<script setup lang="ts">
import { useIntervalFn, useMutationObserver, useRafFn as frame, useTimeoutFn } from '@vueuse/core'
frame(() => document.body)
useMutationObserver(document.body, () => document.activeElement)
useTimeoutFn(() => {}, window.innerWidth)
useTimeoutFn(() => document.title, 0).start()
const { resume } = useIntervalFn(() => window.innerHeight, 10)
resume()
const timer = useTimeoutFn(() => location.hash, 0, { immediate: false })
if (import.meta.client) timer.start()
function shadowed(frame) { frame(() => document.title) }
shadowed((callback) => callback())
function useRafFn(callback) { callback() }
useRafFn(() => window.innerWidth)
</script>`,
    },
  });

  expect(result.diagnostics.map((item) => item.range?.line).sort((a, b) => a! - b!)).toEqual([
    4, 5, 6, 7, 11, 14,
  ]);
});

test("NUXT0029 keeps separate server calls to a registered callback or its helper", async () => {
  const result = await runRuleFixture({
    rule: noBrowserGlobalInUniversalCode,
    framework: "nuxt",
    files: {
      "app/components/Callers.vue": `<script setup>
import { useRafFn } from '@vueuse/core'
function onlyOnFrame() { return document.body }
function read() { return document.title }
function callback() { read(); return window.innerWidth }
useRafFn(onlyOnFrame)
useRafFn(callback)
callback()
</script>`,
    },
  });

  expect(result.diagnostics.map((item) => item.range?.line)).toEqual([4, 5]);
});

test.each([false, true])(
  "NUXT0029 requires current VueUse auto-imports (explicit: %s)",
  async (explicit) => {
    for (const current of [false, true]) {
      const result = await runRuleFixture({
        rule: noBrowserGlobalInUniversalCode,
        framework: "nuxt",
        files: {
          ".nuxt/doctor.manifest.json": JSON.stringify({
            generatedAt: current ? "2100-01-01T00:00:00.000Z" : "2000-01-01T00:00:00.000Z",
            autoImportEnabled: !explicit,
            autoImports: [{ name: "useRafFn", from: "@vueuse/core" }],
          }),
          "nuxt.config.ts": current
            ? "export default defineNuxtConfig({})"
            : "export default defineNuxtConfig({ imports: { imports: [{ name: 'useRafFn', from: '~/utils/frame' }] } })",
          "app/utils/frame.ts": "export const useRafFn = callback => callback()",
          "app/components/Callbacks.vue": `<script setup>
${explicit ? "import { useRafFn } from '#imports'" : ""}
import { useRafFn as direct } from '@vueuse/core'
useRafFn(() => document.title)
direct(() => document.title)
</script>`,
        },
      });

      expect(result.diagnostics.map((item) => item.range?.line)).toEqual(current ? [] : [4]);
    }
  },
);

test("NUXT0029 treats the right side of `import.meta.server ||` as client-only", async () => {
  const result = await runRuleFixture({
    rule: noBrowserGlobalInUniversalCode,
    framework: "nuxt",
    files: {
      "app/plugins/report.ts": `export default defineNuxtPlugin(() => {
  const wide = process.server || window.innerWidth > 900
  const early = import.meta.dev || location.hash
  if (import.meta.server || !location.pathname.startsWith('/report')) return
  const code = new URLSearchParams(location.hash.slice(1)).get('r')
})
`,
    },
  });

  expect(result.diagnostics.map((item) => item.range?.line)).toEqual([3]);
});
