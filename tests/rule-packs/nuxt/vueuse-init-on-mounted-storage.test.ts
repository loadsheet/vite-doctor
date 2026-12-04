import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture, runRuleFixture } from "../../../src/core/testkit.ts";
import vueUseRulePack, {
  preferUseStorage,
  requireInitOnMountedStorage,
} from "../../../src/rule-packs/nuxt/rules/vueuse.ts";

const ruleId = "vueuse/ssr/require-init-on-mounted-storage";
const vueUseNuxt = { "@vueuse/core": "^14.0.0", "@vueuse/nuxt": "^14.0.0" };
const ssrProject = createProjectFixture({
  framework: "nuxt",
  files: { "app/.gitkeep": "" },
  dependencies: vueUseNuxt,
});
afterAll(() => ssrProject.dispose());

async function lines(files: Record<string, string>) {
  const result = await ssrProject.run({ rule: requireInitOnMountedStorage, files });
  return result.diagnostics.map(
    (diagnostic) => `${diagnostic.file.split("/").pop()}:${diagnostic.range?.line}`,
  );
}

function component(script: string, template = "<div />") {
  return `<script setup lang="ts">\n${script}\n</script>\n<template>${template}</template>\n`;
}

test("is in the VueUse Recommended Preset", () => {
  expect(vueUseRulePack.presets.recommended).toContain(ruleId);
});

test("reports auto-imported storage composables whose value reaches the hydrating render", async () => {
  const result = await ssrProject.run({
    rule: requireInitOnMountedStorage,
    files: {
      "app/components/Kpi.vue": component(
        `const target = useLocalStorage<number | null>('kpi-target', null, { serializer })
const model = computed({ get: () => target.value, set: (value) => { target.value = value } })`,
        "<span>{{ model }}</span>",
      ),
      "app/components/Plan.vue": component(
        `const granularity = useSessionStorage('plan-granularity', 'month')
const label = computed(() => granularity.value === 'week' ? 'Week' : 'Month')`,
        "<h2>{{ label }}</h2>",
      ),
      "app/components/Search.vue": component(
        `const settings = useLocalStorage('search', {})`,
        "<input :value='settings.query'>",
      ),
    },
  });
  expect(result.diagnostics.map((diagnostic) => [diagnostic.file, diagnostic.code])).toEqual([
    [expect.stringContaining("Kpi.vue"), "NUXT0085"],
    [expect.stringContaining("Plan.vue"), "NUXT0085"],
    [expect.stringContaining("Search.vue"), "NUXT0085"],
  ]);
  expect(result.diagnostics[0]).toMatchObject({ ruleId, severity: "warn" });
  expect(result.diagnostics[0]!.suggestion).toContain("initOnMounted: true");
  expect(result.diagnostics[0]!.suggestion).toContain("useCookie()");
});

test("does not assume local member calls have Vue callback timing", async () => {
  expect(
    await lines({
      "app/components/Eager.vue": component(
        `const callbacks = { onMounted: (run: () => void) => run() }
const theme = ref('light')
callbacks.onMounted(() => { theme.value = useLocalStorage('theme', 'light').value })`,
        "<p>{{ theme }}</p>",
      ),
    }),
  ).toEqual(["Eager.vue:4"]);
});

test("does not treat a local computed method as render evidence", async () => {
  expect(
    await lines({
      "app/components/Constant.vue": component(
        `const helpers = { computed: (_read: () => string) => 'light' }
const stored = useLocalStorage('theme', 'light')
const theme = helpers.computed(() => stored.value)`,
        "<p>{{ theme }}</p>",
      ),
    }),
  ).toEqual([]);
});

test("traces numeric storage keys through composable return destructuring", async () => {
  const result = await ssrProject.run({
    rule: requireInitOnMountedStorage,
    files: {
      "app/composables/useTheme.ts": `export function useTheme() { return { 1: useLocalStorage('theme', 'light') } }`,
      "app/components/Theme.vue": component(
        `import { useTheme } from '../composables/useTheme'
const { 1: theme } = useTheme()`,
        "<p>{{ theme }}</p>",
      ),
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.why)).toEqual([
    expect.stringContaining("The server uses the default value"),
  ]);
});

test("reports composables that return or cache storage refs", async () => {
  expect(
    await lines({
      "app/composables/usePersistedState.ts": `const cache: Record<string, any> = {}
function shared(key: string, value: unknown) {
  if (import.meta.server) return ref(value)
  if (!cache[key]) cache[key] = useLocalStorage(key, value)
  return cache[key]
}
export function usePersistedState(key: string, defaults: object) {
  const storage = import.meta.client
    ? useLocalStorage(\`persisted-\${key}\`, defaults, { mergeDefaults: true })
    : ref(defaults)
  const value = computed(() => storage.value)
  return { value, shared: shared(key, defaults) }
}`,
    }),
  ).toEqual(["usePersistedState.ts:4", "usePersistedState.ts:9"]);
});

test("accepts storage initialized on mount and reads outside the hydrating render", async () => {
  expect(
    await lines({
      "app/composables/useTargetUnit.ts": `export function useTargetUnit() {
  const unit = useState('unit', () => 'pieces')
  if (import.meta.client) {
    const stored = useLocalStorage('unit', 'pieces', { initOnMounted: true, writeDefaults: false })
    watch(stored, (value) => { unit.value = value })
  }
  return unit
}`,
      "app/components/Overview.vue": component(
        `const persisted = useLocalStorage('view', {})
const viewMode = ref('list')
function toggle() { persisted.value = { ...persisted.value, viewMode: viewMode.value } }
watch(viewMode, () => { persisted.value = { ...persisted.value, viewMode: viewMode.value } }, { immediate: true })
onMounted(() => { viewMode.value = persisted.value.viewMode ?? 'list' })`,
        "<button @click='persisted = {}'>{{ viewMode }}</button>",
      ),
      "app/components/Deferred.vue": component(
        `onMounted(() => { const draft = useLocalStorage('draft', ''); console.log(draft.value) })`,
      ),
      "app/components/Unknown.vue": component(
        `const draft = useLocalStorage('draft', '', options)
const other = useLocalStorage('other', '', { ...options })`,
        "{{ draft }} {{ other }}",
      ),
      "app/components/Panel.client.vue": component(
        `const open = useLocalStorage('panel-open', false)`,
        "<div v-if='open' />",
      ),
      "server/api/state.ts": `export default defineEventHandler(() => useStorage('cache').getItem('key'))`,
    }),
  ).toEqual([]);
});

test("reports initOnMounted: false and explicit browser storage in useStorage", async () => {
  expect(
    await lines({
      "app/components/Theme.vue": component(
        `import { useStorage as useStore } from '@vueuse/core'
const theme = useLocalStorage('theme', 'light', { initOnMounted: false })
const tab = useStore('tab', 'one', sessionStorage)
const cookieBacked = useStore('cookie-backed', 'one')`,
        "{{ theme }} {{ tab }} {{ cookieBacked }}",
      ),
    }),
  ).toEqual(["Theme.vue:3", "Theme.vue:4"]);
});

test("reports useStorage default storage without @vueuse/nuxt cookie storage", async () => {
  const result = await runRuleFixture({
    rule: requireInitOnMountedStorage,
    framework: "nuxt",
    dependencies: { "@vueuse/core": "^14.0.0" },
    files: {
      "app/components/Theme.vue": component(
        `import { useStorage } from '@vueuse/core'
const theme = useStorage('theme', 'light')
const local = useLocalStorage('local', 'light')`,
        "{{ theme }} {{ local }}",
      ),
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.range?.line)).toEqual([3]);
});

test("ignores Nuxt apps with ssr: false", async () => {
  const files = {
    "nuxt.config.ts": "export default defineNuxtConfig({ ssr: false })",
    "app/components/Kpi.vue": component(
      `const target = useLocalStorage('target', 1)`,
      "{{ target }}",
    ),
  };
  const spa = await runRuleFixture({
    rule: requireInitOnMountedStorage,
    framework: "nuxt",
    dependencies: vueUseNuxt,
    files,
  });
  const ssr = await runRuleFixture({
    rule: requireInitOnMountedStorage,
    framework: "nuxt",
    dependencies: vueUseNuxt,
    files: { ...files, "nuxt.config.ts": "export default defineNuxtConfig({ ssr: true })" },
  });
  expect(spa.diagnostics).toEqual([]);
  expect(ssr.diagnostics).toHaveLength(1);
});

test("prefer-use-storage recommends initOnMounted only in SSR apps", async () => {
  const files = {
    "app/components/Panel.vue": component(`localStorage.getItem('theme')`),
  };
  const ssr = await ssrProject.run({ rule: preferUseStorage, files });
  const spa = await runRuleFixture({
    rule: preferUseStorage,
    framework: "nuxt",
    dependencies: vueUseNuxt,
    files: { ...files, "nuxt.config.ts": "export default defineNuxtConfig({ ssr: false })" },
  });
  expect(ssr.diagnostics[0]!.suggestion).toBe(
    "Use VueUse useLocalStorage() for reactive client storage state. In SSR apps, pass { initOnMounted: true } so the first client render matches the server, or use useCookie() for state the server must render.",
  );
  expect(spa.diagnostics[0]!.suggestion).toBe(
    "Use VueUse useLocalStorage() for reactive client storage state.",
  );
});

test("reads ssr: false from any nuxt.config format and ignores a stale manifest", async () => {
  const kpi = component(`const target = useLocalStorage('target', 1)`, "{{ target }}");
  const run = (files: Record<string, string>) =>
    runRuleFixture({
      rule: requireInitOnMountedStorage,
      framework: "nuxt",
      dependencies: vueUseNuxt,
      files: { "app/components/Kpi.vue": kpi, ...files },
    });
  expect(
    (await run({ "nuxt.config.mjs": "export default defineNuxtConfig({ ssr: false })" }))
      .diagnostics,
  ).toEqual([]);
  expect(
    (
      await run({
        "nuxt.config.ts": "export default defineNuxtConfig({ ssr: false })",
        ".nuxt/doctor.manifest.json": JSON.stringify({ ssr: true }),
      })
    ).diagnostics,
  ).toEqual([]);
});

test("follows ssr: false of the workspace Nuxt app that owns the file", async () => {
  const kpi = component(`const target = useLocalStorage('target', 1)`, "{{ target }}");
  const result = await runRuleFixture({
    rule: requireInitOnMountedStorage,
    framework: "nuxt",
    dependencies: vueUseNuxt,
    files: {
      "pnpm-workspace.yaml": 'packages:\n  - "packages/*"\n',
      "app/components/Kpi.vue": kpi,
      "packages/spa/package.json": JSON.stringify({
        name: "spa",
        dependencies: { nuxt: "^4.0.0", ...vueUseNuxt },
      }),
      "packages/spa/nuxt.config.ts": "export default defineNuxtConfig({ ssr: false })",
      "packages/spa/app/components/Kpi.vue": kpi,
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.file)).toEqual([
    expect.stringMatching(/(?<!packages\/spa\/)app\/components\/Kpi\.vue$/),
  ]);
});

test("matches template references by whole identifier", async () => {
  expect(
    await lines({
      "app/components/Mode.vue": component(
        `const theme = useLocalStorage('theme', 'light')\nconst themeMode = ref('auto')`,
        "{{ themeMode }} {{ settings.theme }}",
      ),
    }),
  ).toEqual([]);
});

test("explains that explicit browser storage throws during server rendering", async () => {
  const result = await ssrProject.run({
    rule: requireInitOnMountedStorage,
    files: {
      "app/components/Tab.vue": component(
        `import { useStorage } from '@vueuse/core'\nconst tab = useStorage('tab', 'one', sessionStorage)`,
        "{{ tab }}",
      ),
    },
  });
  expect(result.diagnostics[0]!.why).toContain(
    "sessionStorage, which does not exist on the server",
  );
  expect(result.diagnostics[0]!.suggestion).toContain(
    "useSessionStorage(key, value, { initOnMounted: true })",
  );
});

test("only reports explicit browser storage when the call can run on the server", async () => {
  expect(
    await lines({
      "app/components/ClientGuard.vue": component(
        `import { useStorage } from '@vueuse/core'
if (import.meta.client) useStorage('draft', '', localStorage)`,
      ),
      "app/components/EventOnly.vue": component(
        `import { useStorage } from '@vueuse/core'
function saveDraft() { useStorage('draft', '', localStorage) }`,
        '<button @click="saveDraft" />',
      ),
      "app/components/EventAndSetup.vue": component(
        `import { useStorage } from '@vueuse/core'
function saveDraft() { useStorage('draft', '', localStorage) }
saveDraft()`,
        '<button @click="saveDraft" />',
      ),
      "app/components/SetupOnly.vue": component(
        `import { useStorage } from '@vueuse/core'
useStorage('draft', '', localStorage)`,
      ),
    }),
  ).toEqual(["EventAndSetup.vue:3", "SetupOnly.vue:3"]);
});

test("traces explicit storage through SSR entries, eager calls, and rendered getters", async () => {
  const storage = "useStorage('theme', 'light', localStorage)";
  const vueUse = "import { useStorage } from '@vueuse/core'";
  const result = await ssrProject.run({
    rule: requireInitOnMountedStorage,
    files: {
      "app/components/Options.vue": `<script>
${vueUse}
import { defineComponent } from 'vue'
export default defineComponent({ setup() { ${storage}; return {} }, mounted() { ${storage} } })
</script><template><div /></template>`,
      "app/plugins/theme.ts": `${vueUse}\nexport default defineNuxtPlugin(() => { ${storage} })`,
      "app/plugins/other.client.ts": `${vueUse}\nexport default defineNuxtPlugin(() => { ${storage} })`,
      "app/pages/index.vue": component(`useTheme()`),
      "app/composables/useTheme.ts": `${vueUse}\nexport function useTheme() { return ${storage} }`,
      "app/components/Eager.vue": component(`${vueUse}\n(() => { ${storage} })()`),
      "app/components/Computed.vue": component(
        `${vueUse}\nconst theme = computed(() => { ${storage}; return 'light' })`,
        "{{ theme }}",
      ),
      "app/components/Deferred.vue": component(
        `
import { isClient, useStorage } from '@vueuse/core'
const theme = computed(() => ${storage})
const useOnlyOnClient = () => ${storage}
if (isClient) useOnlyOnClient()
function save() { ${storage} }
function register(fn: () => void) { onMounted(fn) }
register(save)`,
        `<ClientOnly>{{ theme }}</ClientOnly><div>{{ register(save) }}</div>`,
      ),
    },
  });
  expect(result.diagnostics.map(({ file }) => file.split("/").pop())).toEqual([
    "Computed.vue",
    "Eager.vue",
    "Options.vue",
    "useTheme.ts",
    "theme.ts",
  ]);
  expect(result.diagnostics.every(({ why }) => why?.includes("server rendering throws"))).toBe(
    true,
  );
});

test("keeps render mismatch guidance for a client-guarded storage read", async () => {
  const result = await ssrProject.run({
    rule: requireInitOnMountedStorage,
    files: {
      "app/components/Draft.vue": component(
        `import { useStorage } from '@vueuse/core'
const draft = import.meta.client ? useStorage('draft', '', localStorage) : ''`,
        "{{ draft }}",
      ),
    },
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]!.why).toContain("hydration mismatch");
});

test("only exempts short-circuit storage reads whose right side cannot run on the server", async () => {
  expect(
    await lines({
      "app/components/ShortCircuit.vue": component(
        `import { isClient, useStorage } from '@vueuse/core'
import.meta.server || useStorage('server-or', '', localStorage)
isClient && useStorage('client-and', '', localStorage)
!isClient || useStorage('not-client-or', '', localStorage)
isClient || useStorage('client-or', '', localStorage)`,
      ),
    }),
  ).toEqual(["ShortCircuit.vue:6"]);
});

test("recognizes wrapped computed VueUse namespace guards", async () => {
  expect(
    await lines({
      "app/components/NamespaceGuard.vue": component(
        `import * as vueuse from '@vueuse/core'
import { useStorage } from '@vueuse/core'
if (vueuse['isClient' as const]) useStorage('guarded', '', localStorage)
useStorage('unguarded', '', localStorage)`,
      ),
    }),
  ).toEqual(["NamespaceGuard.vue:5"]);
});

test("recognizes bound VueUse guards and SSR expressions in templates with aliases", async () => {
  const handler = `import { useStorage } from '@vueuse/core'
function save() { useStorage('draft', '', localStorage); return [] }`;
  expect(
    await lines({
      "app/components/VueUseGuard.vue": component(
        `import { isClient as browser, useStorage } from '@vueuse/core'
if (browser) useStorage('draft', '', window.localStorage)`,
      ),
      "app/components/ShadowedImport.vue": component(
        `import { isClient as browser, useStorage } from '@vueuse/core'
{ const browser = true; if (browser) useStorage('draft', '', window.localStorage) }`,
      ),
      "app/components/DeferredWithAliases.vue": component(
        handler,
        '<button @click="save" /><li v-for="(row, index) in rows" /><Child v-slot="{ label }" />',
      ),
      "app/components/RenderedLoop.vue": component(
        handler,
        '<button @click="save" /><li v-for="(row, index) in save()" />',
      ),
      "app/components/Uncalled.vue": component(handler),
    }),
  ).toEqual(["RenderedLoop.vue:3", "ShadowedImport.vue:3"]);
});

test("recognizes composed client guards for explicit storage", async () => {
  expect(
    await lines({
      "app/components/Alias.vue": component(
        `import { isClient as browser, useStorage } from '@vueuse/core'
const canRead = browser
if (canRead) useStorage('draft', '', localStorage)`,
      ),
      "app/components/Mounted.vue": component(
        `import { useMounted, useStorage } from '@vueuse/core'
const mounted = useMounted()
if (mounted.value) useStorage('draft', '', localStorage)`,
      ),
      "app/components/EarlyExit.vue": component(
        `import { useStorage } from '@vueuse/core'
function save() {
  if ('undefined' === typeof localStorage) return
  useStorage('draft', '', localStorage)
}
save()`,
      ),
    }),
  ).toEqual([]);
});

test("does not trust client guard names or a shadowed browser global", async () => {
  expect(
    await lines({
      "app/components/NamedGuard.vue": component(
        `import { useStorage } from '@vueuse/core'
function isClient() { return true }
if (isClient()) useStorage('draft', '', localStorage)`,
      ),
      "app/components/ShadowedGlobal.vue": component(
        `import { useStorage } from '@vueuse/core'
const window = {}
if (typeof window !== 'undefined') useStorage('draft', '', localStorage)`,
      ),
      "app/components/GlobalGuard.vue": component(
        `import { useStorage } from '@vueuse/core'
if (typeof window !== 'undefined') useStorage('draft', '', localStorage)`,
      ),
    }),
  ).toEqual(["NamedGuard.vue:4", "ShadowedGlobal.vue:4"]);
});

test("does not exempt a DOM listener also referenced by SSR template expressions", async () => {
  const script = `import { useStorage } from '@vueuse/core'
function eventName() { useStorage('draft', '', localStorage); return 'save' }`;
  expect(
    await lines({
      "app/components/DynamicEvent.vue": component(
        script,
        '<button @click="eventName" /><Child @[eventName()]="eventName" />',
      ),
      "app/components/CustomDirective.vue": component(
        script,
        '<button @click="eventName" /><div v-observe="eventName()" />',
      ),
      "app/components/DeferredEvents.vue": component(
        script,
        '<button @click="eventName" @focus="eventName(); eventName()" />',
      ),
    }),
  ).toEqual(["CustomDirective.vue:3", "DynamicEvent.vue:3"]);
});

test("skips local or other-package bindings and functions only run on mount", async () => {
  expect(
    await lines({
      "app/components/Local.vue": component(
        `function useLocalStorage(key: string, value: string) { return ref(value) }\nconst draft = useLocalStorage('draft', '')`,
        "{{ draft }}",
      ),
      "app/components/Imported.vue": component(
        `import { useLocalStorage } from '~/utils/storage'\nconst draft = useLocalStorage('draft', '')`,
        "{{ draft }}",
      ),
      "app/components/Init.vue": component(
        `const init = () => useLocalStorage('key', '')\nonMounted(init)`,
      ),
    }),
  ).toEqual([]);
});

test("skips computed values that never render and console reads", async () => {
  expect(
    await lines({
      "app/components/Click.vue": component(
        `const stored = useLocalStorage('mode', 'a')\nconst label = computed(() => stored.value)\nfunction onClick() { alert(label.value) }`,
        "<button @click='onClick'>Go</button>",
      ),
      "app/components/Debug.vue": component(
        `const debug = useLocalStorage('debug', false)\nconsole.info(debug.value)`,
      ),
    }),
  ).toEqual([]);
});

test("only counts rendered template expressions and effects that assign state", async () => {
  expect(
    await lines({
      "app/components/Text.vue": component(
        `const theme = useLocalStorage('theme', 'light')`,
        "<span>theme</span>",
      ),
      "app/components/Log.vue": component(
        `const draft = useLocalStorage('draft', '')\nwatchEffect(() => console.log(draft.value))`,
      ),
      "app/components/Label.vue": component(
        `const stored = useLocalStorage('count', 1)\nconst label = ref('')\nwatchEffect(() => { label.value = String(stored.value) })`,
        "{{ label }}",
      ),
    }),
  ).toEqual(["Label.vue:2"]);
});

test("handles quoted ssr keys, discarded calls and effects that only write locals", async () => {
  const spa = await runRuleFixture({
    rule: requireInitOnMountedStorage,
    framework: "nuxt",
    dependencies: vueUseNuxt,
    files: {
      "nuxt.config.ts": `export default defineNuxtConfig({ "ssr": false })`,
      "app/components/Kpi.vue": component(
        `const target = useLocalStorage('target', 1)`,
        "{{ target }}",
      ),
    },
  });
  expect(spa.diagnostics).toEqual([]);
  expect(
    await lines({
      "app/components/Consent.vue": component(`useLocalStorage('analytics-consent', false)`),
      "app/components/Trim.vue": component(
        `const stored = useLocalStorage('name', '')\nwatchEffect(() => { let value = stored.value; value = value.trim() })`,
      ),
    }),
  ).toEqual([]);
});

test("keeps lexical auto-imports separate from nested shadowing", async () => {
  expect(
    await lines({
      "app/components/Scope.vue": component(
        `function helper() { const useLocalStorage = () => ref('local'); return useLocalStorage() }
const stored = useLocalStorage('theme', 'light')`,
        "{{ stored }}",
      ),
    }),
  ).toEqual(["Scope.vue:3"]);
});

test("keeps explicit VueUse imports separate from nested shadowing", async () => {
  expect(
    await lines({
      "app/components/ExplicitScope.vue": component(
        `import { useLocalStorage } from '@vueuse/core'
function helper() { const useLocalStorage = () => ref('local'); return useLocalStorage() }
const stored = useLocalStorage('theme', 'light')`,
        "{{ stored }}",
      ),
    }),
  ).toEqual(["ExplicitScope.vue:4"]);
});

test("follows helpers invoked through deferred wrapper callbacks", async () => {
  expect(
    await lines({
      "app/components/DeferredHelper.vue": component(
        `const init = () => useLocalStorage('draft', '')
onMounted(() => init())`,
      ),
    }),
  ).toEqual([]);
});

test("reports effects that assign a rendered plain local", async () => {
  expect(
    await lines({
      "app/components/PlainEffect.vue": component(
        `let label = ''
const stored = useLocalStorage('label', '')
watchEffect(() => { label = stored.value })`,
        "{{ label }}",
      ),
    }),
  ).toEqual(["PlainEffect.vue:3"]);
});

test("only skips default useStorage() when the owning package has @vueuse/nuxt", async () => {
  const result = await runRuleFixture({
    rule: requireInitOnMountedStorage,
    framework: "nuxt",
    dependencies: { "@vueuse/core": "^14.0.0" },
    files: {
      "pnpm-workspace.yaml": 'packages:\n  - "packages/*"\n',
      "packages/other/package.json": JSON.stringify({
        name: "other",
        dependencies: { "@vueuse/nuxt": "^14.0.0" },
      }),
      "app/components/Theme.vue": component(
        `import { useStorage } from '@vueuse/core'\nconst theme = useStorage('theme', 'light')`,
        "{{ theme }}",
      ),
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.range?.line)).toEqual([3]);
});

test("tells setup stores to return storage refs through skipHydrate()", async () => {
  const result = await ssrProject.run({
    rule: requireInitOnMountedStorage,
    files: {
      // https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/stores/shoppingCart.ts#L6
      "app/stores/shoppingCart.ts": `import { useLocalStorage } from '@vueuse/core'
export const useShoppingCartStore = defineStore('shoppingCart', () => {
  const localStorage = useLocalStorage<ShoppingCartItem[]>('shoppingCart', [])
  const { items, count } = useCart<ShoppingCartItem>({ items: localStorage })
  return { items, count }
})`,
      "app/stores/theme.ts": `import { defineStore as createStore } from 'pinia'
export const useThemeStore = createStore('theme', function () {
  const theme = useLocalStorage('theme', 'light', { initOnMounted: true })
  return { theme }
})`,
      "app/components/Search.vue": component(
        `const settings = useLocalStorage('search', {})`,
        "<input :value='settings.query'>",
      ),
    },
  });
  expect(
    result.diagnostics.map((diagnostic) => [
      diagnostic.file.split("/").pop(),
      diagnostic.range?.line,
    ]),
  ).toEqual([
    ["Search.vue", 2],
    ["shoppingCart.ts", 3],
    ["theme.ts", 3],
  ]);
  const [component_, cart, theme] = result.diagnostics;
  expect(component_!.suggestion).toContain("initOnMounted: true");
  expect(component_!.suggestion).not.toContain("skipHydrate");
  expect(cart!.why).toContain("If the returned state exposes that ref");
  expect(theme!.why).toContain("Pinia hydration writes the server's default value");
  for (const store of [cart!, theme!]) expect(store.suggestion).toContain("skipHydrate()");
});

test("keeps the component message for options stores and plain composables", async () => {
  const result = await ssrProject.run({
    rule: requireInitOnMountedStorage,
    files: {
      "app/composables/useCart.ts": `export function useCart() {
  const items = useLocalStorage('cart', [])
  return { items }
}`,
      "app/stores/options.ts": `export const useOptionsStore = defineStore('options', {
  state: () => ({ draft: useLocalStorage('draft', '') }),
})`,
      "app/stores/local.ts": `function defineStore(id: string, setup: () => unknown) { return setup }
export const useLocalStore = defineStore('local', () => {
  const draft = useLocalStorage('draft', '')
  return { draft }
})`,
    },
  });
  expect(result.diagnostics).toHaveLength(3);
  for (const diagnostic of result.diagnostics) {
    expect(diagnostic.suggestion).toContain("initOnMounted: true");
    expect(diagnostic.suggestion).not.toContain("skipHydrate");
  }
});

test("accepts setup stores that return storage refs through skipHydrate()", async () => {
  expect(
    await lines({
      "app/stores/cart.ts": `import { skipHydrate } from 'pinia'
export const useCartStore = defineStore('cart', () => {
  const items = useLocalStorage('cart', [])
  const count = computed(() => items.value.length)
  return { items: skipHydrate(items), count }
})`,
      "app/stores/color.ts": `import { skipHydrate } from 'pinia'
export const useColorStore = defineStore('color', () => {
  return { lastColor: skipHydrate(useLocalStorage('lastColor', 'red')) }
})`,
    }),
  ).toEqual([]);
});

test("distinguishes browser globals, private refs, and returned Pinia state", async () => {
  const result = await ssrProject.run({
    rule: requireInitOnMountedStorage,
    files: {
      "app/stores/browser.ts": `import { defineStore, skipHydrate } from 'pinia'
import { useStorage } from '@vueuse/core'
export const useBrowserStore = defineStore('browser', () => ({
  tab: skipHydrate(useStorage('tab', 'one', sessionStorage, { initOnMounted: true })),
}))`,
      "app/stores/private.ts": `import { defineStore } from 'pinia'
export const usePrivateStore = defineStore('private', () => {
  const theme = useLocalStorage('theme', 'light')
  return { isDark: computed(() => theme.value === 'dark') }
})`,
    },
  });
  expect(result.diagnostics).toHaveLength(2);
  expect(result.diagnostics[0]!.why).toContain("receives sessionStorage");
  expect(result.diagnostics[1]!.why).toContain("hydration mismatch");
  expect(result.diagnostics[1]!.suggestion).not.toContain("skipHydrate");
});

test("requires a synchronous mark on the returned ref and a genuine Pinia helper", async () => {
  const result = await runRuleFixture({
    rule: requireInitOnMountedStorage,
    framework: "nuxt",
    dependencies: vueUseNuxt,
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2100-01-01T00:00:00.000Z",
        autoImportEnabled: true,
        autoImports: [
          { name: "defineStore", from: "pinia" },
          { name: "skipHydrate", from: "~/utils/identity" },
          { name: "skipHydrate", as: "protect", from: "pinia" },
          { name: "useLocalStorage", from: "@vueuse/core" },
        ],
      }),
      "app/stores/deferred.ts": `import { skipHydrate } from 'pinia'
export const useDeferred = defineStore('deferred', () => {
  const items = useLocalStorage('deferred', [])
  onMounted(() => skipHydrate(items))
  return { items }
})`,
      "app/stores/otherRef.ts": `import { skipHydrate } from 'pinia'
export const useOther = defineStore('other', () => {
  const items = useLocalStorage('other', [])
  { const items = ref([]); skipHydrate(items) }
  return { items }
})`,
      "app/stores/shadow.ts": `import { skipHydrate } from 'pinia'
export const useShadow = defineStore('shadow', () => {
  const skipHydrate = (value) => value
  const items = useLocalStorage('shadow', [])
  skipHydrate(items)
  return { items }
})`,
      "app/stores/registry.ts": `import { skipHydrate as skip } from '#imports'
export const useRegistry = defineStore('registry', () => {
  const first = useLocalStorage('first', [])
  const second = useLocalStorage('second', [])
  skipHydrate(first)
  skip(second)
  return { first, second }
})`,
      "app/stores/protected.ts": `import { protect as mark } from '#imports'
export const useProtected = defineStore('protected', () => {
  const items = useLocalStorage('protected', [])
  mark(items)
  return { items }
})`,
      "app/stores/implicit.ts": `export const useImplicit = defineStore('implicit', () => {
  const items = useLocalStorage('implicit', [])
  return { items: protect(items) }
})`,
    },
  });
  expect(result.project.nuxt?.autoImportsAuthoritative).toBe(true);
  expect(
    result.diagnostics.map(
      (diagnostic) => `${diagnostic.file.split("/").pop()}:${diagnostic.range?.line}`,
    ),
  ).toEqual(["deferred.ts:3", "otherRef.ts:3", "registry.ts:3", "registry.ts:4", "shadow.ts:4"]);
});

test("reports a rendered store ref even when skipHydrate protects it from the payload", async () => {
  const result = await ssrProject.run({
    rule: requireInitOnMountedStorage,
    files: {
      "app/stores/color.ts": `import { defineStore, skipHydrate } from 'pinia'
export const useColor = defineStore('color', () => ({
  lastColor: skipHydrate(useLocalStorage('lastColor', 'red')),
  other: skipHydrate(useLocalStorage('other', 'green')),
  deferred: skipHydrate(useLocalStorage('deferred', 'blue', { initOnMounted: true })),
  1: skipHydrate(useLocalStorage('numeric', 'yellow')),
}))`,
      "app/components/Color.vue": component(
        `import { useColor } from '../stores/color'
const store = useColor()`,
        "<p>{{ store.lastColor }} {{ store.deferred }} {{ store[1] }}</p>",
      ),
    },
  });
  expect(
    result.diagnostics
      .map((diagnostic) => diagnostic.range?.line ?? 0)
      .toSorted((left, right) => left - right),
  ).toEqual([3, 6]);
  for (const diagnostic of result.diagnostics) {
    expect(diagnostic.why).toContain("the server rendered the default value");
    expect(diagnostic.suggestion).toContain("initOnMounted: true");
  }
});

test("skips a rendered store ref when its component only renders inside ClientOnly", async () => {
  expect(
    await lines({
      "app/stores/color.ts": `import { defineStore, skipHydrate } from 'pinia'
export const useColor = defineStore('color', () => ({
  lastColor: skipHydrate(useLocalStorage('lastColor', 'red')),
}))`,
      "app/components/Color.vue": component(
        `import { useColor } from '../stores/color'
const store = useColor()`,
        "<p>{{ store.lastColor }}</p>",
      ),
      "app/pages/index.vue": "<template><ClientOnly><Color /></ClientOnly></template>",
    }),
  ).toEqual([]);
});

test("prefer-use-storage reports a storage key on window but not a string naming the global", async () => {
  const result = await ssrProject.run({
    rule: preferUseStorage,
    files: {
      "app/utils/globals.ts": `export const browserGlobals = ["window", "localStorage", "sessionStorage"]
export const isStorage = (name: string) => name === "localStorage"
export const read = () => window["sessionStorage"].getItem("tab")
`,
    },
  });
  expect(
    result.diagnostics.map((diagnostic) => `${diagnostic.range?.line}:${diagnostic.message}`),
  ).toEqual([expect.stringMatching(/^3:/)]);
});
