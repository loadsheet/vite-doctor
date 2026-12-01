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
useMutationObserver(document.body, () => {
  const focused = document.activeElement
}, { childList: true })
</script>`,
    },
  });

  expect(result.diagnostics.map((item) => item.message)).toEqual([]);
});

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
