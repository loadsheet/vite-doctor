import { expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../../src/core/testkit.ts";
import { runNuxtAppRuleFixture } from "../../rule-fixtures.ts";
import { preferUseHeadSafeForUntrustedValues as rule } from "../../../src/rule-packs/nuxt/rules/nuxt/prefer-use-head-safe-for-untrusted-values.ts";

test.each([
  ["title: 'Preview'", []],
  ["bodyAttrs: { class: useRoute().query.theme }", ["NUXT0056"]],
])("traces siblings of a recursive head spread: %s", async (field, codes) => {
  const result = await runNuxtAppRuleFixture(
    rule,
    `<script setup lang="ts">
      const inheritDefaults = false
      const head = computed(() => ({ ...(inheritDefaults ? head.value : {}), ${field} }))
      useHead(head)
    </script>`,
  );
  expect(result.diagnostics.map(({ code }) => code)).toEqual(codes);
});

test.each([
  ["https://example.test/preview/%pageTitle", "", true],
  ["https://example.test/preview/%s", "", true],
  ["https://example.test/preview/%pageTitle", ", processTemplateParams: false", false],
  ["https://example.test/preview/%pageTitleSuffix", "", false],
])("traces runtime titles substituted into links: %s %s", async (href, options, warns) => {
  const result = await runNuxtAppRuleFixture(
    rule,
    `<script setup lang="ts">
      const seo = {
        title: useRoute().query.title,
        links: [{ rel: 'alternate', href: '${href}' ${options} }],
        head: () => ({ title: seo.title, link: seo.links }),
      }
      useHead(seo.head)
    </script>`,
  );
  expect(result.diagnostics.map(({ code }) => code)).toEqual(warns ? ["NUXT0056"] : []);
});

test.each([
  ["script", "innerHTML", "true", true],
  ["script", "innerHTML", "false", false],
  ["style", "textContent", "true", true],
])(
  "traces runtime titles substituted into %s %s with opt-in %s",
  async (tag, field, optIn, warns) => {
    const result = await runNuxtAppRuleFixture(
      rule,
      `<script setup lang="ts">
      useHead({ title: String(useRoute().query.title), ${tag}: [{ ${field}: '%pageTitle', processTemplateParams: ${optIn} }] })
    </script>`,
    );
    expect(result.diagnostics.map(({ code }) => code)).toEqual(warns ? ["NUXT0056"] : []);
  },
);

test.each(["http-equiv", "HTTP-Equiv", "httpEquiv"])(
  "traces meta directives with attribute spelling %s",
  async (key) => {
    const result = await runNuxtAppRuleFixture(
      rule,
      `<script setup lang="ts">
        useHead({ meta: [{ '${key}': 'content-language', content: useRoute().query.locale }] })
      </script>`,
    );
    expect(result.diagnostics).toMatchObject([{ code: "NUXT0056" }]);
  },
);

test.each([
  ["[{ name: 'description', content: useRoute().query.description }]", false],
  ["useRoute().query.tags", true],
])("classifies entries in meta array spreads: %s", async (input, warns) => {
  const result = await runNuxtAppRuleFixture(
    rule,
    `<script setup lang="ts">
      const tags = ${input}
      useHead({ meta: [...tags] })
    </script>`,
  );
  expect(result.diagnostics.map(({ code }) => code)).toEqual(warns ? ["NUXT0056"] : []);
});

test.each([
  ["key: 'description'", false],
  ["tagPriority: 'high'", false],
  ["tagPosition: 'head'", false],
  ["tagDuplicateStrategy: 'replace'", false],
  ["processTemplateParams: false", false],
  ["key: useRoute().query.key", true],
  ["custom: 'description'", true],
])("classifies a description with %s", async (control, warns) => {
  const result = await runNuxtAppRuleFixture(
    rule,
    `<script setup lang="ts">
      useHead({ meta: [{ ${control}, name: 'description', content: String(useRoute().query.description) }] })
    </script>`,
  );
  expect(result.diagnostics.map(({ code }) => code)).toEqual(warns ? ["NUXT0056"] : []);
});

test.each([
  ["", "tagDuplicateStrategy: 'merge'", "content-language", true],
  ["key: 'locale',", "key: 'locale'", "content-language", true],
  ["key: 'locale',", "key: 'locale'", "description", false],
  ["key: 'locale',", "key: 'locale', tagDuplicateStrategy: 'replace'", "content-language", false],
])(
  "traces meta content that can merge into a directive: %s %s %s",
  async (key, control, name, warns) => {
    const result = await runNuxtAppRuleFixture(
      rule,
      `<script setup lang="ts">
      const defaults = [{ ${key} 'http-equiv': 'content-language', content: 'en' }]
      useHead({ meta: [...defaults, { ${control}, name: '${name}', content: String(useRoute().query.locale) }] })
    </script>`,
    );
    expect(result.diagnostics.map(({ code }) => code)).toEqual(warns ? ["NUXT0056"] : []);
  },
);

test.each([
  "htmlAttrs: { get lang() { return seo.locale } }",
  "meta: [{ 'http-equiv': 'content-language', content: () => seo.locale }]",
])("traces a sibling property into %s", async (field) => {
  const result = await runNuxtAppRuleFixture(
    rule,
    `<script setup lang="ts">
      const seo = { locale: useRoute().query.locale, head: { ${field} } }
      useHead(seo.head)
    </script>`,
  );
  expect(result.diagnostics).toMatchObject([{ code: "NUXT0056" }]);
});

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
   useHead({ script: [{ innerHTML: () => search.snippet }] })`,
  `const query = toRef(useRoute(), 'query')
   useHead({ script: [{ innerHTML: () => String(query.value.snippet) }] })`,
  `const { data: article } = await useFetch('/api/article')
   useHead(() => ({ meta: [{ 'http-equiv': 'refresh', content: article.value.redirect }] }))`,
  `const { data: article } = await useFetch('/api/article')
   useHead(() => ({ meta: article.value.meta }))`,
  `const { data: article } = await useFetch('/api/article')
   useHead(() => ({ meta: [{ name: 'description', ...article.value.meta }] }))`,
  `const { data } = await useAsyncData('landing', () => $fetch('/api/landing'))
   useHead({ bodyAttrs: { onload: () => data.value?.onload } })`,
  `const { data } = await useAsyncData('preview-seo', async () => ({ snippet: 'Preview' }))
   const { data: draft } = useNuxtData('preview-seo')
   const route = useRoute()
   function applyDraft() { draft.value = { snippet: String(route.query.snippet) } }
   useHead({ script: [{ innerHTML: () => data.value?.snippet }] })`,
  `const { data } = await useLazyAsyncData('preview-seo', async () => ({ snippet: 'Preview' }))
   data.value = { snippet: String(useRoute().query.snippet) }
   useHead({ script: [{ innerHTML: () => data.value?.snippet }] })`,
  `const { data } = useNuxtData('preview-seo')
   useHead({ script: [{ innerHTML: () => data.value?.snippet }] })`,
  `let snippetFor = (value: string) => 'Preview'
   snippetFor = value => value
   useHead({ script: [{ innerHTML: snippetFor(String(useRoute().query.snippet)) }] })`,
  `function snippetFor(value: string) { return 'Preview' }
   function applyDraft() { snippetFor = value => value }
   useHead({ script: [{ innerHTML: () => snippetFor(String(useRoute().query.snippet)) }] })`,
  `const route = useRoute()
   useHead({ bodyAttrs: { ...route.query } })`,
  `const article = await queryCollection('blog').first()
   useHead({ ...{ style: [{ innerHTML: article.css }] } })`,
  `const route = useRoute()
   const id = computed(() => route.params.id as string)
   const result = await fetchUser(id.value)
   const { data: user, loading } = toRefs(result)
   useHead({ script: [{ innerHTML: () => loading.value ? '' : user.value ? user.value.id : '' }] })`,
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
  `const seo = { path: useRoute().path, head: { link: [{ rel: 'canonical', href: (): string => seo.path }] } }
   useHead(seo.head)`,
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
   useHead({ script: [{ innerHTML: route.query.snippet }], link: getLinks() })`,
  `useHead({ link: [{ rel: getRel(), href: useRoute().query.url }] })`,
])("does not suggest replacing useHead when links are unknown: %s", async (source) => {
  const result = await runNuxtAppRuleFixture(rule, `<script setup lang="ts">${source}</script>`);
  expect(result.diagnostics).toMatchObject([
    { code: "NUXT0056", suggestion: expect.stringContaining("Validate") },
  ]);
  expect(result.diagnostics[0]?.suggestion).not.toContain("useHeadSafe");
});

test.each([
  `function themeFor(section) { return section === 'news' ? 'news' : 'home' }
   useHead({ htmlAttrs: { class: themeFor(useRoute().query.section) } })`,
  `const themeFor = (section: string) => section === 'news' ? 'news' : 'home'
   useHead({ htmlAttrs: { class: () => themeFor(String(useRoute().query.section)) } })`,
  `const route = useRoute()
   useHead({ htmlAttrs: { 'data-path': route.path } })`,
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
          useHead({ script: [{ innerHTML: article.snippet }] })
        </script>`,
      },
    });
    expect(result.diagnostics).toMatchObject([{ code: "NUXT0056" }]);
  } finally {
    await project.dispose();
  }
});

test.each([
  [
    "words-with-agents/vite-doctor docs/app/pages/diagnostics/[code].vue:28",
    `const route = useRoute()
     const code = computed(() => String(route.params.code))
     const { data: diagnostic } = await useAsyncData(
       () => \`diagnostic-content-\${code.value}\`,
       () => queryCollection('diagnostics').where('code', '=', code.value).first(),
       { watch: [code] },
     )
     useHead(() => ({
       title: diagnostic.value?.title || code.value,
       meta: [
         { name: 'description', content: diagnostic.value?.description || 'Doctor diagnostic reference.' },
       ],
     }))`,
  ],
  [
    "Ark-Aak/cp-oauth pages/user/[username].vue:228",
    `const route = useRoute()
     const username = computed(() => String(route.params.username ?? ''))
     const { data } = await useAsyncData(
       () => \`public-user-\${username.value}\`,
       () => api(\`/api/users/\${encodeURIComponent(username.value)}\`),
       { watch: [username] },
     )
     const profile = computed(() => data.value)
     const name = computed(() => profile.value?.displayName || profile.value?.username || '')
     useHead(() => ({
       title: name.value,
       meta: profile.value?.bio ? [{ name: 'description', content: profile.value.bio }] : [],
     }))`,
  ],
])("accepts runtime title and meta content that Unhead escapes in %s", async (_case, source) => {
  const result = await runNuxtAppRuleFixture(rule, `<script setup lang="ts">${source}</script>`);
  expect(result.diagnostics).toEqual([]);
});
