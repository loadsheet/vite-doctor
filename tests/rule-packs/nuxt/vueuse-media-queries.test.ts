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
const apiNames = ['matchMedia']
{
  const matchMedia = 'alert'
  window[matchMedia]('message')
}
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

test("reports TypeScript-wrapped browser calls once without reporting shadowed callees", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseBreakpoints],
    files: {
      "app/components/Media.vue": `<script setup lang="ts">
const dark = window.matchMedia!('(prefers-color-scheme: dark)').matches
const compact = (matchMedia as typeof window.matchMedia)('(max-width: 640px)').matches
function withLocalWindow(window: Window) {
  return window.matchMedia!('(hover: hover)').matches
}
function withLocalMatchMedia(matchMedia: Window['matchMedia']) {
  return matchMedia!('(hover: hover)').matches
}
</script>`,
    },
  });
  expect(result.diagnostics.map(({ range, suggestion }) => [range?.line, suggestion])).toEqual([
    [2, expect.stringContaining("useMediaQuery()")],
    [3, expect.stringContaining("useBreakpoints()")],
  ]);
});

test("explains listener management even if the caller already subscribes to changes", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseBreakpoints],
    files: {
      "app/components/Media.vue": `<script setup lang="ts">
const media = window.matchMedia('(prefers-color-scheme: dark)')
media.addEventListener('change', onChange)
</script>`,
    },
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.why).toContain("manage change listeners");
});
