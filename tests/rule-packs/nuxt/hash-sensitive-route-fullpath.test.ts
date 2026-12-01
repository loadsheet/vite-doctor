import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noHashSensitiveRouteFullpathInSsrMarkup } from "../../../src/rule-packs/nuxt/rules/nuxt/no-hash-sensitive-route-fullpath-in-ssr-markup.ts";

function run(file: string, source: string) {
  return runRuleFixture({
    rule: noHashSensitiveRouteFullpathInSsrMarkup,
    framework: "nuxt",
    files: { [file]: source, "nuxt.config.ts": "export default defineNuxtConfig({ ssr: true })" },
  });
}

test("Nagell/portfolio-nuxt app/pages/admin.vue:2 reports only the NuxtPage page key", async () => {
  const result = await run(
    "app/pages/admin.vue",
    `<template>
  <div>
    <NuxtPage :page-key="(route: RouteLocationNormalized) => route.fullPath" />
  </div>
</template>
<script setup lang="ts">
import type { RouteLocationNormalized } from 'vue-router'
</script>`,
  );
  expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([3]);
});

test("Ark-Aak/cp-oauth components/CpSidebar.vue:68 reports the computed login link", async () => {
  const result = await run(
    "components/CpSidebar.vue",
    `<template>
  <div v-else class="cp-rail__guest">
    <NuxtLink :to="signInTarget" class="cp-rail__cta" @click="emit('navigate')">
      {{ t('common.actions.signIn') }}
    </NuxtLink>
  </div>
</template>
<script setup lang="ts">
import { buildLoginPath } from '~/utils/auth-redirect'
const route = useRoute()
const signInTarget = computed(() =>
  route.path === '/' || route.path === '/login' ? '/login' : buildLoginPath(route.fullPath)
)
</script>`,
  );
  expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([3]);
});

test("harlan-zw/requestindexing.com layers/core/app/error.vue:106 reads the fragment on click", async () => {
  const result = await run(
    "app/error.vue",
    `<script setup>
const route = useRoute()
</script>
<template>
  <NuxtLayout v-if="loggedIn" name="pro-dashboard">
    <UiEmptyState>
      <UiButton v-if="!isNotFound" purpose="secondary" icon="refresh" @click="clearError({ redirect: route.fullPath })">
        Try again
      </UiButton>
      <a :href="route.fullPath">Current URL</a>
    </UiEmptyState>
  </NuxtLayout>
</template>`,
  );
  expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([10]);
});

test("harlan-zw/requestindexing.com submit.vue:284 does not trace a different computed field", async () => {
  const result = await run(
    "app/pages/pro/dashboard/sites/[id]/indexing/submit.vue",
    `<script setup lang="ts">
import { resolveSubmitAction } from '#layers/indexing/app/utils/indexing-grant'
const route = useRoute()
const submitAction = computed(() => resolveSubmitAction({
  grant: grant.value ?? null,
  grantUnavailable: !!grantError.value,
  refusal: grantRefusal.value,
  returnTo: route.fullPath,
}))
</script>
<template>
  <UiButton v-if="submitAction._tag === 'GrantAccess'" />
  <UiButton v-else :disabled="!url.trim() || submitAction._tag !== 'Submit'" />
</template>`,
  );
  expect(result.diagnostics).toEqual([]);
});
