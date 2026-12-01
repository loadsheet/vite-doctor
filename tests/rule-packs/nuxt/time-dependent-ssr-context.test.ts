import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noTimeDependentRenderWithoutNuxtTimeOrClientOnly as rule } from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

async function findings(files: Record<string, string>) {
  const result = await runRuleFixture({ rule, framework: "nuxt", files });
  return result.diagnostics
    .map(({ file }) => file.split("/").pop() ?? "")
    .sort((a, b) => a.localeCompare(b));
}

test("Rule-34/App app/components/pages/home/PageHistory.vue:82 renders inside ClientOnly", async () => {
  const history = `<script setup>
function historyDateToRelativeTime(date) {
  const timestamp = new Date(date).getTime()
  const elapsed = timestamp - Date.now()
  return elapsed
}
</script><template>{{ historyDateToRelativeTime(item.date) }}</template>`;
  expect(
    await findings({
      "nuxt.config.ts":
        "export default defineNuxtConfig({ components: [{ path: '~/components', pathPrefix: false }] })",
      "app/components/pages/home/PageHistory.vue": history,
      "app/components/pages/home/PageHistorySection.vue": "<template><PageHistory /></template>",
      "app/pages/index.vue":
        "<template><ClientOnly><LazyPageHistorySection /></ClientOnly></template>",
      "app/components/Unknown.vue": history,
      "app/components/Mixed.vue": history,
      "app/pages/about.vue": "<template><ClientOnly><Mixed /></ClientOnly><Mixed /></template>",
    }),
  ).toEqual(["Mixed.vue", "Unknown.vue"]);
});

test("double-slash-podcast/website app/components/Footer.server.vue:5 only renders an island", async () => {
  const footer = `<script setup>
const date = useLocalDate(Date.now(), { year: 'numeric' })
</script><template><footer>{{ date }}</footer></template>`;
  expect(
    await findings({
      "nuxt.config.ts":
        "export default defineNuxtConfig({ experimental: { componentIslands: { selectiveClient: true } } })",
      "app/components/Footer.server.vue": footer,
      "app/components/Header.vue": footer,
      "app/components/Direct.server.vue": footer,
      "app/pages/direct.vue":
        '<script setup>import Direct from "~/components/Direct.server.vue"</script><template><Direct /></template>',
      "app/pages/index.vue": "<template><Footer /><Header /></template>",
    }),
  ).toEqual(["Direct.server.vue", "Header.vue"]);
});

test("linkcraftstudio/feedlog app/pages/dashboard/members.vue:223 fills invitations after mount", async () => {
  const page = `<script setup>
const invitations = ref([])
async function refresh(changed = true) {
  const invRes = await authClient.organization.listInvitations()
  invitations.value = invRes.data ?? []
}
onMounted(() => { void refresh(false) })
async function cancelInvitation(id) {
  await authClient.organization.cancelInvitation({ invitationId: id })
  await refresh()
}
function formatExpiresIn(iso) {
  const hours = Math.floor((new Date(iso).getTime() - Date.now()) / 3600000)
  return \`\${hours}h\`
}
</script>
<template>
  <!-- Pending invitations -->
  <section v-if="invitations.length">
    <li v-for="inv in invitations" :key="inv.id">
      {{ formatExpiresIn(inv.expiresAt) }}
      <button @click="cancelInvitation(inv.id)">Revoke</button>
    </li>
  </section>
</template>`;
  expect(
    await findings({
      "app/pages/dashboard/members.vue": page,
      "app/pages/dashboard/ssr.vue": page.replace(
        "onMounted(() => { void refresh(false) })",
        "await refresh(false)",
      ),
      "app/pages/dashboard/resize.vue": page.replace(
        "onMounted(() => { void refresh(false) })",
        "invitations.value.length = 1",
      ),
      "app/pages/dashboard/immediate.vue": page.replace(
        "onMounted(() => { void refresh(false) })",
        "watchEffect(() => { void refresh(false) })",
      ),
    }),
  ).toEqual(["immediate.vue", "resize.vue", "ssr.vue"]);
});

test("directus/docs app/components/HomePersonalized.vue:69 formats recent visits after mount", async () => {
  const page = `<script setup>
const mounted = ref(false)
const { recents } = usePreferences()
const resume = computed(() => mounted.value ? recents.value[0] ?? null : null)
onMounted(() => { mounted.value = true })
function relativeTime(ts) { return Math.round((Date.now() - ts) / 60000) }
</script>
<template><div v-if="resume">{{ relativeTime(resume.visitedAt) }}</div></template>`;
  expect(
    await findings({
      "app/components/HomePersonalized.vue": page,
      "app/components/Preloaded.vue": page.replace("ref(false)", "ref(true)"),
    }),
  ).toEqual(["Preloaded.vue"]);
});

test("taovc/pr-cockpit app/components/PrDetailDrawer.vue:252 formats time inside a portaled drawer", async () => {
  const drawer = `<script setup>
const open = defineModel('open')
function rel(iso) {
  const ts = new Date(iso).getTime()
  const s = Math.floor((Date.now() - ts) / 1000)
  return s
}
</script>
<template>
  <USlideover v-model:open="open">
    <template #content>{{ rel(pr.createdAt) }}</template>
  </USlideover>
</template>`;
  expect(
    await findings({
      "package.json": JSON.stringify({ dependencies: { nuxt: "^4.6.4", "@nuxt/ui": "^4.13.1" } }),
      "nuxt.config.ts": "export default defineNuxtConfig({ modules: ['@nuxt/ui'] })",
      "app/components/PrDetailDrawer.vue": drawer,
      "app/components/InlineDrawer.vue": drawer.replace(
        'v-model:open="open"',
        'v-model:open="open" :portal="false"',
      ),
      "app/components/DrawerTrigger.vue": drawer.replace(
        "<template #content>",
        "<template #default>",
      ),
      "app/pages/projects/[id].vue":
        '<script setup>const drawerOpen = ref(false)</script><template><PrDetailDrawer v-model:open="drawerOpen" /></template>',
    }),
  ).toEqual(["DrawerTrigger.vue", "InlineDrawer.vue"]);
});
