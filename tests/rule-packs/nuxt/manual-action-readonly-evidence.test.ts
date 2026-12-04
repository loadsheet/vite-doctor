import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { noManualActionUseFetch } from "../../../src/rule-packs/nuxt/rules/nuxt/no-manual-action-usefetch.ts";
import { postFetchRequiresReadonlyMarker } from "../../../src/rule-packs/nuxt/rules/nuxt/post-fetch-requires-readonly-marker.ts";

const ruleId = "nuxt/no-manual-action-usefetch";

async function diagnose(script: string, readonlyPaths?: string[]) {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [noManualActionUseFetch],
    config: readonlyPaths ? { rules: { [ruleId]: ["warn", { readonlyPaths }] } } : undefined,
    files: { "app/pages/kpi.vue": `<script setup lang="ts">\n${script}\n</script>` },
  });
  return result.diagnostics.map((diagnostic) =>
    /This [A-Z]+ async-data entry/.test(diagnostic.message) ? "write" : "read",
  );
}

test("accepts an async-data entry marked read-only inline", async () => {
  expect(
    await diagnose(`const { refresh } = useAsyncData('sales', (_app, { signal }) => /* nuxt-doctor: async-data-readonly */ $fetch('/api/kpis/sales', {
  method: 'POST',
  body,
  signal,
}), { immediate: false })`),
  ).toEqual([]);
});

test("recognizes wrapped immediate options on manual POST requests", async () => {
  expect(
    await diagnose(
      `const { execute } = useFetch('/api/items', { ['immediate' as const]: false, method: 'POST' })`,
    ),
  ).toEqual(["read"]);
});

test("keeps a GET proven read-only after an unrelated numeric option", async () => {
  expect(
    await diagnose(
      `const { refresh } = useAsyncData('items', () => $fetch('/api/items', { method: 'GET', 0: true }), { immediate: false })`,
    ),
  ).toEqual([]);
});

test("accepts an async-data entry whose request matches readonlyPaths", async () => {
  expect(
    await diagnose(
      `const { refresh } = useAsyncData('kpis', (_app, { signal }) => $fetch('/api/kpis', { method: 'POST', body, signal }), { immediate: false })`,
      ["/api/kpis"],
    ),
  ).toEqual([]);
});

test("accepts a fetch entry whose POST path is query-like", async () => {
  expect(
    await diagnose(
      `const { execute } = useLazyFetch('/api/npi/launches/query', { method: 'POST', immediate: false, server: false })`,
    ),
  ).toEqual([]);
});

test("accepts a write-like POST covered by readonlyPaths", async () => {
  expect(
    await diagnose(
      `const { execute } = useFetch('/api/reports/run', { method: 'POST', immediate: false })`,
      ["/api/reports/**"],
    ),
  ).toEqual([]);
});

test("accepts a dynamic pathname explicitly covered by readonlyPaths", async () => {
  expect(
    await diagnose(
      `const { execute } = useFetch(\`/\${routePath}\`, { method: 'POST', immediate: false })`,
      ["/**"],
    ),
  ).toEqual([]);
});

test.each([
  [
    "a GET read from a write-like path",
    `const { refresh } = useAsyncData('settings', () => $fetch('/api/settings'), { immediate: false })`,
    ["read"],
  ],
  [
    "a handler with one unproven request",
    `const { refresh } = useAsyncData('kpis', async () => {
  const kpis = await $fetch('/api/kpis', { method: 'POST' })
  const jobs = await $fetch('/api/jobs/trigger', { method: 'POST' })
  return { kpis, jobs }
}, { immediate: false })`,
    ["read"],
  ],
  [
    "a readonlyPaths miss",
    `const { refresh } = useAsyncData('orders', () => $fetch('/api/orders', { method: 'POST' }), { immediate: false })`,
    ["read"],
  ],
  [
    "a write-like POST",
    `const { execute } = useFetch('/api/jobs/trigger', { method: 'POST', immediate: false })`,
    ["write"],
  ],
  [
    "a DELETE marked read-only",
    `const { execute } = useFetch('/api/kpis', { method: 'DELETE', immediate: false, meta: { readonly: true } })`,
    ["write"],
  ],
])("still reports %s", async (_, script, severities) => {
  expect(await diagnose(script, ["/api/kpis"])).toEqual(severities);
});

test("does not infer an HTTP verb from a private field name", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [postFetchRequiresReadonlyMarker],
    files: {
      "app/pages/jobs.vue": `<script setup lang="ts">
class Requests {
  static #POST = 'GET' as const
  static trigger() { return useFetch('/api/jobs/trigger', { method: Requests.#POST }) }
}
Requests.trigger()
</script>`,
    },
  });
  expect(result.diagnostics).toEqual([]);
});

test("write-like POST guidance names the rule option that holds readonlyPaths", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [postFetchRequiresReadonlyMarker],
    files: {
      "app/pages/jobs.vue": `<script setup lang="ts">useFetch('/api/jobs/trigger', { method: 'POST', body })</script>`,
    },
  });
  const fix = result.diagnostics[0]?.suggestion ?? "";
  expect(fix).not.toContain("Nuxt Doctor module");
  expect(fix).toContain("nuxt/post-fetch-requires-readonly-marker");
  expect(fix).toContain("readonlyPaths");
  expect(fix).toContain("nuxt-doctor: async-data-readonly");
});

test.each([
  [
    "a query-like path with a mutating handler method",
    `const { refresh } = useAsyncData('search', () => $fetch('/api/search', { method: 'DELETE' }), { immediate: false })`,
  ],
  [
    "a read-only marker on a mutating handler method",
    `const { refresh } = useAsyncData('user', () => $fetch('/api/user', { method: 'PATCH' }), { immediate: false, meta: { readonly: true } })`,
  ],
  [
    "a handler path in readonlyPaths with a mutating method",
    `const { refresh } = useAsyncData('kpis', () => $fetch('/api/kpis', { method: 'PUT' }), { immediate: false })`,
  ],
  [
    "a query-like path with a dynamic method",
    `const { refresh } = useAsyncData('search', () => $fetch('/api/search', { method: verb }), { immediate: false })`,
  ],
  [
    "handler fetch options from a variable",
    `const { refresh } = useAsyncData('search', () => $fetch('/api/search', requestOptions), { immediate: false })`,
  ],
  [
    "handler fetch options with a spread",
    `const { refresh } = useAsyncData('search', () => $fetch('/api/search', { ...requestOptions, body }), { immediate: false })`,
  ],
  [
    "an explicit method before a spread",
    `const { execute } = useLazyFetch('/api/search', { method: 'GET', ...requestDefaults, immediate: false })`,
  ],
  [
    "a computed option key",
    `const { refresh } = useAsyncData('search', () => $fetch('/api/search', { [methodKey]: 'DELETE' }), { immediate: false })`,
  ],
  [
    "fetch entry options with a spread",
    `const { execute } = useLazyFetch('/api/search', { ...requestDefaults, immediate: false })`,
  ],
])(
  "keeps reporting handler requests that read-only evidence cannot cover: %s",
  async (_, script) => {
    expect(await diagnose(script, ["/api/kpis"])).toEqual(["read"]);
  },
);

test("accepts a query-like path whose method follows a spread", async () => {
  expect(
    await diagnose(
      `const { execute } = useLazyFetch('/api/search', { ...requestDefaults, method: 'POST', immediate: false })`,
    ),
  ).toEqual([]);
});

test("accepts literal computed non-method keys with a read-only method", async () => {
  expect(
    await diagnose(
      `const { execute } = useLazyFetch('/api/search', { method: 'GET', ['body']: body, immediate: false })`,
    ),
  ).toEqual([]);
});

test("treats a literal computed method key as the final method", async () => {
  expect(
    await diagnose(
      `const { execute } = useLazyFetch('/api/search', { method: 'GET', ['method']: 'DELETE', immediate: false })`,
    ),
  ).toEqual(["read"]);
});

test("resolves a no-substitution template computed method key", async () => {
  expect(
    await diagnose(
      `const { execute } = useLazyFetch('/api/search', { method: 'GET', [\`method\`]: 'DELETE', immediate: false })`,
    ),
  ).toEqual(["read"]);
});

test("resolves a no-substitution template computed non-method key", async () => {
  expect(
    await diagnose(
      `const { execute } = useLazyFetch('/api/search', { method: 'GET', [\`body\`]: body, immediate: false })`,
    ),
  ).toEqual([]);
});

test("accepts a deferred GET read refreshed on demand (HugoRCD/f1-league app/pages/leagues/[slug]/races/[raceId].vue:282)", async () => {
  expect(
    await diagnose(`const { data: predictionStatus, refresh: refreshPredictionStatus } = useFetch(
  () => \`/api/leagues/\${leagueId.value}/predictions/\${raceId}/status\`,
  { immediate: false },
)`),
  ).toEqual([]);
});

test("accepts a useAsyncData handler whose only request is a GET read", async () => {
  expect(
    await diagnose(
      `const { refresh } = useAsyncData('members', () => $fetch(\`/api/leagues/\${id}/members\`), { immediate: false })`,
    ),
  ).toEqual([]);
});

test("accepts a deferred GET to the root pathname with a dynamic query", async () => {
  expect(
    await diagnose(
      `const { execute } = useFetch(\`/?page=\${page.value}\`, { baseURL: 'https://catalog.example', immediate: false })`,
    ),
  ).toEqual([]);
});

test("accepts a URL getter with one return and a nested function", async () => {
  expect(
    await diagnose(`const { execute } = useFetch(() => {
  const ids = members.value.map((member) => { return member.id })
  return \`/api/orders?members=\${ids.join(',')}\`
}, { immediate: false })`),
  ).toEqual([]);
});

test.each([
  [
    "a GET to a write-like path",
    `const { execute } = useFetch('/api/jobs/trigger', { immediate: false })`,
  ],
  ["a GET with no static path", `const { execute } = useFetch(url, { immediate: false })`],
  [
    "a GET with a fully dynamic path inside a template",
    `const { execute } = useFetch(\`/\${routePath}\`, { immediate: false })`,
  ],
  [
    "a URL getter that can return a write-like path before its final return",
    `const { execute } = useFetch(() => {
  if (runJob.value) return '/api/jobs/trigger'
  return '/api/orders'
}, { immediate: false })`,
  ],
  [
    "a method supplied by a member named GET",
    `const methods = { GET: 'POST' }
const { execute } = useFetch('/api/orders', { method: methods.GET, immediate: false })`,
  ],
  [
    "a URL supplied by a member expression",
    `const urls = { jobs: '/api/jobs/trigger' }
const { execute } = useFetch(urls.jobs, { immediate: false })`,
  ],
  [
    "a URL getter returning a member expression",
    `const urls = { jobs: '/api/jobs/trigger' }
const { execute } = useFetch(() => urls.jobs, { immediate: false })`,
  ],
  [
    "a handler with one safe GET and one unproven request",
    `const urls = { jobs: '/api/jobs/trigger' }
const { refresh } = useAsyncData('jobs', () => Promise.all([
  $fetch('/api/orders'), $fetch(urls['jobs']),
]), { immediate: false })`,
  ],
])("still reports %s", async (_, script) => {
  expect(await diagnose(script)).toEqual(["read"]);
});
