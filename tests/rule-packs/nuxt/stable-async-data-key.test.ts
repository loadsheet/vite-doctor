import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { requireStableAsyncDataKey } from "../../../src/rule-packs/nuxt/rules/nuxt/require-stable-async-data-key.ts";

async function run(source: string) {
  const result = await runRuleFixture({
    rule: requireStableAsyncDataKey,
    framework: "nuxt",
    files: { "app/composables/useData.ts": source },
  });
  return result.diagnostics;
}

test.each(["['key' as const]", "key"])("finds an unstable %s before a numeric key", async (key) => {
  const diagnostics = await run(
    `export const useData = () => useFetch('/api/items', { ${key}: Date.now().toString(), 0: true })`,
  );
  expect(diagnostics.map(({ code }) => code)).toEqual(["NUXT0028"]);
});

// wolfstar-project/wolfstar.rocks app/composables/useCommandPermissions.ts:26
test("accepts a useFetch URL getter with an explicit key option", async () => {
  expect(
    await run(`export function useCommandPermissions(guildId: MaybeRefOrGetter<string | null>) {
  const { data, error, pending, refresh } = useFetch<CommandPermissionsResponse>(
    () => \`/api/guilds/\${toValue(guildId)}/command-permissions\`,
    {
      key: computed(() => \`command-permissions:\${toValue(guildId)}\`),
      immediate: toValue(guildId) !== null,
    },
  )
  return { data, error, pending, refresh }
}`),
  ).toEqual([]);
});

// ventic/ventic app/utils/tmdb.ts:597
test("accepts a useAsyncData key getter before the handler", async () => {
  expect(
    await run(`export function useMediaDetail(type: MaybeRefOrGetter<MediaType>, id: MaybeRefOrGetter<string | number>) {
  return useAsyncData(
    () => \`detail-\${toValue(type)}-\${toValue(id)}\`,
    () => fetchDetail(toValue(type), toValue(id)),
  )
}`),
  ).toEqual([]);
});

test.each([
  [
    "useFetch with a URL getter and no key",
    "export function useUser(id) { return useFetch(() => `/api/users/${toValue(id)}`) }",
  ],
  [
    "useFetch with a URL getter and options without a key",
    "export function useUser(id) { return useFetch(() => `/api/users/${toValue(id)}`, { lazy: true }) }",
  ],
  [
    "useAsyncData with only a handler",
    "export function useUser() { return useAsyncData(() => $fetch('/api/user')) }",
  ],
  [
    "useAsyncData with a handler and options",
    "export function useUser() { return useAsyncData(() => $fetch('/api/user'), { lazy: true }) }",
  ],
])("still reports %s in a reusable composable", async (_name, source) => {
  const diagnostics = await run(source);
  expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
    "This keyed composable relies on a generated location key.",
  ]);
});

test.each([
  "const load = () => $fetch('/api/user'); useAsyncData(() => 'user', load)",
  "function load() { return $fetch('/api/user') } useAsyncData(() => 'user', load)",
  "useAsyncData(() => 'user', (() => $fetch('/api/user')) as () => Promise<unknown>)",
  "useAsyncData(() => 'user', getHandler())",
  "const options = { key: 'user' }; useFetch(() => '/api/user', options)",
  "useFetch(() => '/api/user', { key: 'user' } satisfies { key: string })",
  "useFetch(() => '/api/user', { ['key']: 'user' })",
  "useFetch(() => '/api/user', { key: '', ...getOptions() })",
  "useFetch(() => '/api/user', getOptions())",
  "const options = { key: '' }; options.key = 'user'; useFetch(() => '/api/user', options)",
  "useFetch(Date.now().toString(), { key: 'user' })",
  "useFetch('/api/user?at=' + Date.now(), { key: 'user' })",
  "useFetch('/api/user', { key: 'search:' + encodeURIComponent('Date.now()') })",
  "useAsyncData(() => 'search:' + encodeURIComponent('Date.now()'), () => $fetch('/api/user'))",
  "useFetch('/api/user', { key: String(/* Date.now() */ new Date(0)) })",
  "useFetch('/api/user', { key: 'date:' + `${Date.now}` })",
  "useFetch('/api/user', { key: 'search:' + String(/crypto.randomUUID()/) })",
  "useFetch(new Request('https://example.com/api/user', { headers: { 'X-Request-Id': crypto.randomUUID() } }))",
  "useFetch('/api/user', { key: 'search:' + encodeURIComponent('globalThis.Date.now()') })",
])("does not mistake explicit or unknown keys for generated keys: %s", async (body) => {
  expect(await run(`export function useUser() { ${body} }`)).toEqual([]);
});

test.each([
  "useFetch(() => '/api/user', { key: '' })",
  "useFetch(() => '/api/user', { key: undefined })",
  "useFetch(() => '/api/user', undefined)",
  "useFetch(() => '/api/user', { key: () => '' })",
  "useFetch(() => '/api/user', { key: 'user', ['key']: undefined })",
  "useFetch(() => '/api/user', { ...getOptions(), key: '' })",
  "const key = ''; const options = { key }; useFetch(() => '/api/user', options)",
  "const load = () => $fetch('/api/user'); useAsyncData(load, { lazy: true })",
  "useFetch(() => new Request('https://example.com/api/user', { headers: { 'X-Request-Id': crypto.randomUUID() } }))",
  "const request = new Request('https://example.com/api/user', { headers: { 'X-Request-Id': crypto.randomUUID() } }); useFetch(() => { return request }, { key: '' })",
])("reports a proven generated key: %s", async (body) => {
  const diagnostics = await run(`export function useUser() { ${body} }`);
  expect(diagnostics.map(({ message }) => message)).toEqual([
    "This keyed composable relies on a generated location key.",
  ]);
});

test.each([
  "useAsyncData(() => Date.now().toString(), () => $fetch('/api/user'))",
  "const key = () => { return `${Date.now()}` }; useAsyncData(key, () => $fetch('/api/user'))",
  "useFetch(() => '/api/user', { key: () => Date.now().toString() })",
  "useFetch('/api/user', { key: Math.random().toString() })",
  "useFetch('/api/user?at=' + Date.now())",
  "useFetch('/api/user?at=' + Date.now(), { key: '' })",
  "useFetch('/api/user?at=' + Date.now(), { key: undefined })",
  "useFetch(() => '/api/user?at=' + Date.now())",
  "useFetch('/api/user', { key: 'search:' + encodeURIComponent(String(Date.now())) })",
  "useAsyncData(() => 'search:' + encodeURIComponent(String(Date.now())), () => $fetch('/api/user'))",
  "useFetch('/api/user', { key: String(new Date()) })",
  "useFetch('/api/user', { key: crypto.randomUUID() })",
  "useAsyncData('user:' + globalThis.Date.now(), () => $fetch('/api/user'))",
  "useFetch('/api/user', { key: () => String(globalThis.Math.random()) })",
  "useFetch(() => '/api/user?id=' + globalThis.crypto.randomUUID())",
])("reports instability in the actual key: %s", async (body) => {
  const diagnostics = await run(`export function useUser() { ${body} }`);
  expect(diagnostics.map(({ message }) => message)).toEqual([
    "This async data key is dynamic and may not resolve to the same payload entry across builds or prerenders.",
  ]);
});
