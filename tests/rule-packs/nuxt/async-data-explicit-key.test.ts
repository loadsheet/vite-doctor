import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { asyncDataExplicitKeyForRefreshable as rule } from "../../../src/rule-packs/nuxt/rules/nuxt/async-data-explicit-key-for-refreshable.ts";

const id = "nuxt/async-data-explicit-key-for-refreshable";

async function findings(files: Record<string, string>) {
  const result = await runRuleFixture({ rule, framework: "nuxt", files });
  return result.diagnostics
    .filter((item) => item.ruleId === id)
    .map((item) => `${item.file.split("/app/").at(-1)}:${item.range?.line}`);
}

// taovc/pr-cockpit app/pages/projects/[id].vue:46 and app/app.vue:12
const projectsDetail = `<script setup lang="ts">
const projectId = computed(() => String(route.params.id))
const { data: project, refresh: refreshProject } = await useFetch<Project>(() => \`/api/projects/\${projectId.value}\`)
async function onChanged() {
  await Promise.all([refreshProject(), refreshNuxtData('/api/projects')])
}
</script>`;
const appShell = `<script setup lang="ts">
const { data: projects, refresh } = await useFetch<Project[]>('/api/projects')
</script>`;

test.each([
  [
    "linkcraftstudio/feedlog app/components/settings/WidgetLauncherPreview.vue:15 returned refresh",
    {
      "app/components/WidgetLauncherPreview.vue": `<script setup lang="ts">
const { data: config, error: configError, refresh } = useFetch('/api/widget/config', { server: false })
function retry() { return refresh() }
</script>`,
      "app/pages/invite.vue": `<script setup lang="ts">
async function accept() { await refreshNuxtData('auth-session') }
</script>`,
    },
  ],
  [
    "taovc/pr-cockpit app/pages/dashboard.vue:37 watch option",
    {
      "app/pages/dashboard.vue": `<script setup lang="ts">
const runsPage = ref(1)
const { data: runs, refresh: refreshRuns } = await useFetch<{ rows: any[] }>('/api/metrics/runs', {
  query: computed(() => ({ offset: (runsPage.value - 1) * 20 })),
  watch: [projectId, from, runsPage],
})
</script>`,
    },
  ],
  [
    "harlan-zw/requestindexing.com layers/pro-saas/app/pages/pro/dashboard/url-inspection.vue:16 watch: false",
    {
      "app/pages/url-inspection.vue": `<script setup lang="ts">
const { data: task, status, error, refresh: refreshTask } = await useFetch('/api/onboarding/page', { watch: false })
watch(teamId, () => refreshTask())
</script>`,
    },
  ],
  [
    "Mokkapps/nuxt-email-renderer client/app/components/EmailTemplateViewer.vue:13 handler-only useAsyncData",
    {
      "app/components/EmailTemplateViewer.vue": `<script setup lang="ts">
const props = defineProps<{ template: string | null }>()
const { data, error, pending: isLoading, refresh } = useAsyncData(async () => {
  if (!props.template) return { html: null }
  return await $fetch(\`/api/emails/\${props.template}\`)
}, { watch: [() => props.template] })
</script>`,
    },
  ],
  [
    "taovc/pr-cockpit app/pages/projects/[id].vue:38 keyed refresh of another URL",
    { "app/pages/projects/[id].vue": projectsDetail },
  ],
  [
    "a keyed refresh whose key another call declares",
    {
      "app/app.vue": appShell,
      "app/pages/projects/[id].vue": projectsDetail,
      "app/composables/useProjects.ts": `export const useProjects = () => useAsyncData('/api/projects', () => $fetch('/api/projects'))`,
    },
  ],
  [
    "a keyed refresh when a call declares a key Doctor cannot read",
    {
      "app/app.vue": appShell,
      "app/pages/projects/[id].vue": projectsDetail,
      "app/composables/useApi.ts": `export const useApi = (url: string) => useFetch(url, { key: url })`,
    },
  ],
  [
    "a call whose options can carry a key",
    {
      "app/pages/settings.vue": `<script setup lang="ts">
const { data } = useFetch('/api/settings', { ...settingsFetchOptions })
clearNuxtData('/api/settings')
</script>`,
    },
  ],
])("does not report %s", async (_, files) => {
  expect(await findings(files)).toEqual([]);
});

test("reports useFetch calls that taovc/pr-cockpit's keyed refreshNuxtData('/api/projects') never reaches", async () => {
  expect(
    await findings({
      "app/app.vue": appShell,
      "app/pages/projects/[id].vue": projectsDetail,
      "app/pages/index.vue": `<script setup lang="ts">
const { data: projects } = await useFetch<Project[]>('/api/projects')
</script>`,
    }),
  ).toEqual(["app.vue:2", "pages/index.vue:2"]);
});

test("reports an unkeyed useFetch whose URL a keyed clearNuxtData or useNuxtData names", async () => {
  expect(
    await findings({
      "app/pages/settings.vue": `<script setup lang="ts">
const { data } = useLazyFetch('/api/settings', { server: false })
async function logout() { clearNuxtData(['/api/settings', 'user']) }
</script>`,
      "app/components/SettingsBadge.vue": `<script setup lang="ts">
const { data } = useNuxtData('/api/settings')
</script>`,
    }),
  ).toEqual(["pages/settings.vue:2"]);
});
