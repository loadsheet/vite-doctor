import { expect, test } from "vite-plus/test";
import {
  noBrowserGlobalInUniversalCode,
  noBrowserSideEffectsInSetup,
} from "../../../src/rule-packs/nuxt/rules/nuxt.ts";
import { runRuleFixture } from "../../../src/core/testkit.ts";

async function reported(rule: any, files: Record<string, string>) {
  const result = await runRuleFixture({ rule, framework: "nuxt", files });
  return result.diagnostics.map((item) => ({
    at: `${item.file?.replace(/^.*?\/app\//, "app/")}:${item.range?.line}`,
    severity: item.severity,
    fix: item.suggestion ?? (item as any).fix ?? (item as any).remediation,
  }));
}

const graphHelpers = `export function saveZoomTransform(transform: { k: number }, storageKey: string) {
  sessionStorage.setItem(storageKey, JSON.stringify({ k: transform.k }))
}
`;

test("NUXT0030 is a warning when only the source suggests SSR (alexanderop/second-brain-nuxt app/composables/useGraphHelpers.ts:144)", async () => {
  expect(
    (
      await reported(noBrowserSideEffectsInSetup, {
        "app/composables/useGraphHelpers.ts": graphHelpers,
        "app/components/Graph.vue": `<script setup lang="ts">
const props = defineProps<{ storageKey: string }>()
saveZoomTransform({ k: 1 }, props.storageKey)
</script>`,
      })
    ).map(({ at, severity }) => `${at} ${severity}`),
  ).toEqual(["app/composables/useGraphHelpers.ts:2 warn"]);
});

test("NUXT0030 stays an error in component setup", async () => {
  expect(
    (
      await reported(noBrowserSideEffectsInSetup, {
        "app/pages/index.vue": `<script setup lang="ts">
localStorage.setItem('seen', '1')
</script>`,
      })
    ).map(({ at, severity }) => `${at} ${severity}`),
  ).toEqual(["app/pages/index.vue:2 error"]);
});

const env = `export const isProduction = ['production.domain.com'].includes(
  window?.location.hostname,
)
export const isMobile = window.innerWidth < 768
`;

test("module-scope reads get import-time advice (chaotic-art/app app/utils/env.ts:2)", async () => {
  const [location, width] = await reported(noBrowserGlobalInUniversalCode, {
    "app/utils/env.ts": env,
    "app/components/Navbar.vue": `<script setup lang="ts">
import { isProduction, isMobile } from '~/utils/env'
</script>
<template><nav v-if="isProduction || isMobile" /></template>`,
  });
  expect(location?.at).toBe("app/utils/env.ts:2");
  expect(location?.fix).toContain("useRequestURL()");
  expect(location?.fix).toContain("when the module is imported");
  expect(width?.at).toBe("app/utils/env.ts:4");
  expect(width?.fix).toContain("when the module is imported");
  expect(width?.fix).not.toContain("useRequestURL()");
});

test("reads in component setup keep the onMounted() advice", async () => {
  const [width] = await reported(noBrowserGlobalInUniversalCode, {
    "app/pages/index.vue": `<script setup lang="ts">
const width = window.innerWidth
</script>
<template>{{ width }}</template>`,
  });
  expect(width?.at).toBe("app/pages/index.vue:2");
  expect(width?.fix).toContain("onMounted()");
});
