import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { preferCachedEventHandler } from "../../../src/rule-packs/nuxt/rules/nuxthub.ts";

async function findings(files: Record<string, string>) {
  const result = await runRuleFixture({ rule: preferCachedEventHandler, framework: "nuxt", files });
  return result.diagnostics.map(({ code }) => code);
}

test("Flo0806/nuxt.care server/tasks/crawl/readme.ts:1 skips a scheduled task", async () => {
  expect(
    await findings({
      "server/tasks/crawl/readme.ts": `export default defineTask({
  meta: { name: 'crawl:readme' },
  async run() {
    const result = await $fetch('/api/crawl', { method: 'POST' })
    return { result }
  },
})`,
    }),
  ).toEqual([]);
});

test("nuxt/nuxt.com server/api/examples/code-explorer/[...path].get.ts:277 reports a public remote fetch", async () => {
  expect(
    await findings({
      "server/api/examples/code-explorer/[...path].get.ts": `async function getRemoteSource(org, repo, branch, dirPath) {
  const rawUrl = \`https://raw.githubusercontent.com/\${org}/\${repo}/\${branch}/\${dirPath}\`
  return await $fetch<string>(rawUrl, { responseType: 'text' })
}
export default defineEventHandler(async (event) => {
  const dirPath = normalizeRoutePath(getRouterParam(event, 'path') || '')
  return await getRemoteSource('nuxt', 'examples', 'main', dirPath)
})`,
    }),
  ).toEqual(["NUXT0063"]);
});

test("BobbyLin23/personal-website server/routes/rss.xml.get.ts:1 skips a prerendered route", async () => {
  const route = `import { queryCollection } from '@nuxt/content/server'
export default defineEventHandler(async (event) => {
  const blogItems = await queryCollection(event, 'blog').where('draft', '=', false).order('date', 'DESC').all()
  return blogItems
})`;
  expect(
    await findings({
      "nuxt.config.ts": `export default defineNuxtConfig({
  nitro: { prerender: { routes: ['/rss.xml', '/rss/blog.xml', '/rss/weekly.xml', '/sitemap.xml'] } },
})`,
      "server/routes/rss.xml.get.ts": route,
      "server/routes/latest.xml.get.ts": route,
    }),
  ).toEqual(["NUXT0063"]);
});

test.each(["prerender: true", "cache: { maxAge: 60 }", "swr: 60", "isr: true"])(
  "skips a route with %s and respects a more specific override",
  async (rule) => {
    const route = `export default defineEventHandler(async () => await $fetch('/catalog'))`;
    const option = rule.split(":")[0];
    expect(
      await findings({
        "nuxt.config.ts": `export default defineNuxtConfig({
  routeRules: { '/api/catalog/**': { ${rule} }, '/api/catalog/fresh': { ${option}: false } },
})`,
        "server/api/catalog/[id].get.ts": route,
        "server/api/catalog/fresh.get.ts": route,
      }),
    ).toEqual(["NUXT0063"]);
  },
);

test("skips request data read in a handler regardless of the event parameter name", async () => {
  expect(
    await findings({
      "server/api/catalog.get.ts": `export default defineEventHandler(async (request) => {
  const language = getRequestHeader(request, 'accept-language')
  return await $fetch('/catalog', { query: { language } })
})`,
    }),
  ).toEqual([]);
});

test("ignores expensive calls in unused helpers", async () => {
  expect(
    await findings({
      "server/api/catalog.get.ts": `async function unused() { return await $fetch('/catalog') }
export default defineEventHandler(() => [])`,
    }),
  ).toEqual([]);
});
