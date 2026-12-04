import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noRouterNavigationInSetup } from "../../../src/rule-packs/nuxt/rules/nuxt/no-router-navigation-in-setup.ts";

async function reportedLines(script: string, extraFiles: Record<string, string> = {}) {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: noRouterNavigationInSetup,
    files: {
      ...extraFiles,
      "app/components/Search.vue": `<script setup lang="ts">\n${script}\n</script>`,
    },
  });
  return result.diagnostics.map((item) => item.range?.line);
}

test.each([
  "",
  "import { useTimeoutFn } from '#imports'\n",
  "import * as helpers from '#imports'\n",
])(
  "reports a timer alias that resolves to a synchronous project function (%s)",
  async (imports) => {
    const timer = imports.includes("*") ? "helpers.useTimeoutFn" : "useTimeoutFn";
    const runtimeAutoImports = [
      { name: "runNow", as: "useTimeoutFn", from: "./app/utils/run-now" },
      { name: "useTimeoutFn", as: "later", from: "@vueuse/core" },
    ];
    expect(
      await reportedLines(`${imports}${timer}(() => router.replace('/login'), 1000)`, {
        ".nuxt/doctor.manifest.json": JSON.stringify({
          generatedAt: new Date().toISOString(),
          autoImportEnabled: true,
          runtimeAutoImports,
          autoImports: [{ name: "useTimeoutFn", from: "@vueuse/core" }, ...runtimeAutoImports],
        }),
        "app/utils/run-now.ts": "export function runNow(cb: () => void) { cb() }",
      }),
    ).toEqual([imports ? 3 : 2]);
  },
);

test.each([
  ["watchDebounced", "@vueuse/shared", false, []],
  ["watchDebounced", "@vueuse/shared", true, [2]],
  ["runNow", "./app/utils/run-now", false, [2]],
])(
  "checks the runtime winner for an implicit watcher with modules (%#)",
  async (name, from, resolver, lines) => {
    const runtimeAutoImports = [{ name, as: "watchDebounced", from }];
    expect(
      await reportedLines("watchDebounced(query, () => router.replace('/login'))", {
        "nuxt.config.ts": "export default defineNuxtConfig({ modules: ['@vueuse/nuxt'] })",
        ".nuxt/doctor.manifest.json": JSON.stringify({
          generatedAt: new Date(Date.now() + 60_000).toISOString(),
          autoImportEnabled: true,
          autoImportHasResolver: resolver,
          runtimeAutoImports,
          autoImports: runtimeAutoImports,
        }),
      }),
    ).toEqual(lines);
  },
);

test("recognizes the original VueUse export behind a generated alias", async () => {
  const runtimeAutoImports = [{ name: "useTimeoutFn", as: "later", from: "@vueuse/core" }];
  expect(
    await reportedLines(
      "import { later as defer } from '#imports'\ndefer(() => router.replace('/login'), 1000)",
      {
        ".nuxt/doctor.manifest.json": JSON.stringify({
          generatedAt: new Date().toISOString(),
          autoImportEnabled: false,
          runtimeAutoImports,
          autoImports: runtimeAutoImports,
        }),
      },
    ),
  ).toEqual([]);
});

test.each([
  [
    "a deferred debounced watcher with an unrelated computed key",
    `const router = useRouter()
watchDebounced(query, () => router.replace('/login'), { immediate: false, [true]: 1 })`,
  ],
  [
    "a debounced watcher (ventic/ventic app/components/settings/Search.vue:24)",
    `const router = useRouter()
const route = useRoute()
const routed = computed(() => typeof route.query.q === 'string' ? route.query.q : '')
const query = ref(routed.value)
watchDebounced(query, q => {
  if (q === routed.value)
    return
  if (q)
    return routed.value ? router.replace({ query: { q } }) : router.push({ query: { q } })
  router.replace({ query: {} })
}, { debounce: 150 })`,
  ],
  [
    "an interval timer (ventic/ventic app/components/MpvPlayer.vue:1931)",
    `const router = useRouter()
const { pause, resume } = useIntervalFn(() => {
  const to = props.next?.to
  if (to)
    router.replace(to)
}, 1000, { immediate: false })`,
  ],
  [
    "a verified client lifecycle hook",
    `const router = useRouter()
onMounted(() => router.replace('/login'))`,
  ],
])("does not report navigation inside %s", async (_name, script) => {
  expect(await reportedLines(script)).toEqual([]);
});

test.each([
  [
    "an unverified event registration (chaotic-art/app app/components/DestroyCollectionModal.vue:26)",
    `const router = useRouter()
const { onSuccess } = useTransactionModal()
onSuccess('collection_destroy', () => {
  router.push(\`/\${props.chain}/explore\`)
})`,
    [5],
  ],
  [
    "a watchEffect (chaotic-art/app app/components/swap/DestinationProfile.vue:18)",
    `const router = useRouter()
watchEffect(() => {
  if (isCurrentAccount(route.params.id?.toString())) {
    router.push(\`/\${currentChain.value}/swap\`)
  }
})`,
    [5],
  ],
  [
    "an immediate debounced watcher",
    `const router = useRouter()
watchDebounced(query, q => router.replace({ query: { q } }), { debounce: 150, immediate: true })`,
    [3],
  ],
  [
    "a watcher source getter",
    `watchDeep(() => { router.replace('/login'); return flag.value }, () => {}, { flush: 'sync' })`,
    [2],
  ],
  [
    "a watcher with non-inline options",
    `const options = { immediate: true }
watchDeep(flag, () => router.replace('/login'), options)`,
    [3],
  ],
  [
    "a watcher with spread options",
    `watchDeep(flag, () => router.replace('/login'), { ...options })`,
    [2],
  ],
  [
    "a manually triggered watcher",
    `const { trigger } = watchTriggerable(flag, () => router.replace('/login'))
trigger()`,
    [2],
  ],
  ...(
    [
      ["useTimeoutFn", "start"],
      ["useIntervalFn", "resume"],
    ] as const
  ).map<[string, string, number[]]>(([timer, control]) => [
    `an eagerly started ${timer}`,
    `const { ${control} } = ${timer}(() => router.replace('/login'), 1000, { immediate: false, immediateCallback: true })
${control}()`,
    [2],
  ]),
  [
    "an aliased SSR hook",
    `import { onServerPrefetch as onSsrPrefetch } from 'vue'
onSsrPrefetch(() => router.replace('/login'))`,
    [3],
  ],
  [
    "an SSR watcher cleanup",
    `watchEffect(() => onWatcherCleanup(() => router.replace('/login')))`,
    [2],
  ],
  [
    "a synchronous local onReady function",
    `function onReady(callback: () => void) { callback() }
onReady(() => router.replace('/login'))`,
    [3],
  ],
  [
    "onServerPrefetch",
    `const router = useRouter()
onServerPrefetch(() => { router.replace('/login') })`,
    [3],
  ],
  ["top-level setup code", `const router = useRouter()\nawait router.replace({ query: {} })`, [3]],
])("reports navigation inside %s", async (_name, script, lines) => {
  expect(await reportedLines(script)).toEqual(lines);
});
