import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noGlobalRefreshWithoutJustification } from "../../../src/rule-packs/nuxt/rules/nuxt/no-global-refresh-without-justification.ts";

async function severities(file: string, source: string) {
  const result = await runRuleFixture({
    rule: noGlobalRefreshWithoutJustification,
    framework: "nuxt",
    files: { [file]: source },
  });
  return result.diagnostics.map((diagnostic) => diagnostic.severity);
}

test("warns for a global refresh a plugin passes as an event callback (harlan-zw/requestindexing.com layers/pro-gsc/app/plugins/gscdump-realtime.client.ts:157)", async () => {
  expect(
    await severities(
      "app/plugins/gscdump-realtime.client.ts",
      `export default defineNuxtPlugin((nuxtApp) => {
  watch(status, (connected) => {
    if (!connected) return
    const client = createRealtimeClient({
      applyEvent: async event => invalidateAffectedSites(event),
      resync: async () => refreshNuxtData(),
    })
    void client.start()
  }, { immediate: true })
})`,
    ),
  ).toEqual(["warn"]);
});

test("warns for a global refresh in a route middleware's nested callback", async () => {
  expect(
    await severities(
      "app/middleware/sync.global.ts",
      `export default defineNuxtRouteMiddleware(() => {
  onSyncComplete(() => refreshNuxtData())
})`,
    ),
  ).toEqual(["warn"]);
});

test.each([
  [
    "a function plugin's setup",
    "app/plugins/refresh.ts",
    `export default defineNuxtPlugin(() => refreshNuxtData())`,
  ],
  [
    "an object plugin's setup",
    "app/plugins/refresh.ts",
    `export default defineNuxtPlugin({
  async setup() {
    await refreshNuxtData()
  },
})`,
  ],
  [
    "a route middleware body",
    "app/middleware/refresh.global.ts",
    `export default defineNuxtRouteMiddleware(async () => {
  await refreshNuxtData()
})`,
  ],
  [
    "a router navigation hook",
    "app/plugins/router.ts",
    `export default defineNuxtPlugin(() => {
  useRouter().afterEach(() => refreshNuxtData())
})`,
  ],
  [
    "a router navigation hook in a page",
    "app/pages/index.vue",
    `<script setup lang="ts">
useRouter().afterEach(() => refreshNuxtData())
</script>`,
  ],
])("reports an error for a global refresh in %s", async (_, file, source) => {
  expect(await severities(file, source)).toEqual(["error"]);
});
