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

const seo = `{ meta: [{ name: 'description', content: 'Docs' }] }`;
const title = `{ title: 'Docs' }`;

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
  ["a computed meta key", `{ [meta]: [{ name: 'description', content: 'Docs' }] }`],
  ["a getter returning a title alone", `() => ({ title: t.value.seoTitle })`],
  ["SEO meta in a dead ternary branch", `() => false ? ${seo} : ${title}`],
  ["SEO meta in a dead if branch", `() => { if (!true) return ${seo}; return ${title} }`],
  ["SEO meta after an unconditional return", `() => { return ${title}; return ${seo} }`],
  ["SEO meta after an unconditional throw", `() => { throw error; return ${seo} }`],
  ["SEO meta overridden by finally", `() => { try { return ${seo} } finally { return ${title} } }`],
  ["SEO meta overridden by a throw", `() => { try { return ${seo} } finally { throw error } }`],
  ["SEO meta in an unreachable catch", `() => { try { return ${title} } catch { return ${seo} } }`],
  [
    "SEO meta in a nonmatching switch case",
    `() => { switch ('docs') { case 'blog': return ${seo}; default: return ${title} } }`,
  ],
  ["SEO meta behind a false guard", `() => (false as boolean) && ${seo}`],
  ["SEO meta as a truthy guard, not a result", `() => (${seo}) && ${title}`],
  ["SEO meta behind a truthy fallback", `() => (${title} || ${seo})`],
  ["SEO meta behind a non-nullish fallback", `() => (false ?? ${seo})`],
  ["SEO meta behind a nested false guard", `() => (ready && false) && ${seo}`],
  [
    "SEO meta in an inactive meta array",
    `() => ({ meta: [] || [{ name: 'description', content: 'Hidden' }] })`,
  ],
  ["SEO meta in a skipped loop", `() => { while (false) { return ${seo} } return ${title} }`],
  [
    "SEO meta after a loop with unknown fallthrough",
    `() => { for (;;) { if (ready) return ${title} } return ${seo} }`,
  ],
  [
    "SEO meta after a switch that always returns",
    `() => { switch (page.value) { case 'a': default: return ${title} } return ${seo} }`,
  ],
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
  ["SEO meta in a nullish fallback", `() => page.value.head ?? ${seo}`],
  ["SEO meta behind a logical guard in a block return", `() => { return page.value && ${seo} }`],
  ["SEO meta in a truthy fallback", `() => page.value.head || ${seo}`],
  ["SEO meta on the left of a logical fallback", `() => (${seo} ?? ${title})`],
  ["SEO meta in an unknown ternary branch", `() => ready ? ${seo} : ${title}`],
  [
    "SEO meta on a supported path beside an opaque branch",
    `() => { if (ready) { while (pending()) {} } else { return ${seo} } }`,
  ],
  [
    "SEO meta in a straight-line block with local setup",
    `() => { const summary = page.value.summary; return { meta: [{ name: 'description', content: summary }] } }`,
  ],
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
