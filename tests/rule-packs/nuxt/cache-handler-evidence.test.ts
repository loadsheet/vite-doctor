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

const publicHandler = `export default defineEventHandler(() => $fetch('/catalog'))`;

const nuxterCardPath = "server/routes/nuxters/[username]/card.png.get.ts";
const nuxterCardHandler = (header = "") => `export default defineEventHandler(async (event) => {
  const username = getRouterParam(event, 'username')
  const html = await $fetch<string>(\`/nuxters/\${username}\`, { responseType: 'text' })
  const image = ogImageFromHtml(html)
  ${header}
  return sendRedirect(event, image, 302)
})`;

test.each(
  ["/nuxters/**", "/nuxters/*/card.png"].flatMap((pattern) => [
    [pattern, "{ '/fr/docs/**': { isr: CONTENT_ISR } }"],
    [
      pattern,
      "Object.fromEntries(L10N_LOCALE_CODES.map(locale => [`/${locale}/docs/**`, { isr: CONTENT_ISR }]))",
    ],
  ]),
)(
  "nuxt/nuxt.com server/routes/nuxters/[username]/card.png.get.ts:9 skips ISR under %s with spread %s",
  async (pattern, spread) => {
    expect(
      await findings({
        "nuxt.config.ts": `const CONTENT_ISR = 3600
const L10N_LOCALE_CODES = ['fr']
export default defineNuxtConfig({
  routeRules: {
    '/docs/**': { isr: CONTENT_ISR },
    ...${spread},
    '${pattern}': { isr: { expiration: 60 * 60, allowQuery: ['period'], passQuery: true } },
    '/api/v1/teams': { isr: 60 * 60 },
  },
})`,
        [nuxterCardPath]: nuxterCardHandler(),
      }),
    ).toEqual([]);
  },
);

test.each([
  ["setResponseHeader(event, 'cache-control', 'public, max-age=3600, s-maxage=3600')", []],
  ["setHeader(event, 'Cache-Control', 'no-store')", []],
  ["setResponseHeader(event, 'content-type', 'text/html')", ["NUXT0063"]],
])(
  "nuxt/nuxt.com server/routes/nuxters/[username]/card.png.get.ts:31 with %s",
  async (header, expected) => {
    expect(await findings({ [nuxterCardPath]: nuxterCardHandler(header) })).toEqual(expected);
  },
);

test.each([
  ["'/api/catalog/**': { cache: { maxAge: 60 } }", []],
  ["'/api/catalog/**': { swr: 60 }", []],
  ["'/api/catalog/**': { isr: true }", []],
  ["'/api/catalog/**': { prerender: true }", ["NUXT0063"]],
  ["'/api/catalog/_': { cache: { maxAge: 60 } }", ["NUXT0063"]],
  ["'/api/catalog/**': { swr: 60 }, '/api/catalog/fresh': { cache: false }", ["NUXT0063"]],
  ["'/api/catalog/**': { swr: 60 }, '/api/Catalog/fresh': { cache: false }", ["NUXT0063"]],
])("requires route-wide coverage with %s", async (rules, expected) => {
  expect(
    await findings({
      "nuxt.config.ts": `export default defineNuxtConfig({ routeRules: { ${rules} } })`,
      "server/api/catalog/[id].get.ts": publicHandler,
    }),
  ).toEqual(expected);
});

test.each([
  [
    "'/api/catalog/fresh': { cache: false }, '/api/catalog/**': { cache: { maxAge: 60 } }",
    ["NUXT0063"],
  ],
  ["...{ '/api/catalog/fresh': { cache: false } }, '/api/catalog/**': { swr: 60 }", ["NUXT0063"]],
  ["...{ '/api/catalog/**': { swr: 60 } }", []],
  ["...{ '/api/catalog/**': { cache: false } }, '/api/catalog/**': { swr: 60 }", []],
])("checks cache coverage with route-rule spreads: %s", async (rules, expected) => {
  expect(
    await findings({
      "nuxt.config.ts": `export default defineNuxtConfig({ routeRules: { ${rules} } })`,
      "server/api/catalog/[id].get.ts": publicHandler,
    }),
  ).toEqual(expected);
});

test.each([
  "routeRules: { ...rules, '/api/catalog/**': { swr: 60 } }",
  "nitro: { routeRules: rules }",
])("abstains when static route-rule coverage is unknown: %s", async (options) => {
  expect(
    await findings({
      "nuxt.config.ts": `const rules = Object.fromEntries([['/api/catalog/fresh', { cache: false }]])
export default defineNuxtConfig({ ${options} })`,
      "server/api/catalog/[id].get.ts": publicHandler,
    }),
  ).toEqual([]);
});

test.each([
  [
    "nitro: { routeRules: { '/api/catalog': { cache: { maxAge: 60 } } } }, routeRules: { '/api/catalog': { cache: false } }",
    [],
  ],
  [
    "routeRules: { '/api/catalog': { cache: false } }, nitro: { routeRules: { '/api/catalog': { cache: { maxAge: 60 } } } }",
    [],
  ],
  [
    "routeRules: { '/api/catalog': { cache: { maxAge: 60 } } }, nitro: { routeRules: { '/api/catalog': { prerender: false } } }",
    ["NUXT0063"],
  ],
])("prioritizes nested Nitro rules: %s", async (options, expected) => {
  expect(
    await findings({
      "nuxt.config.ts": `export default defineNuxtConfig({ ${options} })`,
      "server/api/catalog.get.ts": publicHandler,
    }),
  ).toEqual(expected);
});

test.each([
  ["'/api/catalog': { prerender: true }", "[]", []],
  ["'/api/**': { prerender: true }", "[]", ["NUXT0063"]],
  ["'/api/**': { prerender: true }", "['/api/catalog']", []],
  ["'/api/catalog': { prerender: false }", "['/api/catalog']", ["NUXT0063"]],
])("requires an eligible prerender target with %s and seeds %s", async (rules, seeds, expected) => {
  expect(
    await findings({
      "nuxt.config.ts": `export default defineNuxtConfig({
  routeRules: { ${rules} }, nitro: { prerender: { routes: ${seeds} } },
})`,
      "server/api/catalog.get.ts": publicHandler,
    }),
  ).toEqual(expected);
});

test.each([
  ["prerender: { routes: ['/api/catalog'] }", []],
  ["prerender: { routes: ['/api/catalog'] }, nitro: { prerender: { crawlLinks: true } }", []],
  ["nitro: { prerender: { routes: [] } }, prerender: { routes: ['/api/catalog'] }", ["NUXT0063"]],
  ["prerender: { routes: ['/api/catalog'] }, nitro: { prerender: { ...options } }", ["NUXT0063"]],
])("honors Nuxt prerender seed precedence with %s", async (options, expected) => {
  expect(
    await findings({
      "nuxt.config.ts": `export default defineNuxtConfig({ ${options} })`,
      "server/api/catalog.get.ts": publicHandler,
    }),
  ).toEqual(expected);
});

test.each([
  [{ "/api/catalog/_": { cache: {} } }, ["NUXT0063"]],
  [{ "/api/catalog/**": { cache: {} } }, []],
  [{ "/api/catalog/**": { cache: {} }, "/api/catalog/fresh": { cache: false } }, ["NUXT0063"]],
  [{ "/api/catalog/**": { cache: {} }, "/api/Catalog/fresh": { cache: false } }, ["NUXT0063"]],
  [{ "/api/catalog/**": { cache: {} }, "/api/Catalogue/fresh": { cache: false } }, []],
])("checks coverage of resolved Nitro routes with %j", async (resolvedRouteRules, expected) => {
  const file = "server/api/catalog/[id].get.ts";
  expect(
    await findings({
      [file]: publicHandler,
      "nuxt.config.ts": `import { rules } from './route-rules'
export default defineNuxtConfig({ routeRules: { ...rules } })`,
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2100-01-01T00:00:00.000Z",
        resolvedServerHandlers: [{ file, route: "/api/catalog/:id", method: "get" }],
        resolvedRouteRules,
        routeRulePageMtimes: {},
      }),
    }),
  ).toEqual(expected);
});

test.each([
  [{ "/api/catalog/**": { cache: {} } }, []],
  [{ "/api/catalog/**": { cache: {} }, "/api/catalog/fresh": { cache: false } }, ["NUXT0063"]],
])(
  "checks coverage of registered single-segment wildcards with %j",
  async (resolvedRouteRules, expected) => {
    const file = "server/utils/catalog.ts";
    expect(
      await findings({
        [file]: publicHandler,
        ".nuxt/doctor.manifest.json": JSON.stringify({
          generatedAt: "2100-01-01T00:00:00.000Z",
          resolvedServerHandlers: [{ file, route: "/api/catalog/*", method: "get" }],
          resolvedRouteRules,
          routeRulePageMtimes: {},
        }),
      }),
    ).toEqual(expected);
  },
);

test.each([
  `function loadCatalog(name, request) {
  return $fetch('/catalog', { query: { name, currency: getCookie(request, 'currency') } })
}
function forward(request) { return loadCatalog('all', request) }
export default defineEventHandler(event => forward(event))`,
  `export default defineEventHandler({
  onRequest(event) { event.context.currency = getCookie(event, 'currency') },
  handler() { return $fetch('/catalog') },
})`,
  `const localize = (event, response) => { response.body.currency = getCookie(event, 'currency') }
export default defineEventHandler({
  onBeforeResponse: [localize],
  handler() { return $fetch('/catalog') },
})`,
  `import { localize } from './hooks'
export default defineEventHandler({ onRequest: [localize], handler: () => $fetch('/catalog') })`,
])("skips request-specific or unknown handler behavior: %s", async (source) => {
  expect(await findings({ "server/api/catalog.get.ts": source })).toEqual([]);
});

test("keeps analyzing known public hooks and helpers without an event argument", async () => {
  expect(
    await findings({
      "server/api/catalog.get.ts": `function fromFixture(fixture) {
  return getCookie(fixture, 'currency')
}
const options = {
  onRequest: [() => {}],
  handler() { return $fetch('/catalog', { query: { currency: fromFixture(fixedFixture) } }) },
}
export default defineEventHandler(options)`,
    }),
  ).toEqual(["NUXT0063"]);
});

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
