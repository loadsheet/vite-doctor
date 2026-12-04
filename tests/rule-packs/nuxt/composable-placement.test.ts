import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.js";
import nuxtRulePack, {
  noComposableInUtils,
  noStatelessComposable,
} from "../../../src/rule-packs/nuxt/rules/nuxt/index.js";
import { getRuleDocuments, rulesCollectionSource } from "../../../docs/rules/source.js";

const utilsRule = "nuxt/structure/no-composable-in-utils";
const statelessRule = "nuxt/structure/no-stateless-composable";

function runNuxt(rule: typeof noComposableInUtils, files: Record<string, string>) {
  return runRuleFixture({ rule, framework: "nuxt", files });
}

test("places setup-bound utils in Recommended and plain composables in Strict only", () => {
  expect(nuxtRulePack.presets.recommended).toContain(utilsRule);
  expect(nuxtRulePack.presets.recommended).not.toContain(statelessRule);
  expect(nuxtRulePack.presets.strict).toEqual(expect.arrayContaining([utilsRule, statelessRule]));
});

test("documents the Strict-only rule with a strict run command", async () => {
  const documents = getRuleDocuments();
  const strict = documents.find((rule) => rule.id === statelessRule)!;
  const recommended = documents.find((rule) => rule.id === utilsRule)!;
  expect(strict.diagnosticCodes).toEqual(["NUXT0078"]);
  expect(recommended.diagnosticCodes).toEqual(["NUXT0077"]);
  expect(await rulesCollectionSource.getItem(strict.key)).toContain(
    `pnpm nuxt doctor --extends auto,nuxt/strict --rules ${statelessRule}`,
  );
  expect(await rulesCollectionSource.getItem(recommended.key)).toContain(
    `pnpm nuxt doctor --rules ${utilsRule}`,
  );
});

test("NUXT0077 reports the documented utils example", async () => {
  const result = await runNuxt(noComposableInUtils, {
    "app/utils/track.ts": `export function trackPageView() {\n  const route = useRoute()\n  onMounted(() => analytics.page(route.fullPath))\n}`,
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]).toMatchObject({
    ruleId: utilsRule,
    code: "NUXT0077",
    severity: "warn",
  });
  expect(result.diagnostics[0]!.why).toContain("trackPageView() calls useRoute()");
  expect(result.diagnostics[0]!.suggestion).toContain("useTrackPageView");
});

const webviewImport = {
  name: "getCurrentWebviewWindow",
  as: "useTauriWebviewWindowGetCurrentWebviewWindow",
  from: "@tauri-apps/api/webviewWindow",
};

test("NUXT0077 resolves wrapped hook bindings but not unrelated member names", async () => {
  const result = await runNuxt(noComposableInUtils, {
    "app/utils/hooks.ts": `import { onMounted } from 'vue'
const events = { onMounted: (callback: () => void) => callback() }
export const runEvent = () => events.onMounted(() => {})
export const mount = () => (onMounted!)(() => {})`,
  });
  expect(result.diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining("mount() calls onMounted()"),
  ]);
});

test.each([
  ["useLazyAsyncData", "'featured', fetchFeatured"],
  ["useLazyFetch", "'/api/featured'"],
  ["useHead", "{ title: 'Featured' }"],
  ["useSeoMeta", "{ title: 'Featured' }"],
])("NUXT0077 recognizes the built-in %s without a manifest", async (name, args) => {
  const result = await runNuxt(noComposableInUtils, {
    "app/utils/featured.ts": `export const getFeatured = () => ${name}(${args})`,
  });
  expect(result.diagnostics.map(({ code, why }) => ({ code, why }))).toEqual([
    { code: "NUXT0077", why: expect.stringContaining(`getFeatured() calls ${name}()`) },
  ]);
});

test("NUXT0077 recognizes default-export and third-party composables in the runtime registry", async () => {
  const result = await runNuxt(noComposableInUtils, {
    ".nuxt/doctor.manifest.json": JSON.stringify({
      generatedAt: new Date().toISOString(),
      appDir: "app",
      autoImportEnabled: true,
      autoImports: [],
      runtimeAutoImports: [
        { name: "default", as: "useCatalog", from: "./app/composables/useCatalog.ts" },
        { name: "default", as: "useLabel", from: "./app/composables/useLabel.ts" },
        { name: "useAsyncData", from: "#app/composables/asyncData" },
        { name: "useQuery", from: "@tanstack/vue-query" },
        { name: "useMotionValue", from: "motion-v" },
        { name: "useLocalHelper", from: "./app/utils/useLocalHelper.ts" },
        { name: "useTypeOnly", from: "@tanstack/vue-query", type: true },
        webviewImport,
      ],
    }),
    "app/composables/useCatalog.ts": `export default () => useAsyncData('catalog', fetchCatalog)`,
    "app/composables/useLabel.ts": `export default (label: string) => label.trim()`,
    "app/utils/featured.ts": `export const getCatalog = () => useCatalog()
export const getQuery = () => useQuery(options)
export const getQueryWithClient = () => useQuery(options, new QueryClient())
export const getPosition = (initial = 0) => useMotionValue(initial)
export const getLabel = () => useLabel(' Featured ')
export const getWindow = () => ${webviewImport.as}()
export const getType = () => useTypeOnly()`,
    "app/utils/useLocalHelper.ts": `export const useLocalHelper = () => 1`,
    "app/utils/local.ts": `export const getLocal = () => useLocalHelper()`,
  });
  expect(result.diagnostics.map(({ code, why }) => ({ code, why }))).toEqual([
    { code: "NUXT0077", why: expect.stringContaining("getCatalog() calls useCatalog()") },
    { code: "NUXT0077", why: expect.stringContaining("getQuery() calls useQuery()") },
    { code: "NUXT0077", why: expect.stringContaining("getQueryWithClient() calls useQuery()") },
  ]);
});

test.each(["~/deps/catalog", "#catalog/catalog.ts"])(
  "NUXT0077 inspects local runtime auto-imports from %s",
  async (from) => {
    const result = await runNuxt(noComposableInUtils, {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: new Date().toISOString(),
        appDir: "app",
        aliases: { "#catalog": "app/deps" },
        autoImportEnabled: true,
        autoImports: [],
        runtimeAutoImports: [
          { name: "useCatalog", from },
          { name: "useAmbiguous", from: "~/deps/ambiguous" },
          { name: "useExact", from: "~/deps/ambiguous.ts", as: "useExactCatalog" },
          { name: "useLabel", from },
          { name: "useAsyncData", from: "#app/composables/asyncData" },
          { name: "useUnknown", from: "#unknown/catalog.ts" },
        ],
      }),
      "app/deps/catalog.ts": `export const useCatalog = () => useAsyncData('catalog', fetchCatalog)
export const useLabel = (label: string) => label.trim()`,
      "app/deps/ambiguous.js": `export const useAmbiguous = () => 1`,
      "app/deps/ambiguous.ts": `export const useAmbiguous = () => useAsyncData('catalog', fetchCatalog)
export const useExact = () => useAsyncData('catalog', fetchCatalog)`,
      "app/utils/catalog.ts": `export const getCatalog = () => useCatalog()
export const getAmbiguous = () => useAmbiguous()
export const getExact = () => useExactCatalog()
export const getLabel = () => useLabel(' Featured ')
export const getUnknown = () => useUnknown()`,
    });
    expect(result.diagnostics.map(({ code, why }) => ({ code, why }))).toEqual([
      { code: "NUXT0077", why: expect.stringContaining("getCatalog() calls useCatalog()") },
      { code: "NUXT0077", why: expect.stringContaining("getExact() calls useExactCatalog()") },
    ]);
  },
);

test("NUXT0077 reports Nuxt head calls only when they use ambient context", async () => {
  const result = await runNuxt(noComposableInUtils, {
    ".nuxt/doctor.manifest.json": JSON.stringify({
      generatedAt: new Date().toISOString(),
      appDir: "app",
      autoImportEnabled: true,
      autoImports: [],
      runtimeAutoImports: [{ name: "useHead", as: "setHead", from: "#app/composables/head" }],
    }),
    "app/utils/head.ts": `import { createHead } from '@unhead/vue/server'
const head = createHead()
const options = { head }
export const setAmbient = () => setHead({ title: 'Catalog' })
export const setExplicit = () => setHead({ title: 'Catalog' }, { head })
export const setWithClientParam = (client: ReturnType<typeof createHead>) => setHead({}, { head: client })
export const setWithUnknownOptions = (options: HeadOptions) => setHead({}, options)
export const setWithUnknownSpread = (opts: HeadOptions) => setHead({}, { head: undefined, ...opts })
export const setWithAlternateSources = (standalone: boolean, nuxt: NuxtApp) =>
  setHead({}, { head: standalone ? head : undefined, nuxt: standalone ? undefined : nuxt })
export const setWithOptions = () => setHead({ title: 'Catalog' }, options)
export const setWithApp = (nuxt: NuxtApp) => setHead({ title: 'Catalog' }, { nuxt })
export const setWithChoice = (standalone: boolean) => setHead({}, { head: standalone ? head : createHead() })
export const setWithUnreachableFallback = () => setHead({}, { head: true ? head : undefined })
export const setWithUndefined = () => setHead({ title: 'Catalog' }, { head: undefined })
export const setWithOverride = () => setHead({ title: 'Catalog' }, { ...options, head: null })
export const setWithOptionalClient = (standalone = false) => setHead({}, { head: standalone ? head : undefined })
export const setWithConditionalOptions = (standalone: boolean) => setHead({}, standalone ? options : {})
export const setWithOptionalApp = (nuxt?: NuxtApp) => setHead({}, { nuxt })
export const setWithDestructuredClient = (opts = {}) => {
  const { head } = opts
  return setHead({}, { head })
}`,
  });
  expect(result.diagnostics.map(({ code, why }) => ({ code, why }))).toEqual(
    [
      "setAmbient",
      "setWithUndefined",
      "setWithOverride",
      "setWithOptionalClient",
      "setWithConditionalOptions",
      "setWithOptionalApp",
      "setWithDestructuredClient",
    ].map((name) => ({
      code: "NUXT0077",
      why: expect.stringContaining(`${name}() calls setHead()`),
    })),
  );
});

test("NUXT0077 bounds head option analysis across shared spreads", async () => {
  const declarations = ["const defaults0 = {}"];
  for (let layer = 1; layer <= 20; layer++) {
    const previous = `defaults${layer - 1}`;
    declarations.push(`const defaults${layer} = { ...${previous}, ...${previous} }`);
  }
  const result = await runNuxt(noComposableInUtils, {
    "app/utils/head.ts": `${declarations.join("\n")}
export const setShallow = () => useHead({ title: 'Catalog' }, defaults3)
export const setDeep = () => useHead({ title: 'Catalog' }, defaults20)`,
  });
  expect(result.diagnostics.map(({ code, why }) => ({ code, why }))).toEqual([
    { code: "NUXT0077", why: expect.stringContaining("setShallow() calls useHead()") },
  ]);
});

test("NUXT0077 ignores unresolved named #imports bindings without a manifest", async () => {
  const result = await runNuxt(noComposableInUtils, {
    "app/utils/useLocalHelper.ts": `export const useLocalHelper = () => 1`,
    "app/utils/featured.ts": `import { useLocalHelper as makeThing } from '#imports'
export const getThing = () => makeThing()`,
  });
  expect(result.diagnostics).toEqual([]);
});

test.each([true, false])(
  "NUXT0077 resolves named #imports bindings (autoImport: %s)",
  async (autoImportEnabled) => {
    const result = await runNuxt(noComposableInUtils, {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: new Date().toISOString(),
        appDir: "app",
        autoImportEnabled,
        autoImports: [],
        runtimeAutoImports: [
          webviewImport,
          { name: "useAsyncData", from: "#app/composables/asyncData" },
        ],
      }),
      "app/utils/featured.ts": `import { ${webviewImport.as}, ${webviewImport.as} as useWindow, useAsyncData as loadData } from '#imports'
export const getWindow = () => ${webviewImport.as}()
export const getAliasedWindow = () => useWindow()
export const getFeatured = () => loadData('featured', fetchFeatured)
export const getImplicit = () => useAsyncData('implicit', fetchFeatured)`,
    });
    expect(result.diagnostics.map(({ code, why }) => ({ code, why }))).toEqual([
      { code: "NUXT0077", why: expect.stringContaining("getFeatured() calls loadData()") },
      ...(autoImportEnabled
        ? [{ code: "NUXT0077", why: expect.stringContaining("getImplicit() calls useAsyncData()") }]
        : []),
    ]);
  },
);

test.each(["source only", "with a Nuxt manifest"])(
  "NUXT0077 ignores the plain auto-import alias in ventic/ventic app/utils/ground.ts:41 (%s)",
  async (inventory) => {
    const result = await runNuxt(noComposableInUtils, {
      "app/utils/ground.ts": `export function rememberGround(colour: string) {
  useTauriWebviewWindowGetCurrentWebviewWindow()
    .setBackgroundColor(colour)
    .catch(() => {})
}`,
      "app/modules/tauri.ts": `import { addImports, defineNuxtModule } from 'nuxt/kit'
export default defineNuxtModule({
  setup() { addImports(${JSON.stringify(webviewImport)}) },
})`,
      ...(inventory === "with a Nuxt manifest"
        ? {
            ".nuxt/doctor.manifest.json": JSON.stringify({
              generatedAt: new Date().toISOString(),
              appDir: "app",
              autoImportEnabled: true,
              autoImports: [
                webviewImport,
                { name: "useAsyncData", from: "#app/composables/asyncData" },
              ],
            }),
          }
        : {}),
      "app/utils/tmdb.ts": `export function useGenres() { return useAsyncData('genres', fetchGenres) }`,
    });
    expect(result.diagnostics.map(({ code, why }) => ({ code, why }))).toEqual([
      { code: "NUXT0077", why: expect.stringContaining("useGenres() calls useAsyncData()") },
    ]);
  },
);

test.each([
  [
    "Nagell/portfolio-nuxt app/utils/seo.ts:2",
    "app/utils/seo.ts",
    `export function getSeoUrls() {
  const { $const } = useNuxtApp()
  const urlCurrent = useRoute().path === '/' ? '' : useRoute().path
  return \`\${$const.page.ORIGIN}\${urlCurrent}\`
}`,
  ],
  [
    "wolfstar-project/wolfstar.rocks app/utils/seo-meta.ts:15",
    "app/utils/seo-meta.ts",
    `export function useSeoMetadata() {
  const { url } = useSiteConfig()
  const route = useRoute()
  return \`\${url}\${route.path}\`
}`,
  ],
])("NUXT0077 explains Nuxt app contexts for %s", async (_label, path, source) => {
  const result = await runNuxt(noComposableInUtils, { [path]: source });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]).toMatchObject({
    code: "NUXT0077",
    why: expect.stringContaining("component setup, a Nuxt plugin, or route middleware"),
  });
});

test.each([
  ["inject", `export const theme = () => inject(ThemeKey)`],
  [
    "a known Vue API explicitly imported via #imports without a manifest",
    `import { onMounted as onReady } from '#imports'
export const track = () => onReady(() => {})`,
  ],
  [
    "provide",
    `import { provide } from 'vue'\nexport function shareTheme(theme: Theme) { provide(ThemeKey, theme) }`,
  ],
  ["a use-prefixed composable", `export function useCart() { return useFetch('/api/cart') }`],
  ["a default export", `export default function () { onUnmounted(() => {}) }`],
])("NUXT0077 reports utils functions that call %s", async (_label, source) => {
  const result = await runNuxt(noComposableInUtils, { "app/utils/setup-bound.ts": source });
  expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0077"]);
});

test("NUXT0077 only asks to move a function that already has the use prefix (vitehub docs utils/framework.ts:33)", async () => {
  const result = await runNuxt(noComposableInUtils, {
    "app/utils/framework.ts": `export function useFramework() {\n  const state = useState('framework', () => null)\n  onMounted(() => {})\n  return state\n}`,
  });
  expect(result.diagnostics[0]!.suggestion).toBe(
    "Move useFramework to composables/ to make its context requirement clear to callers.",
  );
});

test("NUXT0077 names default exports after the file Nuxt derives them from", async () => {
  const result = await runNuxt(noComposableInUtils, {
    "app/utils/track-page.ts": `export default function () { onMounted(() => {}) }`,
  });
  expect(result.diagnostics[0]!.why).toContain("trackPage()");
});

test("NUXT0077 resolves the Nuxt 3 root utils directory", async () => {
  const result = await runRuleFixture({
    rule: noComposableInUtils,
    framework: "nuxt",
    dependencies: { nuxt: "^3.15.0" },
    files: {
      "nuxt.config.ts": "export default defineNuxtConfig({})",
      "utils/track.ts": `export function trackPageView() { onMounted(() => {}) }`,
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0077"]);
});

test("NUXT0077 resolves layer utils directories", async () => {
  const result = await runNuxt(noComposableInUtils, {
    "nuxt.config.ts": "export default defineNuxtConfig({ extends: ['./layers/base'] })",
    "layers/base/nuxt.config.ts": "export default defineNuxtConfig({})",
    "layers/base/app/utils/track.ts": `export function trackPageView() { onMounted(() => {}) }`,
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0077"]);
});

test.each([
  [
    "plain helpers",
    `export function slugify(input: string) { return input.toLowerCase() }\nexport const sum = (a: number, b: number) => a + b`,
  ],
  [
    "Nuxt app-context reads",
    `export function apiBase() { return useRuntimeConfig().public.apiBase }\nexport async function goHome() { await navigateTo('/') ; return useRouter().currentRoute.value }\nexport function cart() { return useState<Item[]>('cart', () => []) }\nexport function plugin() { return useNuxtApp().$plugin }`,
  ],
  ["Pinia store calls", `export function addToCart(item: Item) { useCartStore().add(item) }`],
  ["reactive state creation", `export function counter() { return ref(0) }`],
  [
    "setup-bound calls in nested callbacks",
    `export function createTracker(bus: Bus) { bus.on('page', () => { onMounted(() => {}) }) }`,
  ],
  [
    "context-guarded helpers",
    `export function tryOnMount(fn: () => void) { if (getCurrentInstance()) onMounted(fn); else fn() }`,
  ],
])("NUXT0077 ignores %s in utils", async (_label, source) => {
  const result = await runNuxt(noComposableInUtils, { "app/utils/helpers.ts": source });
  expect(result.diagnostics).toHaveLength(0);
});

test.each([
  ["composables/", "app/composables/track.ts"],
  ["server/utils/", "server/utils/track.ts"],
  ["shared/utils/", "shared/utils/track.ts"],
])("NUXT0077 ignores %s", async (_label, file) => {
  const result = await runNuxt(noComposableInUtils, {
    [file]: `export function trackPageView() { const route = useRoute(); onMounted(() => {}) }`,
  });
  expect(result.diagnostics).toHaveLength(0);
});

test("NUXT0078 reports the documented composables example", async () => {
  const result = await runNuxt(noStatelessComposable, {
    "app/composables/useSlugify.ts": `export function useSlugify(input: string) {\n  return input.toLowerCase().replace(/\\s+/g, '-')\n}`,
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]).toMatchObject({
    ruleId: statelessRule,
    code: "NUXT0078",
    severity: "info",
  });
  expect(result.diagnostics[0]!.suggestion).toContain("rename it to slugify");
});

test.each([
  [
    "module constants",
    `const SEPARATOR = '-'\nexport const useJoin = (parts: string[]) => parts.join(SEPARATOR)`,
  ],
  [
    "plain module helpers",
    `function clamp(n: number) { return Math.min(1, Math.max(0, n)) }\nexport function useClamp(n: number) { return clamp(n) }`,
  ],
  [
    "third-party imports",
    `import { format } from 'date-fns'\nexport function useFormatDate(date: Date) { return format(date, 'yyyy') }`,
  ],
  [
    "JavaScript globals",
    `export function useEncoded(value: string) { return encodeURIComponent(JSON.stringify({ value, at: Date.now() })) }`,
  ],
])("NUXT0078 reports use* helpers that only use %s", async (_label, source) => {
  const result = await runNuxt(noStatelessComposable, { "app/composables/helpers.ts": source });
  expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0078"]);
});

test.each([
  ["Vue reactivity", `export function useCounter() { const count = ref(0); return { count } }`],
  [
    "Vue imports",
    `import { toValue } from 'vue'\nexport function useLabel(value: MaybeRefOrGetter<string>) { return toValue(value).trim() }`,
  ],
  ["other composables", `export function useApi() { return useFetch('/api') }`],
  ["Nuxt utilities", `export function useGoHome() { return () => navigateTo('/') }`],
  [
    "lifecycle hooks in callbacks",
    `export function useLater(fn: () => void) { return () => onMounted(fn) }`,
  ],
  [
    "module-level reactive state",
    `const state = reactive({ open: false })\nexport function useMenu() { return state }`,
  ],
  [
    "module helpers that use Vue",
    `function createState() { return ref(0) }\nexport function useShared() { return createState() }`,
  ],
  [
    "imported project state",
    `import { cartState } from '~/state/cart'\nexport function useCartItems() { return cartState.items }`,
  ],
  [
    "unknown auto-imports",
    `export function useShortcuts() { defineShortcuts({ meta_k: () => {} }) }`,
  ],
  [
    "framework imports",
    `import { storeToRefs } from 'pinia'\nexport function useRefs(store: Store) { return storeToRefs(store) }`,
  ],
  ["non-use exports", `export function slugify(input: string) { return input.toLowerCase() }`],
  ["factory exports", `export const useGlobal = createGlobalState(() => ({ count: 0 }))`],
  ["default exports", `export default function useThing() { return 1 }`],
])("NUXT0078 ignores composables that use %s", async (_label, source) => {
  const result = await runNuxt(noStatelessComposable, { "app/composables/useThing.ts": source });
  expect(result.diagnostics).toHaveLength(0);
});

// harlan-zw/requestindexing.com@fcb173e4 layers/pro-gsc/app/composables/useProGscdump/useProGscdump.ts:39
const toastHelper = `export function showGscdumpErrorToast(message: string) {
  const nuxtApp = useNuxtApp()
  nuxtApp.runWithContext(() => useToast().add({ title: message }))
}`;

test.each([
  ["a relative path", "../../utils/gscdump-toast"],
  ["the ~ alias", "~/utils/gscdump-toast"],
])("NUXT0078 follows project helpers imported through %s", async (_label, source) => {
  const result = await runNuxt(noStatelessComposable, {
    "app/composables/useProGscdump/useProGscdump.ts": `import { showGscdumpErrorToast } from '${source}'
export function useProGscdump() {
  return { fail: (message: string) => showGscdumpErrorToast(message) }
}`,
    "app/utils/gscdump-toast.ts": toastHelper,
  });
  expect(result.diagnostics).toHaveLength(0);
});

test.each(
  ["~", "@", "~~", "@@"].flatMap((alias) => [true, false].map((enabled) => ({ alias, enabled }))),
)(
  "NUXT0078 resolves $alias from each importing file with localLayerAliases=$enabled",
  async ({ alias, enabled }) => {
    const layer = "layers/catalog";
    const target = `${alias.length === 2 ? "app/" : ""}utils/notify`;
    const result = await runNuxt(noStatelessComposable, {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2100-01-01T00:00:00.000Z",
        appDir: "app",
        localLayerAliases: enabled,
        layers: [
          { root: ".", srcDir: "app", priority: 0 },
          { root: layer, srcDir: "app", priority: 1 },
        ],
      }),
      "app/utils/notify.ts": `export const notify = () => 'plain'`,
      [`${layer}/app/utils/notify.ts`]: `export const notify = () => useNuxtApp()`,
      [`${layer}/app/utils/show.ts`]: `import { notify } from '${alias}/${target}'
export const show = () => notify()`,
      [`${layer}/app/composables/useMessage.ts`]: `import { notify } from '${alias}/${target}'
export const useMessage = () => notify()`,
      "app/composables/useMessage.ts": `import { show } from '../../${layer}/app/utils/show'
export const useMessage = () => show()`,
    });
    expect(result.diagnostics.map(({ code }) => code)).toEqual(
      enabled ? [] : ["NUXT0078", "NUXT0078"],
    );
  },
);

test.each([
  { srcDir: "", expected: [] },
  { srcDir: ".", expected: ["NUXT0078"] },
])("NUXT0078 resolves source aliases with srcDir=$srcDir", async ({ srcDir, expected }) => {
  const result = await runNuxt(noStatelessComposable, {
    "nuxt.config.ts": `export default defineNuxtConfig({ srcDir: ${JSON.stringify(srcDir)} })`,
    "app/composables/useMessage.ts": `import { notify } from '~/lib/notify'
export const useMessage = () => notify()`,
    "app/lib/notify.ts": `export const notify = () => useNuxtApp()`,
    "lib/notify.ts": `export const notify = () => 'plain'`,
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(expected);
});

test("NUXT0078 does not assume root aliases when the layer setting is unknown", async () => {
  const result = await runNuxt(noStatelessComposable, {
    "nuxt.config.ts": `export default defineNuxtConfig({
      experimental: { localLayerAliases: process.env.LOCAL_LAYER_ALIASES === 'true' },
    })`,
    "layers/catalog/nuxt.config.ts": `export default defineNuxtConfig({})`,
    "layers/catalog/app/composables/useMessage.ts": `import { notify } from '~/utils/notify'
export const useMessage = () => notify()`,
    "layers/catalog/app/utils/notify.ts": `export const notify = () => useNuxtApp()`,
    "app/utils/notify.ts": `export const notify = () => 'plain'`,
  });
  expect(result.diagnostics).toHaveLength(0);
});

test("NUXT0078 does not assume an imported helper's auto-import is plain", async () => {
  const result = await runNuxt(noStatelessComposable, {
    ".nuxt/doctor.manifest.json": JSON.stringify({
      generatedAt: new Date().toISOString(),
      appDir: "app",
      autoImportEnabled: true,
      autoImports: [{ name: "notify", from: "./app/utils/notify.ts", kind: "app" }],
    }),
    "app/composables/useMessage.ts": `import { show } from '../utils/show'
export const useMessage = () => show()`,
    "app/utils/show.ts": `export const show = () => notify()`,
    "app/utils/notify.ts": `export const notify = () => useNuxtApp()`,
  });
  expect(result.diagnostics).toHaveLength(0);
});

test("NUXT0078 reports composables whose imported project helpers are plain", async () => {
  const result = await runNuxt(noStatelessComposable, {
    "app/composables/useSlug.ts": `import { slugify } from '../utils/slugify'
export function useSlug(input: string) { return slugify(input) }`,
    "app/utils/slugify.ts": `import { trim } from './trim'
export function slugify(input: string) { return trim(input).toLowerCase() }`,
    "app/utils/trim.ts": `import { slugify } from './slugify'
export function trim(input: string) { return input === '' ? slugify('-') : input.trim() }`,
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0078"]);
});

test.each(["#helpers", "project-helpers"])(
  "NUXT0078 follows helpers behind the configured %s Nuxt alias",
  async (alias) => {
    const result = await runNuxt(noStatelessComposable, {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: new Date().toISOString(),
        appDir: "app",
        aliases: { [alias]: "app/utils" },
        autoImportEnabled: true,
        autoImports: [],
      }),
      "app/composables/useMessage.ts": `import { notify, format } from '${alias}/message'
export function useMessage() { return notify() }
export function useFormattedMessage() { return format() }`,
      "app/utils/message.ts": `export const notify = () => useNuxtApp()
export const format = () => 'plain'`,
    });
    expect(result.diagnostics.map(({ why }) => why)).toEqual([
      expect.stringContaining("useFormattedMessage()"),
    ]);
  },
);

test("NUXT0078 does not report a composable whose imported project helper it cannot read", async () => {
  const result = await runNuxt(noStatelessComposable, {
    "app/composables/useSlug.ts": `import { slugify } from '../utils/missing'
export function useSlug(input: string) { return slugify(input) }`,
  });
  expect(result.diagnostics).toHaveLength(0);
});

test("NUXT0078 does not treat an uppercase project namespace as a plain constant", async () => {
  const result = await runNuxt(noStatelessComposable, {
    "app/composables/useMessage.ts": `import * as HELPERS from '../utils/message'
export function useMessage() { return HELPERS.notify() }`,
    "app/utils/message.ts": `export const notify = () => useNuxtApp()`,
  });
  expect(result.diagnostics).toHaveLength(0);
});

test("NUXT0078 follows named export aliases rather than private bindings with the same name", async () => {
  const result = await runNuxt(noStatelessComposable, {
    "app/composables/useToastMessage.ts": `import { notify as showMessage, format } from '../utils/notify'
export function useToastMessage() { return showMessage() }
export function useFormattedMessage() { return format() }`,
    "app/utils/notify.ts": `function notify() { return 'plain' }
function showMessage() { return useNuxtApp() }
export { showMessage as notify, notify as format }`,
  });
  expect(result.diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining("useFormattedMessage()"),
  ]);
});

test("NUXT0078 checks every entry into a project helper cycle for framework APIs", async () => {
  const result = await runNuxt(noStatelessComposable, {
    "app/composables/useMessages.ts": `import { first } from '../utils/first'
import { second } from '../utils/second'
export function useFirst() { return first(false) }
export function useSecond() { return second() }`,
    "app/utils/first.ts": `import { second } from './second'
export function first(recurse) { return recurse ? second() : useNuxtApp() }`,
    "app/utils/second.ts": `import { first } from './first'
export function second() { return first(false) }`,
  });
  expect(result.diagnostics).toHaveLength(0);
});

test("abeldotam/bmad-viewer app/composables/useApi.ts:1 uses Nuxt's global fetch factory", async () => {
  const result = await runNuxt(noStatelessComposable, {
    "app/composables/useApi.ts": `export function useApi() {
  return $fetch.create({})
}`,
    "app/composables/useLocalApi.ts": `const $fetch = { create: (options) => options }
export function useLocalApi() {
  return $fetch.create({})
}`,
  });
  expect(result.diagnostics.map(({ code, file }) => [code, file.split("/").at(-1)])).toEqual([
    ["NUXT0078", "useLocalApi.ts"],
  ]);
});

test("NUXT0078 keeps calls to unresolved auto-imports out of scope without a manifest", async () => {
  const source = `export function useSlug(input: string) { return slugify(input) }`;
  const result = await runNuxt(noStatelessComposable, {
    "app/composables/useSlug.ts": source,
    "app/utils/slugify.ts": `export function slugify(input: string) { return input.toLowerCase() }`,
  });
  expect(result.diagnostics).toHaveLength(0);
});

test("NUXT0078 only inspects composables directories", async () => {
  const result = await runNuxt(noStatelessComposable, {
    "app/utils/useSlugify.ts": `export function useSlugify(input: string) { return input.trim() }`,
    "server/utils/useSlugify.ts": `export function useSlugify(input: string) { return input.trim() }`,
  });
  expect(result.diagnostics).toHaveLength(0);
});

test.each([
  `export function invokeHook(onMounted: () => void) { onMounted() }`,
  `export function invokeHook({ provide }: { provide: () => void }) { provide() }`,
  `export function invokeHook() { if (true) { var onMounted = () => {} } onMounted() }`,
  `export function invokeHook(getCurrentInstance: () => object) { return getCurrentInstance().value }`,
  `export function invokeHook() { const inject = () => 1; return inject() }`,
  `const useValue = () => 1; export function invokeHook() { return useValue() }`,
  `import { onMounted } from 'vue'; export function invokeHook(onMounted: () => void) { onMounted() }`,
])("NUXT0077 respects lexical bindings: %s", async (source) => {
  const result = await runNuxt(noComposableInUtils, { "app/utils/helpers.ts": source });
  expect(result.diagnostics).toHaveLength(0);
});

test.each([
  `export function track() { const instance = getCurrentInstance(); if (instance) console.debug('setup'); return instance.proxy }`,
  `export function track() { const instance = getCurrentInstance(); { const instance = true; if (instance) onMounted(() => {}) } }`,
  `export function track(fn: () => void) { if (getCurrentInstance()) console.debug('setup'); onMounted(fn) }`,
  `export function track(fn: () => void) { if (!getCurrentInstance()) onMounted(fn) }`,
  `export function track(fn: () => void) { getCurrentInstance() || onMounted(fn) }`,
  `export function track(fn: () => void) { getCurrentInstance() ? fn() : onMounted(fn) }`,
  `export function track(fn: () => void) { if (getCurrentInstance() || fn()) onMounted(fn) }`,
  `export function track(getCurrentInstance: () => boolean) { if (getCurrentInstance()) onMounted(() => {}) }`,
  `export function track() { { const onMounted = () => {}; onMounted() } onMounted(() => {}) }`,
])("NUXT0077 reports unprotected setup calls: %s", async (source) => {
  const result = await runNuxt(noComposableInUtils, { "app/utils/helpers.ts": source });
  expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0077"]);
});

test.each([
  `export function track() { const instance = getCurrentInstance(); if (instance) return instance.proxy }`,
  `export function track(fn: () => void) { if (hasInjectionContext()) { provide('key', fn) } }`,
  `export function track(fn: () => void) { getCurrentInstance() && onMounted(fn) }`,
  `export function track(fn: () => void) { !getCurrentInstance() || onMounted(fn) }`,
  `export function track(fn: () => void) { if (!getCurrentInstance()) return; onMounted(fn) }`,
  `export function track(fn: () => void) { const instance = getCurrentInstance(); if (instance) onMounted(fn) }`,
  `export function track(fn: () => void) { getCurrentInstance() ? onMounted(fn) : fn() }`,
])("NUXT0077 accepts protected setup calls: %s", async (source) => {
  const result = await runNuxt(noComposableInUtils, { "app/utils/helpers.ts": source });
  expect(result.diagnostics).toHaveLength(0);
});

test.each([
  `export function useCounter() { { const ref = 'plain' } return ref(0) }`,
  `export function useCounter() { const plain = (ref: string) => ref; return ref(0) }`,
  `export function useCounter() { for (const ref of []) {} return ref(0) }`,
  `export function useCounter() { try {} catch (ref) {} return ref(0) }`,
])("NUXT0078 preserves framework references outside shadows: %s", async (source) => {
  const result = await runNuxt(noStatelessComposable, { "app/composables/useCounter.ts": source });
  expect(result.diagnostics).toHaveLength(0);
});

test.each([
  `export function useCounter(ref: () => number) { return ref() }`,
  `import { ref } from 'vue'; export function useCounter() { const ref = () => 1; return ref() }`,
])("NUXT0078 recognizes genuinely shadowed helpers: %s", async (source) => {
  const result = await runNuxt(noStatelessComposable, { "app/composables/useCounter.ts": source });
  expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0078"]);
});
