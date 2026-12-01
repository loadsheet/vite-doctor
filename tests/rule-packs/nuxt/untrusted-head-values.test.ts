import { expect, test } from "vite-plus/test";
import { runNuxtAppRuleFixture } from "../../rule-fixtures.ts";
import { preferUseHeadSafeForUntrustedValues as rule } from "../../../src/rule-packs/nuxt/rules/nuxt/prefer-use-head-safe-for-untrusted-values.ts";

test.each([
  [
    "aksharahegde/ink app/app.vue:50",
    `const route = useRoute()
     const config = useRuntimeConfig()
     useHead({
       titleTemplate: (title) => {
         if (!title) return config.public.siteName ?? "Ink"
         if (route.path === "/") return "Ink - Stories written by Akshara Hegde"
         return title
       },
     })`,
  ],
  [
    "Rule-34/App app/pages/index.vue:42",
    `const route = useRoute()
     const project = { urls: { production: new URL('https://r34.app') } }
     useHead(() => ({
       link: [{ rel: 'canonical', href: new URL(route.path, project.urls.production).href, tagPriority: 'high' }],
     }))`,
  ],
  [
    "Ark-Aak/cp-oauth pages/email-verified.vue:81",
    `const { t } = useI18n()
     const route = useRoute()
     const status = computed(() => {
       const value = route.query.status
       return value === 'success' || value === 'expired' || value === 'conflict' ? value : 'error'
     })
     const redirect = computed(() => getSafeRedirectTarget(route.query.redirect, '/profile'))
     const content = computed(() => {
       switch (status.value) {
         case 'success': return { title: t('auth.verified.successTitle'), target: redirect.value }
         case 'expired': return { title: t('auth.verified.expiredTitle') }
         case 'conflict': return { title: t('auth.verified.conflictTitle') }
         default: return { title: t('auth.verified.errorTitle') }
       }
     })
     useHead(() => ({ title: content.value.title }))`,
  ],
])("accepts constrained head values in %s", async (_case, source) => {
  const result = await runNuxtAppRuleFixture(rule, `<script setup lang="ts">${source}</script>`);
  expect(result.diagnostics).toEqual([]);
});

test("keeps the canonical in incubrain/foundry layer/modules/blog/runtime/composables/useBlogSeo.ts:22", async () => {
  const result = await runNuxtAppRuleFixture(
    rule,
    `<script setup lang="ts">
    import { joinURL } from 'ufo'
    interface BlogPost { canonical?: string }
    const useBlogSeo = (post: BlogPost) => {
      const route = useRoute()
      const siteUrl = useSiteConfig().url || useRequestURL().origin
      useHead({
        link: [{ rel: 'canonical', href: post.canonical || joinURL(siteUrl, route.path) }],
      })
    }
    const { data: post } = await useBlogPost(String(useRoute().params.slug))
    if (post.value) useBlogSeo(post.value)
  </script>`,
  );

  expect(result.diagnostics).toMatchObject([
    { code: "NUXT0056", severity: "warn", suggestion: expect.stringContaining("site's origin") },
  ]);
  expect(result.diagnostics[0]?.suggestion).not.toContain("useHeadSafe");
});

test.each([
  `const { query: search } = useRoute()
   useHead({ title: () => search.title })`,
  `const { data: article } = await useFetch('/api/article')
   useHead(() => ({ meta: [{ name: 'description', content: article.value.description }] }))`,
  `const article = await queryCollection('blog').first()
   useHead({ title: article.title })`,
  `const route = useRoute()
   const id = computed(() => route.params.id as string)
   const result = await fetchUser(id.value)
   const { data: user, loading } = toRefs(result)
   useHead({ title: () => loading.value ? 'Loading' : user.value ? user.value.id : 'User not found' })`,
])("reports request or fetched data that reaches a head value: %s", async (source) => {
  const result = await runNuxtAppRuleFixture(rule, `<script setup lang="ts">${source}</script>`);
  expect(result.diagnostics).toMatchObject([
    { code: "NUXT0056", suggestion: expect.stringContaining("useHeadSafe()") },
  ]);
});

test.each([
  [
    "Rule-34/App app/pages/posts/[domain]/index.vue:917",
    `const route = useRoute()
     const canonicalUrl = computed(() => {
       const base = new URL(route.path, 'https://r34.app').href
       const tags = getSingleQueryValue(route.query.tags)
       if (!tags) return base
       return \`\${base}?tags=\${encodeURIComponent(tags)}\`
     })
     useHead(() => ({ link: [{ rel: 'canonical', href: canonicalUrl.value }] }))`,
  ],
  [
    "Ark-Aak/cp-oauth pages/profile.vue:34",
    `const route = useRoute()
     const tab = computed(() => {
       const value = route.query.tab
       return value === 'security' ? value : 'basic'
     })
     const titles = { basic: 'common.nav.profile', security: 'common.nav.security' }
     useHead(() => ({ title: t(titles[tab.value]) }))`,
  ],
])("accepts encoded URL components and fixed lookups in %s", async (_case, source) => {
  const result = await runNuxtAppRuleFixture(rule, `<script setup lang="ts">${source}</script>`);
  expect(result.diagnostics).toEqual([]);
});
