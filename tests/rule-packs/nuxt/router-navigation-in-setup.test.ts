import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noRouterNavigationInSetup } from "../../../src/rule-packs/nuxt/rules/nuxt/no-router-navigation-in-setup.ts";

async function reportedLines(script: string) {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: noRouterNavigationInSetup,
    files: { "app/components/Search.vue": `<script setup lang="ts">\n${script}\n</script>` },
  });
  return result.diagnostics.map((item) => item.range?.line);
}

test.each([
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
    "an event registration (chaotic-art/app app/components/DestroyCollectionModal.vue:26)",
    `const router = useRouter()
const { onSuccess } = useTransactionModal()
onSuccess('collection_destroy', () => {
  router.push(\`/\${props.chain}/explore\`)
})`,
  ],
])("does not report navigation inside %s", async (_name, script) => {
  expect(await reportedLines(script)).toEqual([]);
});

test.each([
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
    "onServerPrefetch",
    `const router = useRouter()
onServerPrefetch(() => { router.replace('/login') })`,
    [3],
  ],
  ["top-level setup code", `const router = useRouter()\nawait router.replace({ query: {} })`, [3]],
])("reports navigation inside %s", async (_name, script, lines) => {
  expect(await reportedLines(script)).toEqual(lines);
});
