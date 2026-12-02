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

test("a setup-local binding does not hide a module-script key declaration", async () => {
  expect(
    await findings({
      "app/app.vue": `<script lang="ts">
export function useProjects() {
  return useAsyncData('/api/projects', () => $fetch('/api/projects'))
}
</script>
<script setup lang="ts">
const useAsyncData = () => 'local'
useAsyncData()
await useProjects()
await useFetch('/api/projects')
async function reload() { await refreshNuxtData('/api/projects') }
</script>`,
    }),
  ).toEqual([]);
});

test("an import in script setup is visible to the module script", async () => {
  expect(
    await findings({
      "app/app.vue": `<script lang="ts">
export function useProjects() { return useFetch('/api/projects') }
</script>
<script setup lang="ts">
import { useFetch } from '@vueuse/core'
useProjects()
async function reload() { await refreshNuxtData('/api/projects') }
</script>`,
    }),
  ).toEqual([]);
});

test("a setup-local fetch does not shadow a module import in the module script", async () => {
  expect(
    await findings({
      "app/app.vue": `<script lang="ts">
import { useFetch } from '#app'
export function useProjects() { return useFetch('/api/projects') }
</script>
<script setup lang="ts">
const useFetch = (url: string) => url
useFetch('/api/local')
await useProjects()
async function reload() { await refreshNuxtData('/api/projects') }
</script>`,
    }),
  ).toEqual(["app.vue:9"]);
});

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

// taovc/pr-cockpit app/pages/index.vue:4, app/pages/dashboard.vue:7 and app/pages/agent-config.vue:10
const unmountedPages = {
  "app/pages/index.vue": `<script setup lang="ts">
const { data: projects } = await useFetch<Project[]>('/api/projects')
</script>`,
  "app/pages/dashboard.vue": `<script setup lang="ts">
const { data: projects } = await useFetch<Project[]>('/api/projects')
</script>`,
  "app/pages/agent-config.vue": `<script setup lang="ts">
const { data: projects } = await useFetch<Project[]>('/api/projects')
</script>`,
};

test("reports taovc/pr-cockpit's keyed refreshNuxtData('/api/projects') once, not the pages that fetch on entry", async () => {
  const result = await runRuleFixture({
    rule,
    framework: "nuxt",
    files: {
      "app/app.vue": appShell,
      "app/pages/projects/[id].vue": projectsDetail,
      ...unmountedPages,
    },
  });
  const diagnostics = result.diagnostics.filter((item) => item.ruleId === id);
  expect(
    diagnostics.map((item) => `${item.file.split("/app/").at(-1)}:${item.range?.line}`),
  ).toEqual(["pages/projects/[id].vue:5"]);
  expect(diagnostics[0]?.message).toContain(
    "no useFetch() or useAsyncData() call declares that key",
  );
  expect(diagnostics[0]?.message).toContain("app/app.vue:2");
  expect(diagnostics[0]?.message).toContain("app/pages/index.vue:2");
  expect(diagnostics[0]?.message).toContain("app/pages/dashboard.vue:2");
  expect(diagnostics[0]?.message).toContain("app/pages/agent-config.vue:2");
  expect(diagnostics[0]?.message).toContain("any of which this call may have meant");
});

test.each(Object.keys(unmountedPages))(
  "does not report taovc/pr-cockpit's %s, which unmounts during the write and fetches on entry",
  async (page) => {
    const result = await runRuleFixture({
      rule,
      framework: "nuxt",
      files: { "app/pages/projects/[id].vue": projectsDetail, ...unmountedPages },
    });
    const files = result.diagnostics.filter((item) => item.ruleId === id).map((item) => item.file);
    expect(files.some((file) => file.endsWith(page))).toBe(false);
  },
);

test("reports a keyed refreshNuxtData once for all its unreached keys", async () => {
  expect(
    await findings({
      "app/pages/settings.vue": `<script setup lang="ts">
const { data } = useLazyFetch('/api/settings', { server: false })
const { data: user } = useFetch('user')
async function reload() { refreshNuxtData(['/api/settings', 'user']) }
</script>`,
    }),
  ).toEqual(["pages/settings.vue:4"]);
});

test("distinguishes clearing a useNuxtData cache entry from refreshing it", async () => {
  expect(
    await findings({
      "app/app.vue": `<script setup lang="ts">
const { data: drafts } = useNuxtData<string[]>('/api/projects')
drafts.value = []
const { data: projects } = await useFetch('/api/projects')
clearNuxtData('/api/projects')
await refreshNuxtData('/api/projects')
</script>`,
    }),
  ).toEqual(["app.vue:6"]);
});

test("leaves clears alone even when a plugin seeds a payload entry directly", async () => {
  expect(
    await findings({
      "app/app.vue": `<script setup lang="ts">
const { data: projects } = await useFetch('/api/projects')
clearNuxtData('/api/projects')
await refreshNuxtData('/api/projects')
</script>`,
      "app/plugins/projects.ts": `export default defineNuxtPlugin((nuxtApp) => {
  nuxtApp.payload.data['/api/projects'] = []
})`,
    }),
  ).toEqual(["app.vue:4"]);
});

// Probe: aliased-key. A plugin declares the key through an aliased useAsyncData.
test("does not report when an aliased useAsyncData may declare the key", async () => {
  expect(
    await findings({
      "app/app.vue": `<script setup lang="ts">
const { data: localProjects } = await useFetch('/api/projects')
async function refreshRemoteProjects() { await refreshNuxtData('/api/projects') }
</script>`,
      "app/plugins/remote-projects.ts": `import { useAsyncData as load } from '#imports'

export default defineNuxtPlugin(async () => {
  await load('/api/projects', () => $fetch('https://remote.example/api/projects'))
})`,
    }),
  ).toEqual([]);
});

test("does not report when a member-call useFetch may declare the key", async () => {
  expect(
    await findings({
      "app/app.vue": `<script setup lang="ts">
const { data } = await useFetch('/api/projects')
async function reload() { await refreshNuxtData('/api/projects') }
</script>`,
      "app/plugins/remote.ts": `export default defineNuxtPlugin(async (nuxtApp) => {
  await imports.useFetch('https://remote.example/api/projects', { key: '/api/projects' })
})`,
    }),
  ).toEqual([]);
});

test.each(["const load = imports.useAsyncData", "const { useAsyncData: load } = imports"])(
  "treats a Nuxt namespace escape as opaque: %s",
  async (binding) => {
    expect(
      await findings({
        "app/app.vue": appShell,
        "app/pages/projects/[id].vue": projectsDetail,
        "app/plugins/projects.ts": `import * as imports from '#app'
${binding}
export default defineNuxtPlugin(() => load('/api/projects', () => $fetch('/remote')))`,
      }),
    ).toEqual([]);
  },
);

test.each([
  "import { useFetch } from '@vueuse/core'\nuseFetch('/api/projects')",
  "function local(useFetch: (url: string) => unknown) { useFetch('/api/projects') }",
])("ignores a non-Nuxt fetch as a candidate: %s", async (producer) => {
  expect(
    await findings({
      "app/app.vue": `<script setup lang="ts">
${producer}
await refreshNuxtData('/api/projects')
</script>`,
    }),
  ).toEqual([]);
});

test("does not let unrelated imports or shadowing register or obscure Nuxt keys", async () => {
  expect(
    await findings({
      "app/app.vue": appShell,
      "app/pages/projects/[id].vue": projectsDetail,
      "app/plugins/local.ts": `import { useAsyncData } from './local'
import { useFetch as fetchLocal } from '@vueuse/core'
useAsyncData('/api/projects', () => loadProjects())
fetchLocal('/api/projects')
function shadow(useFetch: (url: string, opts: object) => unknown) {
  const load = useFetch
  load('/api/projects', { key: '/api/projects' })
}`,
    }),
  ).toEqual(["pages/projects/[id].vue:5"]);
});

// Probe: external-layer. The key lives in a plugin of a sibling layer that Doctor's source walk misses.
test.each([
  ["nuxt.config.ts", `export default defineNuxtConfig({ extends: ['../shared'] })`],
  ["nuxt.config.json", '{"extends":["../shared"]}'],
])("does not report when %s extends a layer", async (file, config) => {
  expect(
    await findings({
      [file]: config,
      "app/app.vue": `<script setup lang="ts">
const { data: localCatalog } = await useFetch('/api/catalog')
async function refreshSharedCatalog() { await refreshNuxtData('/api/catalog') }
</script>`,
    }),
  ).toEqual([]);
});

// Probe: cache-reader. useNuxtData reads its own draft cache, and the other calls use a custom $fetch or getCachedData.
test("does not report a useNuxtData cache read or a useFetch with custom $fetch or getCachedData", async () => {
  expect(
    await findings({
      "app/app.vue": `<script setup lang="ts">
const { data: drafts } = useNuxtData<string[]>('/api/projects')
drafts.value ??= [] // This key stores unsaved IDs only.

const { data: projects } = await useFetch('/api/projects')
const archiveFetch = $fetch.create({ baseURL: 'https://archive.example' })
const { data: archived } = await useFetch('/api/projects', {
  $fetch: archiveFetch,
  getCachedData: (key, nuxtApp) => key.startsWith('$f') ? nuxtApp.payload.data[key] : undefined,
})
</script>`,
    }),
  ).toEqual([]);
});

test.each([
  ["custom $fetch", "{ $fetch: archiveFetch }"],
  ["custom getCachedData", "{ getCachedData: (key, nuxtApp) => nuxtApp.payload.data[key] }"],
])("does not offer a useFetch with %s as a candidate", async (_, options) => {
  expect(
    await findings({
      "app/app.vue": `<script setup lang="ts">
const { data } = await useFetch('/api/projects', ${options})
async function reload() { await refreshNuxtData('/api/projects') }
</script>`,
    }),
  ).toEqual([]);
});

test("does not count a key property outside async-data call options", async () => {
  expect(
    await findings({
      "app/app.vue": `<script setup lang="ts">
const tab = { key: '/api/projects', label: 'Projects' }
const { data } = await useFetch('/api/projects')
async function reload() { await refreshNuxtData('/api/projects') }
</script>`,
    }),
  ).toEqual(["app.vue:4"]);
});

test.each([
  ["computed key", "useAsyncData(projectsKey, () => $fetch('/remote'))"],
  ["getter key", "useAsyncData(() => '/api/projects', () => $fetch('/remote'))"],
  [
    "getter key with a referenced handler",
    "const load = () => $fetch('/remote'); useLazyAsyncData(() => '/api/projects', load)",
  ],
  ["computed key option", "useFetch('/remote', { key: computed(() => projectsKey) })"],
  ["computed option name", "useFetch('/remote', { [keyName]: '/api/other' })"],
  ["spread arguments", "useFetch(...(['/remote', { key: '/api/projects' }] as const))"],
  ["createUseFetch factory", "export const useApi = createUseFetch({ baseURL: '/remote' })"],
])("does not report when a %s may declare the key", async (_, producer) => {
  expect(
    await findings({
      "app/app.vue": `<script setup lang="ts">
const { data } = await useFetch('/api/projects')
async function reload() { await refreshNuxtData('/api/projects') }
</script>`,
      "app/composables/remote.ts": producer,
    }),
  ).toEqual([]);
});

test.each([
  "useAsyncData(() => $fetch('/remote'), { lazy: true })",
  "const load = () => $fetch('/remote'); useAsyncData(load)",
  "const load = () => $fetch('/remote'); useAsyncData(load, { lazy: true })",
  "const options = { lazy: true }; useAsyncData(() => $fetch('/remote'), options)",
  "function load() { return $fetch('/remote') }; useLazyAsyncData(load, { lazy: true })",
])("still reports when useAsyncData takes a provable handler, not a key: %s", async (producer) => {
  expect(
    await findings({
      "app/app.vue": `<script setup lang="ts">
const { data } = await useFetch('/api/projects')
${producer}
async function reload() { await refreshNuxtData('/api/projects') }
</script>`,
    }),
  ).toEqual(["app.vue:4"]);
});

test("reports Nuxt's refresh but not a shadowing parameter", async () => {
  expect(
    await findings({
      "app/app.vue": `<script setup lang="ts">
import { refreshNuxtData } from '#app/composables/asyncData'
import { useFetch } from 'nuxt/app'
const { data } = await useFetch('/api/projects')
function updateLocal(refreshNuxtData: (key: string) => void) { refreshNuxtData('/api/projects') }
function updateNuxt() { refreshNuxtData('/api/projects') }
</script>`,
    }),
  ).toEqual(["app.vue:6"]);
});

test("does not report a template key whose fixed parts fit the refresh key", async () => {
  expect(
    await findings({
      "app/app.vue": `<script setup lang="ts">
const { data } = await useFetch('/api/projects')
async function reload() { await refreshNuxtData('/api/projects') }
</script>`,
      "app/composables/remote.ts":
        "export const useRemote = (path: string) => useAsyncData(`/api/${path}`, () => $fetch(path))",
    }),
  ).toEqual([]);
});
