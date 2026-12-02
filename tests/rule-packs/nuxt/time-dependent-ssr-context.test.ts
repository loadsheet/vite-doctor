import { expect, test } from "vite-plus/test";
import type { NuxtDoctorManifest } from "../../../src/core/primitives.ts";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noTimeDependentRenderWithoutNuxtTimeOrClientOnly as rule } from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

async function findings(files: Record<string, string>) {
  const result = await runRuleFixture({ rule, framework: "nuxt", files });
  return result.diagnostics
    .map(({ file }) => file.split("/").pop() ?? "")
    .sort((a, b) => a.localeCompare(b));
}

function registrations(resolvedComponents: NuxtDoctorManifest["resolvedComponents"]) {
  return JSON.stringify({
    generatedAt: new Date(Date.now() + 10_000).toISOString(),
    appDir: "app",
    componentIslands: "auto",
    appRegistrationIgnore: { patterns: [], layerRoots: ["."], fileHash: null },
    appRegistration: { components: { directories: [], files: [] } },
    resolvedComponents,
  });
}

const clock = `<script setup>function stamp() { return Math.random() }</script>
<template><p>{{ stamp() }}</p></template>`;

test.each([
  [
    "client with a placeholder",
    "client",
    "node_modules/nuxt/dist/app/components/server-placeholder.js",
    [],
  ],
  [
    "client with a server variant",
    "client",
    "app/components/Clock.server.vue",
    ["Clock.server.vue"],
  ],
  ["client with no proven SSR target", "client", undefined, ["Clock.vue"]],
  ["universal", "all", undefined, ["Clock.vue"]],
] as const)("literal render lookup of a %s registration", async (_, mode, server, expected) => {
  const file = "app/components/Clock.vue";
  const serverVariant = server?.startsWith("app/") ? server : undefined;
  const entries: NonNullable<NuxtDoctorManifest["resolvedComponents"]> = [
    { name: "Clock", file, mode },
  ];
  if (server)
    entries.push({
      name: "Clock",
      file: server,
      mode: server.startsWith("app/") ? "server" : "all",
    });
  expect(
    await findings({
      [file]: clock,
      ...(serverVariant ? { [serverVariant]: clock } : {}),
      ".nuxt/doctor.manifest.json": registrations(entries),
      "app/pages/index.vue": `<script setup>
import Clock from '../components/Clock.vue'
${serverVariant ? "import ServerClock from '../components/Clock.server.vue'" : ""}
</script>
<template><ClientOnly><Clock />${serverVariant ? "<ServerClock />" : ""}</ClientOnly></template>`,
      "app/pages/other.vue": `<script>
import { h, resolveComponent } from 'vue'
export default { render() { return h(resolveComponent('Clock')) } }
</script>`,
    }),
  ).toEqual(expected);
});

test.each([
  "const Clock = resolveComponent('Clock')",
  "const Clock = defineAsyncComponent(() => import('#components').then(module => module.Clock))",
])("an untracked dynamic mount can SSR-render a client-only component (%s)", async (setup) => {
  expect(
    await findings({
      "app/components/Clock.vue": clock,
      "app/pages/index.vue": "<template><ClientOnly><Clock /></ClientOnly></template>",
      "app/pages/other.vue": `<script setup>${setup}</script><template><component :is="Clock" /></template>`,
    }),
  ).toEqual(["Clock.vue"]);
});

test.each([
  ['<component :is="tag" />', "Picker.vue", "<ClientOnly><Picker /></ClientOnly>", []],
  ['<component :is="tag" />', "Picker.client.vue", "<Picker />", []],
  ['<component :is="tag" />', "Picker.vue", "<Picker />", ["Clock.vue"]],
  ['<component :is="tag" />', "Picker.vue", "", ["Clock.vue"]],
  ['<component is="Clock" />', "Picker.vue", "<ClientOnly><Picker /></ClientOnly>", []],
  ['<component is="Clock" />', "Picker.vue", "<Picker />", ["Clock.vue"]],
] as const)("a dynamic mount (%s) in %s with mount %s", async (render, file, mount, expected) => {
  expect(
    await findings({
      "app/components/Clock.vue": clock,
      [`app/components/${file}`]: `<script setup>const tag = 'div'</script><template>${render}</template>`,
      "app/pages/index.vue": `<template><ClientOnly><Clock /></ClientOnly>${mount}</template>`,
    }),
  ).toEqual(expected);
});

test("an unresolved mount can restore SSR reachability through multiple components", async () => {
  expect(
    await findings({
      "app/components/Clock.vue": clock,
      "app/components/Picker.vue": "<template><Wrapper /></template>",
      "app/components/Wrapper.vue": `<script setup>const tag = 'div'</script><template><component :is="tag" /></template>`,
      "app/pages/index.vue": `<template><ClientOnly><Clock /><Picker /></ClientOnly><component is="Picker" /></template>`,
    }),
  ).toEqual(["Clock.vue"]);
});

test("an unresolved app mount can render a layer component outside ClientOnly", async () => {
  expect(
    await findings({
      "layers/base/nuxt.config.ts": "export default defineNuxtConfig({})",
      "layers/base/app/components/Clock.vue": clock,
      "layers/base/app/pages/layer.vue": "<template><ClientOnly><Clock /></ClientOnly></template>",
      "app/pages/index.vue": "<template><Clock /></template>",
    }),
  ).toEqual(["Clock.vue"]);
});

test.each(['<ReadyEmitter @ready="enable" />', '<ReadyEmitter @ready="ready = true" />'])(
  "a component listener may change initial state (%s)",
  async (emitter) => {
    expect(
      await findings({
        "app/components/ReadyEmitter.vue": `<script setup>defineEmits(['ready'])('ready')</script><template><div /></template>`,
        "app/pages/index.vue": `<script setup>
const ready = ref(false)
function enable() { ready.value = true }
onMounted(enable)
function stamp() { return Math.random() }
</script><template>${emitter}<p v-if="ready">{{ stamp() }}</p></template>`,
      }),
    ).toEqual(["index.vue"]);
  },
);

test.each(["(ready.value as boolean) = true", "ready.value! = true"])(
  "a type wrapper does not hide an initial write (%s)",
  async (write) => {
    expect(
      await findings({
        "app/pages/index.vue": `<script setup lang="ts">
const ready = ref(false);
${write}
function stamp() { return Math.random() }
</script><template><p v-if="ready">{{ stamp() }}</p></template>`,
      }),
    ).toEqual(["index.vue"]);
  },
);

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
      ".nuxt/doctor.manifest.json": registrations([
        { name: "Footer", file: "app/components/Footer.server.vue", mode: "server" },
        { name: "Direct", file: "app/components/Direct.server.vue", mode: "server" },
      ]),
      "app/components/Footer.server.vue": footer,
      "app/components/Header.vue": footer,
      "app/components/Direct.server.vue": footer,
      "app/pages/direct.vue":
        '<script setup>import Ordinary from "@@/app/components/Direct.server.vue"</script><template><Ordinary /></template>',
      "app/pages/index.vue": "<template><Footer /><Header /><Direct /></template>",
    }),
  ).toEqual(["Direct.server.vue", "Header.vue"]);
});

test("a source-only server suffix does not prove island registration", async () => {
  expect(
    await findings({
      "nuxt.config.ts": `export default defineNuxtConfig({ experimental: { componentIslands: true }, components: [{ path: '~/components', extendComponent: component => ({ ...component, mode: 'all' }) }] })`,
      "app/components/Clock.server.vue": clock,
      "app/pages/index.vue":
        '<script setup>import { Clock } from "#components"</script><template><Clock /></template>',
    }),
  ).toEqual(["Clock.server.vue"]);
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
  const resolved = registrations([
    {
      name: "USlideover",
      file: "node_modules/@nuxt/ui/dist/runtime/components/Slideover.vue",
      mode: "all",
    },
  ]);
  const files = {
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
  };
  expect(await findings({ ...files, ".nuxt/doctor.manifest.json": resolved })).toEqual([
    "DrawerTrigger.vue",
    "InlineDrawer.vue",
  ]);
  const custom = {
    ...files,
    "nuxt.config.ts": `export default defineNuxtConfig({ modules: ['@nuxt/ui'], components: [{ path: '~/overlays', prefix: 'U' }] })`,
    "app/overlays/Slideover.vue": "<template><slot name='content' /></template>",
  };
  const inlineFindings = ["DrawerTrigger.vue", "InlineDrawer.vue", "PrDetailDrawer.vue"];
  expect(await findings(custom)).toEqual(inlineFindings);
  expect(
    await findings({
      ...custom,
      ".nuxt/doctor.manifest.json": registrations([
        { name: "USlideover", file: "app/overlays/Slideover.vue", mode: "all" },
      ]),
    }),
  ).toEqual(inlineFindings);
});

test.each([
  ["@nuxt/ui/runtime/components/App.vue", ':portal="false"'],
  ["@nuxt/ui/components/App.vue", ':portal="false"'],
  ["@nuxt/ui/components/Theme.vue", ':props="{ slideover: { portal: false } }"'],
])("a Nuxt UI provider imported from %s can disable the portal", async (source, props) => {
  expect(
    await findings({
      "package.json": JSON.stringify({ dependencies: { nuxt: "^4.6.4", "@nuxt/ui": "^4.13.1" } }),
      "nuxt.config.ts": "export default defineNuxtConfig({ modules: ['@nuxt/ui'] })",
      ".nuxt/doctor.manifest.json": registrations([
        {
          name: "USlideover",
          file: "node_modules/@nuxt/ui/dist/runtime/components/Slideover.vue",
          mode: "all",
        },
      ]),
      "app/app.vue": `<script setup>import Provider from '${source}'</script>
<template><Provider ${props}><NuxtPage /></Provider></template>`,
      "app/pages/index.vue": `<script setup>function stamp() { return Math.random() }</script>
<template><USlideover default-open :unmount-on-hide="false"><template #content>{{ stamp() }}</template></USlideover></template>`,
    }),
  ).toEqual(["index.vue"]);
});
