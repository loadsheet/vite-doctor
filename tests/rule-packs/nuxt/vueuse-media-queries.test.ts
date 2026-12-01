import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { preferUseBreakpoints } from "../../../src/rule-packs/nuxt/rules/vueuse.ts";

test("Rule-34/App app/components/layout/navigation/Sidebar.vue:10 checks each media query once", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseBreakpoints],
    files: {
      "app/components/layout/navigation/Sidebar.vue": `<script setup lang="ts">
const conditions = {
  'install-app': () => !import.meta.client || !window.matchMedia('(display-mode: standalone)').matches
}
const compact = matchMedia('(max-width: 640px)').matches
const dark = window['matchMedia']('(prefers-color-scheme: dark)').matches
const mixed = window.matchMedia('(min-width: 500px) and (hover: hover)').matches
const dynamic = window.matchMedia(query).matches
const mock = { matchMedia: () => true }
mock.matchMedia()
</script>`,
    },
  });
  expect(result.diagnostics.map(({ range, suggestion }) => [range?.line, suggestion])).toEqual([
    [3, expect.stringContaining("useMediaQuery()")],
    [5, expect.stringContaining("useBreakpoints()")],
    [6, expect.stringContaining("useMediaQuery()")],
    [7, expect.stringContaining("useMediaQuery()")],
    [8, expect.stringContaining("useMediaQuery()")],
  ]);
});
