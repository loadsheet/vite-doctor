import { expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../../src/core/testkit.ts";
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
     useHead(() => {
       const canonical = new URL('https://r34.app')
       canonical.pathname = route.path
       return { link: [{ rel: 'canonical', href: canonical.href, tagPriority: 'high' }] }
     })`,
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
  `const query = toRef(useRoute(), 'query')
   useHead({ title: () => String(query.value.title) })`,
  `const { data: article } = await useFetch('/api/article')
   useHead(() => ({ meta: [{ name: 'description', content: article.value.description }] }))`,
  `const { data } = await useAsyncData('landing', () => $fetch('/api/landing'))
   useHead({ title: () => data.value?.title })`,
  `const { data } = await useAsyncData('preview-seo', async () => ({ title: 'Preview' }))
   const { data: draft } = useNuxtData('preview-seo')
   const route = useRoute()
   function applyDraft() { draft.value = { title: String(route.query.title) } }
   useHead({ title: () => data.value?.title })`,
  `const { data } = await useLazyAsyncData('preview-seo', async () => ({ title: 'Preview' }))
   data.value = { title: String(useRoute().query.title) }
   useHead({ title: () => data.value?.title })`,
  `const { data } = useNuxtData('preview-seo')
   useHead({ title: () => data.value?.title })`,
  `let titleFor = (value: string) => 'Preview'
   titleFor = value => value
   useHead({ title: titleFor(String(useRoute().query.title)) })`,
  `function titleFor(value: string) { return 'Preview' }
   function applyDraft() { titleFor = value => value }
   useHead({ title: () => titleFor(String(useRoute().query.title)) })`,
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
       const url = new URL('https://r34.app')
       url.pathname = route.path
       const base = url.href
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

test.each([
  `const metadata = { link: [{ rel: 'canonical', href: useRoute().query.url }] }
   useHead(() => ({ link: metadata.link }))`,
  `const rel = 'canonical'
   const links = computed(() => [{ ...{ rel }, href: useRoute().query.url }])
   const { links: link } = { links }
   useHead(() => ({ ...{ link: link.value } }))`,
  `const route = useRoute()
   const link = [{ rel: 'canonical', href: new URL(route.path, 'https://example.com').href }]
   useHead({ link })`,
])("preserves canonical validation guidance: %s", async (source) => {
  const result = await runNuxtAppRuleFixture(rule, `<script setup lang="ts">${source}</script>`);
  expect(result.diagnostics).toMatchObject([
    { code: "NUXT0056", suggestion: expect.stringContaining("site's origin") },
  ]);
  expect(result.diagnostics[0]?.suggestion).not.toContain("useHeadSafe");
});

test.each([
  `const route = useRoute()
   useHead({ title: route.query.title, link: getLinks() })`,
  `useHead({ link: [{ rel: getRel(), href: useRoute().query.url }] })`,
])("does not suggest replacing useHead when links are unknown: %s", async (source) => {
  const result = await runNuxtAppRuleFixture(rule, `<script setup lang="ts">${source}</script>`);
  expect(result.diagnostics).toMatchObject([
    { code: "NUXT0056", suggestion: expect.stringContaining("Validate") },
  ]);
  expect(result.diagnostics[0]?.suggestion).not.toContain("useHeadSafe");
});

test.each([
  `function titleFor(section) { return section === 'news' ? 'News' : 'Home' }
   useHead({ title: titleFor(useRoute().query.section) })`,
  `const titleFor = (section: string) => section === 'news' ? 'News' : 'Home'
   useHead({ title: () => titleFor(String(useRoute().query.section)) })`,
  `const route = useRoute()
   useHead({ title: route.path })`,
])("does not report calls with fixed return values: %s", async (source) => {
  const result = await runNuxtAppRuleFixture(rule, `<script setup lang="ts">${source}</script>`);
  expect(result.diagnostics).toEqual([]);
});

test("recognizes Nuxt's $fetch with a current auto-import manifest", async () => {
  const project = createProjectFixture({
    framework: "nuxt",
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        autoImportEnabled: true,
        autoImports: [
          { name: "$fetch", from: "#build/fetch" },
          { name: "useHead", from: "nuxt/dist/head/runtime/composables" },
        ],
      }),
    },
  });
  try {
    const result = await project.run({
      rule,
      files: {
        "app/pages/index.vue": `<script setup lang="ts">
          const article = await $fetch('/api/article')
          useHead({ title: article.title })
        </script>`,
      },
    });
    expect(result.diagnostics).toMatchObject([{ code: "NUXT0056" }]);
  } finally {
    await project.dispose();
  }
});
