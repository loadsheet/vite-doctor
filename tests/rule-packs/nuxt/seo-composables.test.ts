import { expect, test } from "vite-plus/test";
import { preferSeoComposables } from "../../../src/rule-packs/nuxt/rules/nuxt.ts";
import { runRuleFixture } from "../../../src/core/testkit.ts";

async function count(head: string) {
  const result = await runRuleFixture({
    rule: preferSeoComposables,
    framework: "nuxt",
    files: { "app/app.vue": `<script setup lang="ts">\nuseHead(${head})\n</script>` },
  });
  return result.diagnostics.length;
}

test.each([
  [
    "head that needs useHead next to a title template (vitehub DocsAppShell.vue:24)",
    `{
  titleTemplate: title => title ? \`\${title} · Site\` : 'Site',
  link: site.url ? [{ rel: 'canonical', href: canonical }] : [],
  meta: ownsApp ? [] : [{ name: 'viewport', content: 'width=device-width' }],
  htmlAttrs: ownsApp ? {} : { class: 'docs' },
}`,
  ],
  ["a title template alone", `{ titleTemplate: '%s · Site' }`],
  // cp-oauth pages/admin/index.vue:136 and meiliweb chat/[workspace]/index.vue:95: useSeoMeta({ title }) renders the same <title>.
  ["a title alone", `{ title: t('common.nav.adminUsers') }`],
  ["a template literal title alone", "{ title: `${workspace} - ${t('title')}` }"],
  ["a title next to a link", `{ title: 'Home', link: [{ rel: 'icon', href: '/favicon.ico' }] }`],
  [
    "a title next to non-SEO meta",
    `{ title: 'Home', meta: [{ name: 'viewport', content: 'width=device-width' }] }`,
  ],
  ["meta built elsewhere", `{ meta: headMeta }`],
  ["meta names useSeoMeta does not own", `{ meta: [{ name: 'keywords', content: 'nuxt' }] }`],
  ["a getter returning a title alone", `() => ({ title: t.value.seoTitle })`],
  [
    "SEO meta in a callback nested inside the getter",
    `() => ({ title: 'Home', meta: entries.map(() => { return { meta: [{ name: 'description' }] } }) })`,
  ],
])("does not report %s", async (_name, head) => {
  expect(await count(head)).toBe(0);
});

test.each([
  [
    "a description next to a link",
    `{ meta: [{ name: 'description', content: 'Docs' }], link: [{ rel: 'canonical', href: '/' }] }`,
  ],
  [
    "Open Graph meta in a conditional",
    `{ meta: shared ? [] : [{ property: 'og:title', content: 'Docs' }] }`,
  ],
  ["Twitter meta", `{ meta: [{ name: 'twitter:card', content: 'summary' }] }`],
  [
    "a getter returning SEO meta (cgwire/website app/pages/partners.vue:333)",
    `() => ({
  title: t.value.seoTitle,
  meta: [
    { name: 'robots', content: 'noindex' },
    { name: 'description', content: t.value.seoDescription },
    { property: 'og:title', content: t.value.seoTitle },
    { name: 'twitter:card', content: 'summary_large_image' },
  ],
  link: [{ rel: 'stylesheet', href: 'https://fonts.googleapis.com/css2?family=Caveat' }],
})`,
  ],
  [
    "a function body returning SEO meta on one branch",
    `function () {
  if (!page.value) return { title: 'Loading' }
  return { meta: [{ name: 'description', content: page.value.summary }] }
}`,
  ],
])("reports %s", async (_name, head) => {
  expect(await count(head)).toBe(1);
});
