import { expect, test } from "vite-plus/test";
import { relative } from "pathe";
import { noModuleScopeRequestState } from "../../../src/rule-packs/nuxt/rules/nuxt.ts";
import { runRuleFixture } from "../../../src/core/testkit.ts";

async function reported(files: Record<string, string>) {
  const result = await runRuleFixture({
    rule: noModuleScopeRequestState,
    framework: "nuxt",
    files,
  });
  return result.diagnostics
    .map((item) => `${item.file && relative(result.root, item.file)}:${item.range?.line}`)
    .sort();
}

const lastPath = `let lastPath = ''

export function rememberPath() {
  lastPath = useRoute().fullPath
  return lastPath
}
`;
const page = `<script setup lang="ts">
rememberPath()
</script>
<template><div /></template>`;

test("an app with ssr: false has no requests to share module state between (ventic/ventic app/utils/iptv.ts:365)", async () => {
  expect(
    await reported({
      "nuxt.config.ts": "export default defineNuxtConfig({ ssr: false })",
      "app/utils/last-path.ts": lastPath,
      "app/pages/index.vue": page,
    }),
  ).toEqual([]);
});

test("request data in module state still reports when the app renders on the server", async () => {
  expect(
    await reported({ "app/utils/last-path.ts": lastPath, "app/pages/index.vue": page }),
  ).toEqual(["app/utils/last-path.ts:1"]);
});

test("a memoized promise is not request data (rolldown/repl app/composables/npm/cache.ts:5)", async () => {
  expect(
    await reported({
      "app/composables/npm/cache.ts": `const DB_NAME = 'npm-cache'
let dbPromise: Promise<IDBDatabase> | null = null

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  return dbPromise
}

export async function getCached(key: string) {
  const db = await openDB()
  return db.transaction('files').objectStore('files').get(key)
}
`,
      "app/pages/index.vue": `<script setup lang="ts">
const file = await getCached('vue')
</script>
<template><div>{{ file }}</div></template>`,
    }),
  ).toEqual([]);
});

test("a task queue is not request data (double-slash-podcast/website app/utils/sqliteQueue.ts:1)", async () => {
  expect(
    await reported({
      "app/utils/sqliteQueue.ts": `let chain: Promise<unknown> = Promise.resolve();

export function withSqlite<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
`,
      "app/pages/index.vue": `<script setup lang="ts">
const rows = await withSqlite(() => queryCollection('episodes').all())
</script>
<template><div>{{ rows }}</div></template>`,
    }),
  ).toEqual([]);
});

test("a cache of fetched public data keyed by its arguments is not request data (rolldown/repl app/composables/npm/resolve.ts:1)", async () => {
  expect(
    await reported({
      "app/composables/npm/resolve.ts": `const versionCache = new Map<string, string>()

export async function resolveVersion(name: string, specifier: string): Promise<string> {
  const key = \`\${name}@\${specifier}\`
  const cached = versionCache.get(key)
  if (cached) return cached
  const url = \`https://data.jsdelivr.com/v1/packages/npm/\${name}/resolved?specifier=\${encodeURIComponent(specifier)}\`
  const res = await fetch(url)
  const data = await res.json()
  versionCache.set(key, data.version)
  return data.version
}
`,
      "app/pages/index.vue": `<script setup lang="ts">
const version = await resolveVersion('vue', 'latest')
</script>
<template><div>{{ version }}</div></template>`,
    }),
  ).toEqual([]);
});

test("awaited or fetched values built from request input still report", async () => {
  expect(
    await reported({
      "app/utils/user-cache.ts": `let currentUser: unknown
const profiles = new Map<string, unknown>()

export async function loadUser() {
  currentUser = await useRequestFetch()('/api/me')
  return currentUser
}

export async function loadProfile() {
  const route = useRoute()
  profiles.set('current', await $fetch(\`/api/profiles/\${route.params.id}\`))
}
`,
      "app/pages/index.vue": `<script setup lang="ts">
await loadUser()
await loadProfile()
</script>
<template><div /></template>`,
    }),
  ).toEqual(["app/utils/user-cache.ts:1", "app/utils/user-cache.ts:2"]);
});

test("a write only a .client plugin reaches is not shared by SSR requests (Rule-34/App app/composables/usePremiumCloudSync.ts:45)", async () => {
  expect(
    await reported({
      "app/utils/last-path.ts": lastPath,
      "app/plugins/track.client.ts": `export default defineNuxtPlugin(() => {
  rememberPath()
})
`,
    }),
  ).toEqual([]);
});

test.each([
  ["a module const", "", false, "endpoint", ""],
  ["an unknown endpoint", "", true, "unknownEndpoint", ""],
  ["a shadowing let", "let endpoint = '/api/me'", true, "endpoint", ""],
  ["a shadowing parameter", "", true, "endpoint", "endpoint"],
] as const)("an absolute URL exemption respects %s", async (_, local, reports, url, params) => {
  expect(
    await reported({
      "app/plugins/cache.server.ts": `const endpoint = 'https://example.com/public'
let cached: unknown
export default defineNuxtPlugin(async (${params}) => {
  ${local}
  cached = await $fetch(${url})
})`,
    }),
  ).toEqual(reports ? ["app/plugins/cache.server.ts:2"] : []);
});

test.each([
  "Promise.resolve().then(() => locale)",
  "Promise.resolve().then(readLocalLocale)",
  "Promise.resolve().catch(() => locale)",
  "Promise.resolve().finally(() => Promise.reject(locale))",
  "new Promise(resolve => resolve(locale))",
  "new Promise((resolve, reject) => reject(locale))",
  "await readLocale()",
  "await readLocalLocale()",
])("traces explicit request data through %s", async (expression) => {
  expect(
    await reported({
      "app/plugins/cache.server.ts": `let cached: unknown
async function readLocale() { return useRequestHeaders(['accept-language']) }
export default defineNuxtPlugin(async () => {
  const locale = useRequestHeaders(['accept-language'])
  const readLocalLocale = async () => locale
  cached ??= ${expression}
})`,
    }),
  ).toEqual(["app/plugins/cache.server.ts:1"]);
});

test.each([
  "import { rememberPath } from '#imports'; rememberPath()",
  "import * as utils from '../utils/last-path'; utils.rememberPath()",
  "(await import('../utils/last-path')).rememberPath()",
  "import { rememberPath } from '../utils/last-path'; rememberPath()",
])("keeps SSR coverage with %s even alongside a client caller", async (script) => {
  expect(
    await reported({
      "app/utils/last-path.ts": lastPath,
      "app/plugins/track.client.ts": "export default defineNuxtPlugin(() => rememberPath())",
      "app/pages/index.vue": `<script setup lang="ts">${script}</script><template><div /></template>`,
    }),
  ).toEqual(["app/utils/last-path.ts:1"]);
});

test("an independent nested Nuxt app does not inherit the root app's ssr: false", async () => {
  expect(
    await reported({
      "nuxt.config.ts": "export default defineNuxtConfig({ ssr: false })",
      "app/utils/last-path.ts": lastPath,
      "app/pages/index.vue": page,
      "docs/nuxt.config.ts": "export default defineNuxtConfig({ ssr: true })",
      "docs/app/utils/last-path.ts": lastPath,
      "docs/app/pages/index.vue": page,
    }),
  ).toEqual(["docs/app/utils/last-path.ts:1"]);
});

test("an absolute URL with an unresolved parameter can still hold request data", async () => {
  expect(
    await reported({
      "app/utils/profile.ts": `let cached: unknown
export async function loadProfile(id: string) {
  cached ??= await $fetch(\`https://example.com/profiles/\${id}\`)
}`,
      "app/pages/index.vue": `<script setup lang="ts">
await loadProfile(String(useRoute().params.id))
</script><template><div /></template>`,
    }),
  ).toEqual(["app/utils/profile.ts:1"]);
});

test("an exported composable with no traced callers can still hold request data", async () => {
  expect(
    await reported({
      "app/composables/useLastPath.ts": lastPath.replace("rememberPath", "useLastPath"),
    }),
  ).toEqual(["app/composables/useLastPath.ts:1"]);
});

test.each([
  ["import type { TrackingOptions } from '../plugins/track.client'", false],
  ["export type { TrackingOptions } from '../plugins/track.client'", false],
  ["export type * from '../plugins/track.client'", false],
  ["import '../plugins/track.client'", true],
  ["export { default } from '../plugins/track.client'", true],
] as const)("classifies the runtime dependency in %s", async (script, reports) => {
  expect(
    await reported({
      "app/utils/last-path.ts": lastPath,
      "app/plugins/track.client.ts": `export interface TrackingOptions { enabled: boolean }
export default defineNuxtPlugin(() => rememberPath())`,
      "app/utils/tracking.ts": script,
    }),
  ).toEqual(reports ? ["app/utils/last-path.ts:1"] : []);
});

test.each([
  [
    "app/components/PathPanel.client.vue",
    `<script setup lang="ts">rememberPath()</script><template><div /></template>`,
    "app/pages/index.vue",
    `<script setup lang="ts">import PathPanel from '../components/PathPanel.client.vue'</script><template><PathPanel /></template>`,
  ],
  [
    "app/plugins/track.client.ts",
    "export default defineNuxtPlugin(() => rememberPath())",
    "app/plugins/run.ts",
    "import track from './track.client'; export default defineNuxtPlugin(app => track(app))",
  ],
  [
    "app/plugins/track.client.ts",
    "export default defineNuxtPlugin(() => rememberPath())",
    "app/plugins/run.ts",
    "export default defineNuxtPlugin(async app => (await import('~/plugins/track.client')).default(app))",
  ],
])(
  "keeps SSR coverage when %s is imported directly",
  async (client, source, caller, callerSource) => {
    expect(
      await reported({
        "app/utils/last-path.ts": lastPath,
        [client]: source,
        [caller]: callerSource,
      }),
    ).toEqual(["app/utils/last-path.ts:1"]);
  },
);

test.each([
  "readCatalog()",
  "readCatalog().then(catalog => { if (GUARD) return useCookie('catalog').value; return catalog })",
  "readCatalog().finally(() => { if (GUARD) return Promise.reject(useCookie('catalog').value) })",
  "new Promise(resolve => { if (GUARD) resolve(useCookie('catalog').value); else resolve(readCatalog()) })",
  "new Promise(resolve => { if (GUARD) throw useCookie('catalog').value; resolve(readCatalog()) })",
  "(async function () { if (GUARD) this.catalog = 'public'; return readCatalog() })()",
])("traces only SSR-reachable operations in %s", async (expression) => {
  for (const runtime of ["client", "server"]) {
    const guard = `import.meta.${runtime}`;
    expect(
      await reported({
        "app/plugins/cache.server.ts": `let cached: unknown
async function readCatalog() {
  ${expression === "readCatalog()" ? `if (${guard}) return useCookie('catalog').value` : ""}
  return $fetch('https://example.com/public/catalog')
}
export default defineNuxtPlugin(() => {
  cached ??= ${expression.replace("GUARD", guard)}
})`,
      }),
      runtime,
    ).toEqual(runtime === "server" ? ["app/plugins/cache.server.ts:1"] : []);
  }
});

test.each([
  "getCatalog().finally(() => console.log(path))",
  "getCatalog().then(catalog => { console.log(path); return catalog })",
  "new Promise(resolve => { console.log(path); resolve('catalog') })",
  "new Promise(resolve => { { const resolve = console.log; resolve(path) }; resolve('catalog') })",
  "(async () => { console.log(path); return getCatalog() })()",
  "await readCatalog()",
  "getCatalog().then(keepWaiting)",
])("does not mistake a side effect for the result of %s", async (expression) => {
  expect(
    await reported({
      "app/plugins/cache.server.ts": `let cached: unknown
async function getCatalog() { return $fetch('https://example.com/catalog') }
export default defineNuxtPlugin(async () => {
  const path = useRequestURL().pathname
  const readCatalog = async () => { console.log(path); return 'catalog' }
  const keepWaiting = () => getCatalog().then(keepWaiting)
  cached ??= ${expression}
})`,
    }),
  ).toEqual([]);
});

test.each([
  ["an immutable local", "slug: string", "const key = slug.toLowerCase()", "", "key", false],
  ["an unmodified parameter", "key: string", "", "", "key", false],
  ["a reassigned parameter", "key: string", "", "key = 'current'", "key", true],
  [
    "a reassigned part of a composite key",
    "key: string",
    "",
    "key = 'current'; const cacheKey = `${key}@latest`",
    "cacheKey",
    true,
  ],
] as const)(
  "matches the fetch URL and Map key with %s",
  async (_, parameters, local, mutation, key, reports) => {
    expect(
      await reported({
        "app/utils/catalog.ts": `const catalog = new Map<string, unknown>()
export async function loadCatalog(${parameters}) {
  ${local}
  const data = await $fetch(\`https://example.com/catalog/\${key}\`)
  ${mutation}
  catalog.set(${key}, data)
}`,
      }),
    ).toEqual(reports ? ["app/utils/catalog.ts:1"] : []);
  },
);
