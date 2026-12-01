import { createHash } from "node:crypto";
import { basename } from "pathe";
import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import {
  createUseFetchMustBeExportedInScannedDir,
  keyedComposableRegistrationRequired,
  preferCreateUseFetch,
} from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

const factoryRules = [preferCreateUseFetch, createUseFetchMustBeExportedInScannedDir];
const allFactoryRules = [...factoryRules, keyedComposableRegistrationRequired];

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

test("uses the configured source directory and Nuxt ignore rules", async () => {
  expect(
    await diagnose(
      {
        "nuxt.config.ts": "export default defineNuxtConfig({ srcDir: 'src/' })",
        ".nuxtignore": "/src/composables/ignored.ts\n",
        "app/composables/old.ts": "export const useOld = () => useFetch('/old')",
        "src/composables/wrapper.ts": "export const useWrapper = () => useFetch('/wrapper')",
        "src/composables/active.ts": "export const useActive = createUseFetch({})",
        "src/composables/ignored.ts": "export const useIgnored = () => useFetch('/ignore')",
        "src/composables/-disabled.ts": "export const useDisabled = () => useFetch('/disabled')",
      },
      "4.4.0",
      allFactoryRules,
    ),
  ).toEqual([["NUXT0027", "wrapper.ts"]]);
});

test("does not infer scan membership from an unreadable compiler option", async () => {
  expect(
    await diagnose(
      {
        "nuxt.config.ts":
          "const compiler = { scan: false }; export default defineNuxtConfig({ compiler })",
        "app/composables/wrapper.ts": "export const useWrapper = () => useFetch('/wrapper')",
        "app/composables/factory.ts": "export const useFactory = createUseFetch({})",
      },
      "4.4.0",
      allFactoryRules,
    ),
  ).toEqual([]);
});

test.each<Record<string, string>>([
  { "nuxt.config.json": '{"compiler":{"scan":false}}' },
  { "nuxt.config.cjs": "module.exports = { compiler: { scan: false } }" },
  {
    "nuxt.config.js": "export default { compiler: { scan: false } }",
    "nuxt.config.ts": "export default defineNuxtConfig({ compiler: { scan: true } })",
  },
  { ".config/nuxt.yaml": "compiler:\n  scan: false\n" },
])("does not assume scanning is enabled for %j", async (config) => {
  expect(
    await diagnose(
      {
        ...config,
        "app/composables/orders.ts": "export const useOrders = () => useFetch('/orders')",
      },
      "4.7.0",
    ),
  ).toEqual([]);
});

test.each<Record<string, string>>([
  {
    "nuxt.config.ts":
      "const compiler = { scan: true }; export default defineNuxtConfig({ compiler })",
  },
  { "layers/empty/nuxt.config.ts": "export default defineNuxtConfig({})" },
])("keeps known non-members outside the scan with %j", async (config) => {
  expect(
    await diagnose(
      {
        ...config,
        "app/app.vue": `<script setup>
import { useOrders } from './utils/orders'
await useOrders(async () => [])
</script>`,
        "app/utils/orders.ts": `import { createUseAsyncData } from '#app/composables/asyncData'
export const useOrders = createUseAsyncData({})`,
        "app/composables/maybe.ts": `import { createUseFetch } from '#app/composables/fetch'
export const useMaybe = createUseFetch({})`,
      },
      "4.7.0",
      allFactoryRules,
    ),
  ).toEqual([
    ["NUXT0022", "orders.ts"],
    ["NUXT0024", "orders.ts"],
  ]);
});

test.each([false, true])("applies Nuxt ignores with a manifest: %s", async (prepared) => {
  const ignoreFile = "/app/composables/ignored.ts\n/app/composables/imported.ts\n";
  expect(
    await diagnose(
      {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ ignorePrefix: '_', ignore: ['**/configured.ts'] })",
        ".nuxtignore": ignoreFile,
        "app/app.vue": `<script setup>
import { useImported } from './composables/imported'
await useImported('/orders')
</script>`,
        "app/composables/active.ts": "export const useActive = () => useFetch('/active')",
        "app/composables/ignored.ts": "export const useIgnored = createUseFetch({})",
        "app/composables/imported.ts": "export const useImported = createUseFetch({})",
        "app/composables/_disabled.ts": "export const useDisabled = createUseFetch({})",
        "app/composables/configured.ts":
          "export const useConfigured = () => useFetch('/configured')",
        ...(prepared && {
          ".nuxt/doctor.manifest.json": JSON.stringify({
            generatedAt: new Date().toISOString(),
            nuxtVersion: "4.4.0",
            appDir: "app",
            compilerScan: true,
            autoImportEnabled: true,
            autoImports: [
              { name: "useFetch", from: "#app/composables/fetch" },
              { name: "createUseFetch", from: "#app/composables/fetch" },
            ],
            layers: [{ root: ".", srcDir: "app", priority: 0, compilerScan: true }],
            appRegistrationIgnore: {
              patterns: ["**/_*.*", "**/configured.ts", ...ignoreFile.trim().split("\n")],
              layerRoots: ["."],
              fileHash: createHash("sha256").update(ignoreFile).digest("hex"),
            },
          }),
        }),
      },
      "4.4.0",
      allFactoryRules,
    ),
  ).toEqual([
    ["NUXT0022", "imported.ts"],
    ["NUXT0024", "imported.ts"],
    ["NUXT0027", "active.ts"],
  ]);
});

test.each([undefined, false])(
  "global scan disablement takes precedence (manifest option: %s)",
  async (compilerScan) => {
    expect(
      await diagnose(
        {
          ".nuxt/doctor.manifest.json": JSON.stringify({
            generatedAt: new Date().toISOString(),
            nuxtVersion: "4.4.0",
            appDir: "app",
            compilerScan,
            autoImportEnabled: true,
            autoImports: [
              { name: "useFetch", from: "#app/composables/fetch" },
              { name: "createUseFetch", from: "#app/composables/fetch" },
            ],
            layers: [
              { root: ".", srcDir: "app", priority: 0, compilerScan: compilerScan !== undefined },
              { root: "layer", srcDir: "layer/app", priority: 1, compilerScan: true },
            ],
            keyedComposables: [{ name: "useManual", source: "layer/app/composables/manual.ts" }],
          }),
          "layer/app/composables/wrapper.ts":
            "export const useWrapper = () => useFetch('/wrapper')",
          "layer/app/composables/factory.ts": "export const useFactory = createUseFetch({})",
          "layer/app/composables/manual.ts": "export const useManual = createUseFetch({})",
        },
        "4.4.0",
        [preferCreateUseFetch, keyedComposableRegistrationRequired],
      ),
    ).toEqual([["NUXT0024", "factory.ts"]]);
  },
);

test("only infers implicit factory bindings when auto-imports are enabled", async () => {
  expect(
    await diagnose(
      {
        "nuxt.config.ts": "export default defineNuxtConfig({ imports: { autoImport: false } })",
        "app/composables/bare.ts": "export const useBare = createUseFetch({})",
        "app/composables/direct.ts": `import { createUseFetch } from '#app/composables/fetch'
export const useDirect = createUseFetch({})`,
      },
      "4.4.0",
      [keyedComposableRegistrationRequired],
    ),
  ).toEqual([["NUXT0024", "bare.ts"]]);
});

test.each([
  ["nuxt.config.cjs", "module.exports = {}"],
  ["nuxt.config.json", "{}"],
])("preserves unknown factory binding evidence with %s", async (file, config) => {
  expect(
    await diagnose(
      {
        [file]: config,
        "app/composables/orders.ts": "export const useOrders = createUseAsyncData({})",
        "app/composables/shadowed.ts": `const createUseAsyncData = () => () => []
export const useShadowed = createUseAsyncData()`,
        "app/utils/outside.ts": "export const useOutside = createUseAsyncData({})",
      },
      "4.7.0",
      [keyedComposableRegistrationRequired],
    ),
  ).toEqual([
    ["NUXT0024", "outside.ts"],
    ["NUXT0024", "shadowed.ts"],
  ]);
});

test.each([
  ["source-only page candidate", undefined, false, false],
  ["source-only router override", "app/router.options/index.ts", false, false],
  ["prepared router override", "app/router.options/index.ts", true, false],
  ["prepared custom app directory override", "app/shell/router.options.ts", true, false],
  ["prepared harmless router options", "app/router.options.ts", true, true],
  ["prepared default router", undefined, true, true],
  ["prepared without resolved routes", undefined, true, false],
  ["prepared with changed page source", undefined, true, false],
  ["prepared without router evidence", undefined, true, false],
] as const)("checks page reachability with %s", async (kind, routerFile, prepared, reports) => {
  const file = "app/composables/ignored.ts";
  const page = "app/pages/index.vue";
  const pageSource = `<script setup>
import { useOrders } from '../composables/ignored'
await useOrders(async () => [])
</script>`;
  const ignore = `/${file}\n`;
  expect(
    await diagnose(
      {
        [file]: `import { createUseAsyncData } from '#app/composables/asyncData'
export const useOrders = createUseAsyncData({})`,
        [page]: pageSource,
        ...(prepared && { "app/pages/[slug].vue": "<template><p>Other page</p></template>" }),
        ".nuxtignore": ignore,
        ...(routerFile && {
          [routerFile]: reports ? "export default {}" : "export default { routes: () => [] }",
        }),
        ...(routerFile?.includes("/shell/") && {
          "nuxt.config.ts": "export default defineNuxtConfig({ dir: { app: 'shell' } })",
        }),
        ...(prepared && {
          ".nuxt/doctor.manifest.json": JSON.stringify({
            generatedAt: new Date(Date.now() + 60_000).toISOString(),
            nuxtVersion: "4.7.0",
            appDir: "app",
            layers: [{ root: ".", srcDir: "app", priority: 0 }],
            pages: [{ path: "/", file: page }],
            routes:
              kind === "prepared without resolved routes"
                ? undefined
                : [
                    {
                      path: "/",
                      file: page,
                      sourceHash: createHash("sha256")
                        .update(
                          kind === "prepared with changed page source" ? "old source" : pageSource,
                        )
                        .digest("hex"),
                    },
                  ],
            routerOptionsFiles:
              kind === "prepared without router evidence"
                ? undefined
                : routerFile
                  ? [routerFile]
                  : [],
            appRegistrationIgnore: {
              patterns: [ignore.trim()],
              layerRoots: ["."],
              fileHash: createHash("sha256").update(ignore).digest("hex"),
            },
          }),
        }),
      },
      "4.7.0",
      allFactoryRules,
    ),
  ).toEqual(
    reports
      ? [
          ["NUXT0022", "ignored.ts"],
          ["NUXT0024", "ignored.ts"],
        ]
      : [],
  );
});

const templateCases: Record<string, string> = {
  "template read with elision enabled": '<button @click="loadOrders(async () => [])" />',
  "template text with elision enabled": '<p title="loadOrders">loadOrders</p>',
};

test.each([
  ["bare", "await useIgnoredOrders(async () => [])", true, false, true],
  [
    "template read with elision enabled",
    "import { useIgnoredOrders as loadOrders } from '#imports'",
    false,
    false,
    true,
  ],
  [
    "template text with elision enabled",
    "import { useIgnoredOrders as loadOrders } from '#imports'",
    false,
    false,
    false,
  ],
  [
    "written",
    "import { useIgnoredOrders as useOrders } from '#imports'\nawait useOrders(async () => [])",
    true,
    false,
    true,
  ],
  [
    "written with injection disabled",
    "import { useIgnoredOrders } from '#imports'\nawait useIgnoredOrders(async () => [])",
    false,
    false,
    true,
  ],
  ["type-only", "import { type useIgnoredOrders } from '#imports'", true, false, false],
  [
    "preserved",
    "import { useIgnoredOrders } from '#imports'\ntype Orders = ReturnType<typeof useIgnoredOrders>",
    true,
    false,
    true,
  ],
  [
    "erased",
    "import { useIgnoredOrders } from '#imports'\ntype Orders = ReturnType<typeof useIgnoredOrders>",
    true,
    false,
    false,
  ],
  [
    "value read with elision enabled",
    "import { useIgnoredOrders } from '#imports'\nawait useIgnoredOrders(async () => [])",
    false,
    false,
    true,
  ],
  ["unreachable", "await useIgnoredOrders(async () => [])", true, false, false],
  [
    "reachable through an ignored helper",
    "await useIgnoredOrders(async () => [])",
    true,
    false,
    true,
  ],
  ["unused", "const value = 1", true, false, false],
  ["keyed", "await useIgnoredOrders(async () => [])", true, true, false],
] as const)(
  "checks ignored factory registration with reference: %s",
  async (kind, caller, autoImportEnabled, keyed, reports) => {
    const file = "app/composables/ignored.ts";
    const helper = kind === "unreachable" || kind === "reachable through an ignored helper";
    const ignoreFile = `/${file}\n/app/composables/draft.ts\n`;
    expect(
      await diagnose(
        {
          "app/app.vue": `<script setup lang="ts">\n${helper ? (kind === "unreachable" ? "" : "import './composables/draft'") : caller}\n</script>${templateCases[kind] ? `\n<template>${templateCases[kind]}</template>` : ""}`,
          ...(helper && { "app/composables/draft.ts": caller }),
          ...((kind === "erased" || kind.endsWith("with elision enabled")) && {
            "nuxt.config.ts":
              "export default defineNuxtConfig({ typescript: { appTsConfig: { compilerOptions: { verbatimModuleSyntax: false } } } })",
          }),
          [file]: `import { createUseAsyncData } from '#app/composables/asyncData'
export const useIgnoredOrders = createUseAsyncData({})`,
          ".nuxtignore": ignoreFile,
          ".nuxt/doctor.manifest.json": JSON.stringify({
            generatedAt: new Date(Date.now() + 60_000).toISOString(),
            nuxtVersion: "4.7.0",
            appDir: "app",
            compilerScan: true,
            autoImportEnabled,
            autoImports: [],
            runtimeAutoImports: [{ name: "useIgnoredOrders", from: "~/composables/ignored" }],
            layers: [{ root: ".", srcDir: "app", priority: 0, compilerScan: true }],
            keyedComposables: keyed ? [{ name: "useIgnoredOrders", source: file }] : [],
            appRegistrationIgnore: {
              patterns: ignoreFile.trim().split("\n"),
              layerRoots: ["."],
              fileHash: createHash("sha256").update(ignoreFile).digest("hex"),
            },
          }),
        },
        "4.7.0",
        allFactoryRules,
      ),
    ).toEqual(
      reports
        ? [
            ["NUXT0022", "ignored.ts"],
            ["NUXT0024", "ignored.ts"],
          ]
        : [],
    );
  },
);

test("does not recommend factories for derived wrappers with opaque fetch options", async () => {
  expect(
    await diagnose(
      {
        "app/composables/derived.ts": `const options = { key: 'orders' }
export function useOrders() {
  const { data } = useFetch('/orders', options)
  return computed(() => data.value ?? [])
}`,
        "app/composables/direct.ts": `const options = { key: 'orders' }
export const useOrders = () => useFetch('/orders', options)`,
      },
      "4.4.0",
    ),
  ).toEqual([["NUXT0027", "direct.ts"]]);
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
