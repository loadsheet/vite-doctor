import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noComposableAfterAwait } from "../../../src/rule-packs/nuxt/rules/nuxt/no-composable-after-await.ts";

function run(files: Record<string, string>) {
  return runRuleFixture({ rule: noComposableAfterAwait, framework: "nuxt", files });
}

test("ventic/ventic app/stores/profiles.ts:125 keeps the Nuxt app on the client", async () => {
  const files = {
    "app/stores/profiles.ts": `async function enter(p, to = localePath('/')) {
  if (needsPin(p) && !(await askPin())) return false
  if (p.id === ACTIVE) {
    await navigateTo(to, { replace: true })
  }
}`,
  };
  const ssr = await run(files);
  expect(ssr.diagnostics).toHaveLength(1);
  const spa = await run({
    ...files,
    "nuxt.config.ts": "export default defineNuxtConfig({ ssr: false })",
  });
  expect(spa.diagnostics).toHaveLength(0);
});

test("incubrain/foundry layer/app/composables/useNavigation.ts:68 can still lose component scope", async () => {
  const result = await run({
    "nuxt.config.ts": "export default defineNuxtConfig({ experimental: { asyncContext: true } })",
    "app/app.vue": "<script setup>const navigation = await useNavigation()</script>",
    "app/composables/useNavigation.ts": `export const useNavigation = async () => {
  const appConfig = useAppConfig()
  const { data: config } = await useAsyncData('navigation_config', async () => {
    return await queryCollection('navigation').first()
  })
  const { data: contentNavigation } = await useAsyncData('navigation_content', async () => [])
  const nuxtApp = useNuxtApp()
  return { config, contentNavigation }
}`,
  });
  expect(result.diagnostics.map((item) => [item.severity, item.message])).toEqual([
    ["warn", expect.stringContaining("Vue component scope")],
  ]);
});

test("harlan-zw/requestindexing.com layers/pro-saas/app/composables/auth.ts:24 restores the Nuxt app", async () => {
  const result = await run({
    "app/composables/auth.ts": `export async function useRequireProSession() {
  const { loggedIn, session, fetch } = useUserSession()
  const nuxtApp = useNuxtApp()
  const route = useRoute()
  await fetch()
  if (!loggedIn.value) {
    const target = route.fullPath.startsWith('/pro/dashboard/')
      ? \`/login?redirect=\${encodeURIComponent(route.fullPath)}\`
      : '/login'
    await nuxtApp.runWithContext(async () => {
      await navigateTo(target, { replace: true })
      useRuntimeConfig()
    })
  }
  return { loggedIn, session, refresh: fetch }
}`,
  });
  expect(result.diagnostics.map((item) => item.message)).toEqual([
    expect.stringContaining("useRuntimeConfig() is called after await"),
  ]);
});
