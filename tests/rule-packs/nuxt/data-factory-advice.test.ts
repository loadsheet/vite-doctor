import { basename } from "pathe";
import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import {
  createUseFetchMustBeExportedInScannedDir,
  keyedComposableRegistrationRequired,
  preferCreateUseFetch,
} from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

const factoryRules = [preferCreateUseFetch, createUseFetchMustBeExportedInScannedDir];

async function diagnose(files: Record<string, string>, version: string, rules = factoryRules) {
  const result = await runProjectFixture({
    framework: "nuxt",
    files,
    dependencies: { nuxt: version },
    rules,
  });

  return result.diagnostics
    .map(({ code, file }) => [code, basename(file)] as const)
    .sort(
      ([code, file], [otherCode, otherFile]) =>
        code.localeCompare(otherCode) || file.localeCompare(otherFile),
    );
}

test("ventic/ventic app/utils/tmdb.ts:749 keeps the data composable outside the compiler scan", async () => {
  const diagnostics = await diagnose(
    {
      "app/utils/tmdb.ts": `export function useEpisodeRatings(id: MaybeRefOrGetter<string | number>, seasons: MaybeRefOrGetter<number[]>) {
      return useAsyncData(
        () => \`ratings-\${toValue(id)}\`,
        async (): Promise<SeasonRatings[]> => [],
      )
    }`,
      "app/utils/tmdb-factory.ts": "export const useEpisodeRatings = createUseAsyncData({})",
    },
    "4.6.2",
  );

  expect(diagnostics).toEqual([["NUXT0022", "tmdb-factory.ts"]]);
});

test("incubrain/foundry layer/modules/blog/runtime/composables/useBlogPosts.ts:8 uses module imports", async () => {
  expect(
    await diagnose(
      {
        "nuxt.config.ts": "export default defineNuxtConfig({ extends: ['./layer'] })",
        "layer/nuxt.config.ts": "export default defineNuxtConfig({})",
        "layer/modules/blog/index.ts": `import { addImports, createResolver } from "@nuxt/kit"
const resolver = createResolver(import.meta.url)
export default defineNuxtModule({
  setup() {
    addImports([
      { name: 'useBlogPosts', from: resolver.resolve('./runtime/composables/useBlogPosts') },
      { name: 'useBlogPostFactory', from: resolver.resolve('./runtime/composables/useBlogPosts') },
    ])
  },
})`,
        "layer/modules/blog/runtime/composables/useBlogPosts.ts": `export const useBlogPosts = () =>
  useFetch<BlogPostSummary[]>('/api/_foundry/blog/posts', {
    key: 'foundry-blog-posts',
    default: () => [],
  })
export const useBlogPostFactory = createUseFetch({})`,
      },
      "4.5.2",
    ),
  ).toEqual([]);
});

test.each(["4.2.2", "4.4.0"])(
  "alexanderop/second-brain-nuxt app/composables/useBacklinks.ts:16 and useRandomNote.ts:21 on Nuxt %s",
  async (version) => {
    const diagnostics = await diagnose(
      {
        "app/composables/useBacklinks.ts": `export function useBacklinks(slug: string) {
  const { data: backlinksIndex } = useAsyncData<BacklinksIndex>(
    "backlinks-index",
    () => $fetch<BacklinksIndex>("/api/backlinks"),
    { default: () => ({}), server: false, lazy: true },
  )
  const backlinks = computed(() => backlinksIndex.value?.[slug] ?? []);
  return { backlinks, hasBacklinks: computed(() => backlinks.value.length > 0) }
}`,
        "app/composables/useRandomNote.ts": `export function useRandomNote() {
  const { data: stems } = useAsyncData("random-note-stems", () =>
    queryCollection("content").select("stem").all(),
  )
  return { navigateToRandomNote: () => navigateTo(stems.value?.[0]) }
}`,
        "app/composables/useOrders.ts": "export const useOrders = () => useFetch('/api/orders')",
      },
      version,
    );

    expect(diagnostics).toEqual(version === "4.4.0" ? [["NUXT0027", "useOrders.ts"]] : []);
  },
);

test("nuxt/nuxt docs/4.api/2.composables/create-use-fetch.md:19 compiles without a Doctor manifest", async () => {
  const diagnostics = await diagnose(
    {
      "app/composables/useAPI.ts": `export const useAPI = createUseFetch({
  baseURL: 'https://api.nuxt.com',
})`,
      "app/composables/nested/useAsyncAPI.ts": "export const useAsyncAPI = createUseAsyncData({})",
      "app/composables/useHiddenAPI.ts": "const useHiddenAPI = createUseFetch({})",
    },
    "4.4.0",
    [...factoryRules, keyedComposableRegistrationRequired],
  );

  expect(diagnostics).toEqual([
    ["NUXT0022", "useHiddenAPI.ts"],
    ["NUXT0024", "useHiddenAPI.ts"],
  ]);
});
