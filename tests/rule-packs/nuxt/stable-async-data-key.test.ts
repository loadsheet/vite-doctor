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
