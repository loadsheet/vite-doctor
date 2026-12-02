import { expect, test } from "vite-plus/test";
import { createSSRApp, defineComponent, h, ref, watch } from "vue";
import { renderToString } from "vue/server-renderer";
import {
  noBrowserGlobalInUniversalCode,
  noBrowserSideEffectsInSetup,
  preferUseCookieForInitialClientState,
} from "../../../src/rule-packs/nuxt/rules/nuxt.ts";
import { vueUseRulePack } from "../../../src/rule-packs/nuxt/rules/vueuse.ts";
import { runProjectFixture, runRuleFixture } from "../../../src/core/testkit.ts";

type Rule = typeof noBrowserGlobalInUniversalCode;

async function reported(files: Record<string, string>, rules: Rule[]) {
  const lines: string[] = [];
  for (const rule of rules) {
    const result = await runRuleFixture({ rule, framework: "nuxt", files });
    for (const item of result.diagnostics)
      lines.push(`${item.file?.replace(/^.*?\/app\//, "app/")}:${item.range?.line}`);
  }
  return lines.sort();
}

const storageRules = [noBrowserSideEffectsInSetup, preferUseCookieForInitialClientState];

const graphHelpers = `export function saveZoomTransform(transform: { k: number }, persistZoom: boolean, storageKey: string) {
  if (!persistZoom) return
  sessionStorage.setItem(storageKey, JSON.stringify({ k: transform.k }))
}

export function loadZoomTransform(persistZoom: boolean, storageKey: string) {
  if (!persistZoom) return null
  const stored = sessionStorage.getItem(storageKey)
  return stored ? JSON.parse(stored) : null
}
`;

test("storage helpers only a .client component calls are not reported (alexanderop/second-brain-nuxt app/composables/useGraphHelpers.ts:144)", async () => {
  expect(
    await reported(
      {
        "app/composables/useGraphHelpers.ts": graphHelpers,
        "app/components/BaseGraph.client.vue": `<script setup lang="ts">
import { saveZoomTransform, loadZoomTransform } from '~/composables/useGraphHelpers'
const saved = loadZoomTransform(true, 'graph')
function onZoom(event: { transform: { k: number } }) {
  saveZoomTransform(event.transform, true, 'graph')
}
</script>
<template><svg @wheel="onZoom" /></template>`,
      },
      storageRules,
    ),
  ).toEqual([]);
});

test("storage helpers a page calls while it sets up are still reported", async () => {
  expect(
    await reported(
      {
        "app/composables/useGraphHelpers.ts": graphHelpers,
        "app/pages/graph.vue": `<script setup lang="ts">
const saved = loadZoomTransform(true, 'graph')
saveZoomTransform({ k: 1 }, true, 'graph')
</script>
<template><span>{{ saved }}</span></template>`,
      },
      storageRules,
    ),
  ).toEqual(["app/composables/useGraphHelpers.ts:3", "app/composables/useGraphHelpers.ts:8"]);
});

const urlState = `import { watchEffect } from 'vue'

function loadStateFromHash() {
  const hash = location.hash.slice(1)
  if (!hash) {
    const serialized = localStorage.getItem('last-state')
    if (serialized) files.value = JSON.parse(serialized)
  }
}

export function initUrlState() {
  loadStateFromHash()
  globalThis.addEventListener('hashchange', loadStateFromHash)
  watchEffect(() => {
    const serialized = JSON.stringify(files.value)
    history.replaceState(null, '', '#' + serialized)
    localStorage.setItem('last-state', serialized)
  })
}
`;

test("state helpers only a client plugin hook runs are not reported (rolldown/repl app/state/url.ts:36 and :73)", async () => {
  expect(
    await reported(
      {
        "app/state/url.ts": urlState,
        "app/plugins/5.init-state.client.ts": `import { initUrlState } from '~/state/url'
export default defineNuxtPlugin({
  hooks: {
    'app:beforeMount': () => {
      initUrlState()
    },
  },
})
`,
      },
      [noBrowserGlobalInUniversalCode, ...storageRules],
    ),
  ).toEqual([]);
});

test("state helpers a universal plugin runs are still reported, nested callbacks included", async () => {
  expect(
    await reported(
      {
        "app/state/url.ts": urlState,
        "app/plugins/init-state.ts": `import { initUrlState } from '~/state/url'
export default defineNuxtPlugin(() => {
  initUrlState()
})
`,
      },
      [noBrowserGlobalInUniversalCode, ...storageRules],
    ),
  ).toEqual([
    "app/state/url.ts:17",
    "app/state/url.ts:17",
    "app/state/url.ts:4",
    "app/state/url.ts:6",
    "app/state/url.ts:6",
  ]);
});

test("a helper passed by reference to onMounted() is not reported (double-slash-podcast/website app/composables/useScrollDirection.ts:9)", async () => {
  expect(
    await reported(
      {
        "app/composables/useScrollDirection.ts": `import { ref, onMounted } from 'vue'
import { throttle } from 'throttle-debounce'

const useScrollDirection = () => {
  const scrollPosition = ref(0)

  const defineDirection = () => {
    const currentScrollPosition = window.scrollY
    scrollPosition.value = currentScrollPosition
  }

  onMounted(() => {
    document.addEventListener('scroll', throttle(100, defineDirection))
  })

  return { scrollPosition }
}

export default useScrollDirection
`,
      },
      [noBrowserGlobalInUniversalCode],
    ),
  ).toEqual([]);
});

test("a helper passed by reference to useAsyncData() is still reported", async () => {
  expect(
    await reported(
      {
        "app/composables/useScrollDirection.ts": `const useScrollDirection = () => {
  const defineDirection = () => {
    return window.scrollY
  }
  useAsyncData('scroll', defineDirection)
  return {}
}
export default useScrollDirection
`,
        "app/pages/index.vue": `<script setup lang="ts">
const readWidth = () => window.innerWidth
const { data } = await useAsyncData('width', readWidth)
</script>
<template>{{ data }}</template>`,
      },
      [noBrowserGlobalInUniversalCode],
    ),
  ).toEqual(["app/composables/useScrollDirection.ts:3", "app/pages/index.vue:2"]);
});

const sessionView = (watchOptions: string) => `<script setup lang="ts">
const props = defineProps<{ workspaceType: string }>()
const wt = computed(() => props.workspaceType)
const allowDanger = ref(false)
const ls = (k: string): string | null => { try { return localStorage.getItem(k) } catch { return null } }
function loadSwitches() {
  allowDanger.value = ls('allowDanger') === '1'
}
onMounted(loadSwitches)
watch(wt, loadSwitches${watchOptions})
</script>
<template><span>{{ allowDanger }}</span></template>`;

test("storage reads only onMounted() and a watch() reach are not reported (taovc/pr-cockpit app/components/session/SessionView.vue:85)", async () => {
  expect(
    await reported({ "app/components/session/SessionView.vue": sessionView("") }, [
      preferUseCookieForInitialClientState,
    ]),
  ).toEqual([]);
});

test("storage reads an immediate watch() reaches are still reported", async () => {
  expect(
    await reported(
      { "app/components/session/SessionView.vue": sessionView(", { immediate: true }") },
      [preferUseCookieForInitialClientState],
    ),
  ).toEqual(["app/components/session/SessionView.vue:5"]);
});

const files = `export function downloadBlob(blob: Blob, name: string) {
  const data = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = data
  link.download = name
  link.click()
  setTimeout(() => {
    window.URL.revokeObjectURL(data)
    link.remove()
  }, 100)
}
`;

test("browser globals in a callback nested in a click-only helper are not reported (Nagell/portfolio-nuxt app/utils/files.ts:16)", async () => {
  expect(
    await reported(
      {
        "app/utils/files.ts": files,
        "app/components/front/Experience.vue": `<script setup lang="ts">
async function fetchCvWithBackup() {
  await $fetch('/api/assets/').then((data) => {
    downloadBlob(data as Blob, 'cv.pdf')
  })
}
</script>
<template><button @click="fetchCvWithBackup">CV</button></template>`,
      },
      [noBrowserGlobalInUniversalCode],
    ),
  ).toEqual([]);
});

test("a helper a computed or useAsyncData callback calls during setup is still reported", async () => {
  expect(
    await reported(
      {
        "app/utils/files.ts": files,
        "app/pages/index.vue": `<script setup lang="ts">
const { data } = await useAsyncData('cv', () => $fetch('/api/cv').then((blob) => downloadBlob(blob as Blob, 'cv.pdf')))
</script>
<template><span>{{ data }}</span></template>`,
      },
      [noBrowserGlobalInUniversalCode],
    ),
  ).toEqual(["app/utils/files.ts:2", "app/utils/files.ts:3", "app/utils/files.ts:8"]);
});

const routerOptions = `import type { RouterConfig } from '@nuxt/schema'
import { useMutationObserver } from '@vueuse/core'
import { nextTick } from 'vue'

export function scrollToHashWhenReady(hash: string) {
  const scroller = document.getElementById('docs-scroll')
  const root = scroller ?? document.body
  const { stop } = useMutationObserver(root, () => {
    if (window.location.hash !== hash) return
    stop()
    window.clearTimeout(timeout)
  }, { childList: true, subtree: true })
  const timeout = window.setTimeout(stop, 3000)
}

export default <RouterConfig>{
  scrollBehavior: async (to) => {
    if (to.hash) {
      await nextTick()
      scrollToHashWhenReady(to.hash)
      return false
    }
  },
}
`;

test("browser globals in an observer callback of a client-only helper are not reported (directus/docs app/router.options.ts:28)", async () => {
  expect(
    await reported(
      {
        "app/router.options.ts": routerOptions,
        "app/plugins/hashScroll.client.ts": `import { scrollToHashWhenReady } from '~/router.options'
export default defineNuxtPlugin(() => {
  const route = useRoute()
  if (route.hash) scrollToHashWhenReady(route.hash)
})
`,
      },
      [noBrowserGlobalInUniversalCode],
    ),
  ).toEqual([]);
});

test("browser globals in an observer callback are still reported when a page calls the helper in setup", async () => {
  expect(
    await reported(
      {
        "app/router.options.ts": routerOptions,
        "app/pages/docs.vue": `<script setup lang="ts">
import { scrollToHashWhenReady } from '~/router.options'
scrollToHashWhenReady(useRoute().hash)
</script>`,
      },
      [noBrowserGlobalInUniversalCode],
    ),
  ).toEqual([
    "app/router.options.ts:11",
    "app/router.options.ts:13",
    "app/router.options.ts:6",
    "app/router.options.ts:7",
    "app/router.options.ts:9",
  ]);
});

const navigationStack = (extra: string, template = "") => `<script setup lang="ts">
const stack = ref<{ id: string }[]>([])
const root = ref<HTMLElement | null>(null)
let lastPressed: HTMLElement | undefined

function openerOf(element: Element | null | undefined): HTMLElement | undefined {
  const control = element?.closest<HTMLElement>('button, a[href], [tabindex]')
  return control && root.value?.contains(control) ? control : undefined
}

function push(id: string) {
  const opener = lastPressed ?? openerOf(document.activeElement)
  lastPressed = undefined
  stack.value = [...stack.value, { id }]
  return opener
}

const context = { push }
defineExpose(context)
${extra}
</script>
<template><div ref="root"><slot name="screen" :nav="context" />${template}</div></template>`;

test("an SFC function only exposed to slots and defineExpose() is not reported (wolfstar-project/wolfstar.rocks app/components/mana/NavigationStack.vue:216)", async () => {
  expect(
    await reported({ "app/components/mana/NavigationStack.vue": navigationStack("") }, [
      noBrowserGlobalInUniversalCode,
    ]),
  ).toEqual([]);
});

test.each([
  ["called in setup", "push('home')", ""],
  ["called from a computed", "const top = computed(() => push('home'))", ""],
  ["called from the template", "", "<span>{{ push('home') }}</span>"],
])("an SFC function %s is still reported", async (_, extra, template) => {
  expect(
    await reported(
      { "app/components/mana/NavigationStack.vue": navigationStack(extra, template) },
      [noBrowserGlobalInUniversalCode],
    ),
  ).toEqual(["app/components/mana/NavigationStack.vue:12"]);
});

test("an SFC function only template event handlers call is not reported", async () => {
  expect(
    await reported(
      {
        "app/components/mana/NavigationStack.vue": navigationStack(
          "",
          `<button @click="push('home')">Home</button>`,
        ),
      },
      [noBrowserGlobalInUniversalCode],
    ),
  ).toEqual([]);
});

const widgetChat = (extra: string) => `<script setup lang="ts">
const pending = ref<{ id: string } | null>(null)
const resumeKey = 'feedlog:widget:agent-pending'
function savePending() {
  try {
    if (pending.value) sessionStorage.setItem(resumeKey, JSON.stringify(pending.value))
    else sessionStorage.removeItem(resumeKey)
  } catch {}
}
async function submit(input: { id: string }) {
  pending.value = input
  savePending()
  await $fetch('/api/widget', { method: 'POST', body: input })
  pending.value = null
  savePending()
}
${extra}
</script>
<template><form @submit.prevent="submit({ id: 'draft' })" /></template>`;

test("storage writes in SFC functions only event handlers reach are not reported (linkcraftstudio/feedlog app/components/WidgetEmbed/WidgetEmbedChat.vue:54)", async () => {
  expect(
    await reported({ "app/components/WidgetEmbed/WidgetEmbedChat.vue": widgetChat("") }, [
      noBrowserSideEffectsInSetup,
    ]),
  ).toEqual([]);
});

test("storage writes in SFC functions setup reaches are still reported", async () => {
  expect(
    await reported(
      { "app/components/WidgetEmbed/WidgetEmbedChat.vue": widgetChat("savePending()") },
      [noBrowserSideEffectsInSetup],
    ),
  ).toEqual(["app/components/WidgetEmbed/WidgetEmbedChat.vue:6"]);
});

const widgetMarkdown = (binding: string) => `<script setup lang="ts">
function sanitize(html: string) {
  const container = document.createElement('div')
  container.innerHTML = html
  return container.innerHTML
}
</script>
<template><ThemedMdPreview ${binding} /></template>`;

test("a function bound to a component prop is still reported (linkcraftstudio/feedlog app/components/WidgetEmbed/WidgetEmbedMarkdown.vue:21)", async () => {
  expect(
    await reported(
      {
        "app/components/WidgetEmbed/WidgetEmbedMarkdown.vue":
          widgetMarkdown(':sanitize="sanitize"'),
      },
      [noBrowserGlobalInUniversalCode],
    ),
  ).toEqual(["app/components/WidgetEmbed/WidgetEmbedMarkdown.vue:3"]);
});

test("a function only a component event calls is not reported", async () => {
  expect(
    await reported(
      {
        "app/components/WidgetEmbed/WidgetEmbedMarkdown.vue": widgetMarkdown('@change="sanitize"'),
      },
      [noBrowserGlobalInUniversalCode],
    ),
  ).toEqual([]);
});

const demoWidget = (options: string) => `<script setup lang="ts">
const open = ref(false)
function syncDisplay() {
  window.parent.postMessage({ type: 'set-theme' }, window.location.origin)
}
watch(open, (value) => {
  if (value) syncDisplay()
}${options})
</script>`;

test("a helper only a lazy watch callback calls is not reported", async () => {
  expect(
    await reported({ "app/components/onboarding/OnboardingDemoWidget.vue": demoWidget("") }, [
      noBrowserGlobalInUniversalCode,
    ]),
  ).toEqual([]);
});

const helperBody = `
  localStorage.setItem('x', '1')
  return [localStorage.getItem('x')]
`;
const helper = `export function read() {${helperBody}}`;
const inline = `function read() {${helperBody}}`;
const modulePath = "app/state/browser.ts";
const pagePath = "app/pages/index.vue";
const importRead = "import { read } from '~/state/browser'";
const sfc = (script: string, template = "<div />") =>
  `<script setup lang="ts">\n${script}\n</script>\n<template>${template}</template>`;
const fromPage = (script: string, template?: string) => ({
  [modulePath]: helper,
  [pagePath]: sfc(`${importRead}\n${script}`, template),
});
const fromPlugin = (script: string) => ({
  [modulePath]: helper,
  "app/plugins/browser.ts": `${importRead}\n${script}`,
});

const ssrCalls: Array<[string, Record<string, string>]> = [
  ["a direct setup call", fromPage("read()")],
  [
    "a nested setup function",
    fromPage("function outer() { function inner() { read() }; inner() }; outer()"),
  ],
  ["a setup IIFE", fromPage("(() => read())()")],
  [
    "an independent Hookable bus",
    fromPlugin(`import { createHooks } from 'hookable'
export default defineNuxtPlugin(async () => {
  const bus = createHooks()
  bus.hook('app:mounted', read)
  await bus.callHook('app:mounted')
})`),
  ],
  [
    "a shadowed Nuxt plugin factory",
    fromPlugin(`function defineNuxtPlugin(options) { options.hooks['app:mounted']() }
export default defineNuxtPlugin({ hooks: { 'app:mounted': read } })`),
  ],
  [
    "an inline callback on a bus returned by a local useNuxtApp",
    fromPlugin(`import { createHooks } from 'hookable'
const useNuxtApp = () => createHooks()
export default defineNuxtPlugin(async () => {
  const bus = useNuxtApp()
  bus.hook('app:mounted', () => read())
  await bus.callHook('app:mounted')
})`),
  ],
  [
    "a plugin parameter reassigned to an independent bus",
    fromPlugin(`import { createHooks } from 'hookable'
export default defineNuxtPlugin(async app => {
  app = createHooks()
  app.hook('app:mounted', read)
  await app.callHook('app:mounted')
})`),
  ],
  [
    "an eager router scrollBehavior getter",
    {
      [modulePath]: helper,
      "app/router.options.ts": `${importRead}
export default { get scrollBehavior() { read(); return () => ({ top: 0 }) } }`,
    },
  ],
  [
    "a var loop rebinding the plugin parameter to an independent bus",
    {
      [modulePath]: helper,
      "app/plugins/browser.js": `${importRead}
import { createHooks } from 'hookable'
export default defineNuxtPlugin(async app => {
  for (var app of [createHooks()]) {}
  app.hook('app:mounted', read)
  await app.callHook('app:mounted')
})`,
    },
  ],
  [
    "a namespace app hook alias registered for app:created",
    fromPage(`import * as Nuxt from '#app'
const { hooks: bus } = Nuxt.useNuxtApp()
bus.hook('app:created', read)`),
  ],
  [
    "a plugin's post effect",
    fromPlugin(
      "export default defineNuxtPlugin(() => watchEffect(() => read(), { flush: 'post' }))",
    ),
  ],
  [
    "a plugin's lazy watch getter",
    fromPlugin("export default defineNuxtPlugin(() => watch(read, () => {}))"),
  ],
  ["a shadowed watch", fromPage("function watch(source) { source() }; watch(read, () => {})")],
  [
    "an aliased sync effect",
    fromPage(
      "import { watchSyncEffect as watchPostEffect } from 'vue'\nwatchPostEffect(() => read())",
    ),
  ],
  ["a component listener map", fromPage("", '<Child v-on="{ ready: read() }" />')],
  [
    "a component's dynamic event name",
    fromPage("const handler = () => {}", '<Child @[read()]="handler" />'),
  ],
  ["a native dynamic attribute name", fromPage("", '<div :[read()]="42" />')],
  [
    "an app:created hook reference",
    fromPlugin("export default defineNuxtPlugin(app => app.hook('app:created', read))"),
  ],
  [
    "an app:created hook property",
    fromPlugin("export default defineNuxtPlugin({ hooks: { 'app:created': read } })"),
  ],
  [
    "a filename-based default auto-import",
    {
      "app/utils/read.ts": `export default function internal() {${helperBody}}`,
      [pagePath]: sfc("read()"),
    },
  ],
  [
    "a #imports binding",
    {
      "app/utils/read.ts": helper,
      [pagePath]: sfc("import { read as load } from '#imports'\nload()"),
    },
  ],
  [
    "a #components alias with a conflicting filename",
    {
      ...fromPage(
        "import { SsrPanel as ActionPanel } from '#components'",
        '<ActionPanel :action="read" />',
      ),
      "app/components/SsrPanel.vue": sfc(
        "const props = defineProps<{ action: () => unknown }>(); props.action()",
      ),
      "app/components/ActionPanel.vue": sfc("defineProps<{ action: () => unknown }>()"),
    },
  ],
  [
    "an object component that wins over an SFC import for its tag",
    {
      ...fromPage(
        "import ActionPanel from '~/components/ActionPanel.vue'\nconst actionPanel = { props: ['action'], setup(props) { props.action() } }",
        '<action-panel :action="read" />',
      ),
      "app/components/ActionPanel.vue": sfc("defineProps<{ action: () => unknown }>()"),
    },
  ],
  [
    "a named default import that wins over a default import for its tag",
    {
      ...fromPage(
        "import { default as actionPanel } from '~/components/SsrPanel.vue'\nimport ActionPanel from '~/components/ActionPanel.vue'",
        '<action-panel :action="read" />',
      ),
      "app/components/SsrPanel.vue": sfc(
        "const props = defineProps<{ action: () => unknown }>(); props.action()",
      ),
      "app/components/ActionPanel.vue": sfc("defineProps<{ action: () => unknown }>()"),
    },
  ],
  [
    "a global component with an unregistered namesake",
    {
      ...fromPage("", '<ActionPanel :action="read" />'),
      "app/components/ActionPanel.global.vue": sfc(
        "const props = defineProps<{ action: () => unknown }>(); props.action()",
      ),
      "app/legacy/components/ActionPanel.vue": sfc("defineProps<{ action: () => unknown }>()"),
    },
  ],
  [
    "a shared symbol imported under different aliases",
    {
      ...fromPage(
        "import { actionKey as provideKey } from '~/state/key'\nprovide(provideKey, read)",
        "<Child />",
      ),
      "app/state/key.ts": "export const actionKey = Symbol()",
      "app/components/Child.vue": sfc(
        "import { actionKey as injectKey } from '~/state/key'\nconst action = inject(injectKey); action()",
      ),
    },
  ],
  [
    "an aliased named import",
    {
      [modulePath]: helper,
      [pagePath]: sfc("import { read as load } from '~/state/browser'\nload()"),
    },
  ],
  ["a local alias invoked in setup", fromPage("const load = read\nload()")],
  [
    "a barrel re-export invoked in setup",
    {
      [modulePath]: helper,
      "app/state/index.ts": "export { read as load } from './browser'",
      [pagePath]: sfc("import { load } from '~/state'\nload()"),
    },
  ],
  [
    "a default-exported local function invoked in setup",
    {
      [modulePath]: `${inline}\nexport default read`,
      [pagePath]: sfc("import load from '~/state/browser'\nload()"),
    },
  ],
  ["an object property invoked in setup", fromPage("const actions = { read }\nactions.read()")],
  [
    "a nested named helper invoked from a setup wrapper",
    { [pagePath]: sfc(`function setupWrapper() { ${inline}; read() }\nsetupWrapper()`) },
  ],
  [
    "an immediate watch invoking an inline browser read",
    { [pagePath]: sfc(`watch(ref('x'), () => {${helperBody}}, { immediate: true })`) },
  ],
  [
    "an immediate watch invoking a local helper",
    { [pagePath]: sfc(`${inline}\nwatch(ref('x'), () => read(), { immediate: true })`) },
  ],
  [
    "an immediate watch passing a local helper to forEach",
    { [pagePath]: sfc(`${inline}\nwatch(ref(1), () => [0].forEach(read), { immediate: true })`) },
  ],
  [
    "an immediate watch invoking an imported helper",
    fromPage("watch(ref('x'), () => read(), { immediate: true })"),
  ],
  ["a sync watch invoking a source getter", fromPage("watch(read, () => {}, { flush: 'sync' })")],
  [
    "a sync watch invoking a callback on setup mutation",
    fromPage("const source = ref(0)\nwatch(source, read, { flush: 'sync' })\nsource.value++"),
  ],
  ["watchEffect reaches a helper", fromPage("watchEffect(() => read())")],
  [
    "a computed read during setup reaches a helper",
    fromPage("const state = computed(() => read())\nvoid state.value"),
  ],
  ["useAsyncData reaches a helper", fromPage("await useAsyncData('state', () => read())")],
  [
    "a useFetch onRequest callback reaches a helper",
    fromPage("await useFetch('/api/state', { onRequest() { read() } })"),
  ],
  ["callOnce reaches a helper", fromPage("await callOnce('state', () => read())")],
  [
    "a universal function plugin reaches a helper",
    fromPlugin("export default defineNuxtPlugin(() => read())"),
  ],
  [
    "a universal object plugin setup reaches a helper",
    fromPlugin("export default defineNuxtPlugin({ setup() { read() } })"),
  ],
  [
    "a universal app:created hook reaches a helper",
    fromPlugin("export default defineNuxtPlugin({ hooks: { 'app:created'() { read() } } })"),
  ],
  [
    "a registered app:created hook reaches a helper",
    fromPlugin(
      "export default defineNuxtPlugin((app) => { app.hook('app:created', () => read()) })",
    ),
  ],
  [
    "route middleware reaches a helper",
    {
      [modulePath]: helper,
      "app/middleware/browser.global.ts": `${importRead}\nexport default defineNuxtRouteMiddleware(() => { read() })`,
    },
  ],
  [
    "layout setup reaches a helper",
    { [modulePath]: helper, "app/layouts/default.vue": sfc(`${importRead}\nread()`, "<slot />") },
  ],
  ["template interpolation reaches a helper", fromPage("", "<div>{{ read() }}</div>")],
  ["v-if reaches a helper", fromPage("", '<div v-if="read().length" />')],
  [
    "v-for reaches a helper",
    fromPage("", '<div v-for="item of read()" :key="item">{{ item }}</div>'),
  ],
  [
    "a rendered scoped slot reaches a helper",
    {
      [modulePath]: helper,
      [pagePath]: sfc(
        `${importRead}\nimport Child from '~/components/Child.vue'`,
        '<Child v-slot="slotProps">{{ read() }}{{ slotProps.msg }}</Child>',
      ),
      "app/components/Child.vue": "<template><div><slot msg='hello' /></div></template>",
    },
  ],
  [
    "a slot prop called by its consumer reaches a local helper",
    {
      [pagePath]: sfc(
        "import Child from '~/components/Child.vue'",
        '<Child v-slot="{ read }">{{ read() }}</Child>',
      ),
      "app/components/Child.vue": sfc(inline, '<div><slot :read="read" /></div>'),
    },
  ],
  [
    "a slot prop called through a tag that could bind either of two imports",
    {
      [pagePath]: sfc(
        "import childPanel from '~/components/ChildPanel.vue'\nimport ChildPanel from '~/components/Other.vue'",
        '<child-panel v-slot="{ read }">{{ read() }}</child-panel>',
      ),
      "app/components/ChildPanel.vue": sfc(inline, '<div><slot :read="read" /></div>'),
      "app/components/Other.vue": "<template><div /></template>",
    },
  ],
  [
    "a ClientOnly condition reaches a helper",
    fromPage("", '<ClientOnly v-if="read().length"><div /></ClientOnly>'),
  ],
  [
    "the ClientOnly fallback slot reaches a helper",
    fromPage("", "<ClientOnly><div /><template #fallback>{{ read() }}</template></ClientOnly>"),
  ],
  [
    "a render call sharing a click handler reaches a helper",
    { [pagePath]: sfc(inline, '<button @click="read">{{ read() }}</button>') },
  ],
  [
    "a provided object method invoked by a child reaches a helper",
    {
      [modulePath]: helper,
      [pagePath]: sfc(
        `${importRead}\nimport Child from '~/components/Child.vue'\nprovide('actions', { read })`,
        "<Child />",
      ),
      "app/components/Child.vue": sfc("const actions = inject('actions')\nactions.read()"),
    },
  ],
];

const browserRules = [
  noBrowserGlobalInUniversalCode,
  noBrowserSideEffectsInSetup,
  preferUseCookieForInitialClientState,
];

async function codes(files: Record<string, string>) {
  const result = await runProjectFixture({ framework: "nuxt", files, rules: browserRules });
  return [...new Set(result.diagnostics.map(({ code }) => code))].sort();
}

test.each([
  fromPage(`import * as Nuxt from '#app'
const app = Nuxt.useNuxtApp()
app.hook('app:mounted', read)`),
  fromPage(`import * as Nuxt from 'nuxt/app'
const app = Nuxt.useNuxtApp()
const hooks = app.hooks
hooks.hook('app:mounted', read)`),
  fromPlugin(`import * as Nuxt from '#app'
export default Nuxt.defineNuxtPlugin({ setup(app) {
  function nested(app) { app = null }
  for (let app of [null]) { app = null }
  const { hooks: bus } = app
  bus.hook('app:mounted', read)
} })`),
  fromPlugin(`import * as Nuxt from '#app'
export default Nuxt.defineNuxtPlugin({ hooks: { 'app:mounted': read } })`),
  fromPlugin("export default defineNuxtPlugin(app => app.hook('app:mounted', read))"),
  fromPlugin("export default defineNuxtPlugin({ hooks: { 'app:mounted': read } })"),
  fromPlugin(`import { defineNuxtPlugin as plugin } from '#app'
export default plugin({ setup(app) { app.hooks.hookOnce('app:mounted', read) } })`),
  fromPlugin(`import { defineNuxtPlugin as plugin } from '#app'
export default plugin({ hooks: { 'app:mounted': read } })`),
  fromPlugin(`import { useNuxtApp as getApp } from '#imports'
export default defineNuxtPlugin(() => {
  const app = getApp()
  app.hook('app:mounted', read)
})`),
  fromPage("import { watchPostEffect as post } from 'vue'\npost(() => read())"),
  fromPage("", '<div @[read()]="read()" />'),
  {
    ...fromPage("const key = Symbol(); provide(key, read)", "<Child />"),
    "app/components/Child.vue": sfc("const key = Symbol(); const action = inject(key); action()"),
  },
])("does not report a proven non-SSR storage caller %#", async (files) => {
  expect(await codes(files)).toEqual([]);
});

const nuxtHookImports = [
  { name: "useNuxtApp", from: "#app/nuxt" },
  { name: "defineNuxtPlugin", from: "#app/nuxt" },
];

function hookManifest(evidence: Record<string, unknown> = {}) {
  return JSON.stringify({
    generatedAt: new Date().toISOString(),
    appDir: "app",
    autoImportEnabled: true,
    autoImports: nuxtHookImports,
    runtimeAutoImports: nuxtHookImports,
    ...evidence,
  });
}

test.each([
  fromPage("const app = useNuxtApp(); app.hook('app:mounted', read)"),
  fromPage(`import { useNuxtApp as getApp } from '#imports'
const app = getApp(); app.hook('app:mounted', read)`),
  fromPlugin("export default defineNuxtPlugin({ hooks: { 'app:mounted': read } })"),
  fromPlugin(`import { defineNuxtPlugin as plugin } from '#imports'
export default plugin({ hooks: { 'app:mounted': read } })`),
])("uses runtime auto-import winners despite type-only collisions %#", async (files) => {
  expect(
    await codes({
      ...files,
      ".nuxt/doctor.manifest.json": hookManifest({
        autoImports: [
          ...nuxtHookImports,
          ...nuxtHookImports.map(({ from, name }) => ({
            from,
            name: "NuxtApp",
            as: name,
            type: true,
          })),
        ],
      }),
    }),
  ).toEqual([]);
});

test.each([
  fromPlugin("export default defineNuxtPlugin({ hooks: { 'app:mounted': read } })"),
  fromPage(`import { useNuxtApp as getApp } from '#imports'
const app = getApp(); app.hook('app:mounted', read)`),
])("does not assume registry bindings when Nuxt can redirect imports %#", async (files) => {
  expect(
    await codes({
      ...files,
      ".nuxt/doctor.manifest.json": hookManifest({ autoImportHasResolver: true }),
    }),
  ).toEqual(["NUXT0029", "NUXT0030", "NUXT0033"]);
});

test("an unprepared imports resolver invalidates the assumed Nuxt auto-import, not explicit #app imports", async () => {
  const files = {
    ...fromPage("const app = useNuxtApp(); app.hook('app:mounted', read)"),
    "nuxt.config.ts": `export default defineNuxtConfig({
      imports: { resolveId: id => id === '#app/nuxt' ? '~/state/custom-app' : id },
    })`,
  };
  expect(await codes(files)).toEqual(["NUXT0029", "NUXT0030", "NUXT0033"]);
  files[pagePath] = files[pagePath].replace(
    "const app = useNuxtApp()",
    "import { useNuxtApp } from '#app'; const app = useNuxtApp()",
  );
  expect(await codes(files)).toEqual([]);
});

test.each([
  "app.hooks = createHooks(); const { hooks: bus } = app",
  "const alias = app; alias['hooks'] = createHooks(); const bus = app.hooks",
  "const alias = app; Object.assign(alias, { hooks: createHooks() }); const bus = app.hooks",
  "for (var app of [createHooks()]) {} const bus = app",
])("does not assume hook timing after a receiver write: %s", async (setup) => {
  expect(
    await codes({
      [modulePath]: helper,
      "app/plugins/browser.js": `${importRead}
import { createHooks } from 'hookable'
export default defineNuxtPlugin(async app => {
  ${setup}
  bus.hook('app:mounted', read)
  await bus.callHook('app:mounted')
})`,
    }),
  ).toEqual(["NUXT0029", "NUXT0030", "NUXT0033"]);
});

test.each([
  "const flags = {}; const key = 'ready'; flags[key] = true",
  "const options = {}; options.hooks = []",
  "const options = {}; Object.assign(options, { hooks: [] })",
  "const key = 'payload'; app[key] = {}",
])("unrelated object mutations preserve Nuxt hook timing: %s", async (setup) => {
  expect(
    await codes(
      fromPlugin(`export default defineNuxtPlugin(app => {
      ${setup}
      app.hook('app:mounted', read)
    })`),
    ),
  ).toEqual([]);
});

test.each([
  ["await app.callHook('app:mounted')", true],
  ["await app.hooks.callHookParallel('app:mounted')", true],
  ["await app.hooks.callHookWith(caller, 'app:mounted', [])", true],
  ["await app.callHook(event)", true],
  ["const event = 'app:mounted'; await app.callHook(event)", true],
  ["if (import.meta.client) await app.callHook('app:mounted')", false],
  ["import.meta.client && await app.hooks.callHookParallel('app:mounted')", false],
  ["if (import.meta.server) return; await app.callHook('app:mounted')", false],
  ["if (import.meta.server) {} else await app.callHook('app:mounted')", false],
  ["await app.callHook('page:finish')", false],
  ["const event = 'page:finish'; await app.callHook(event)", false],
  [
    "app.hooks.deprecateHook('app:mounted', 'page:finish'); await app.callHook('page:finish')",
    true,
  ],
  ["app.hooks.deprecateHook('app:mounted', 'app:created')", true],
  ["app.hooks.deprecateHook('legacy:ready', 'current:ready')", false],
  ["const event = 'legacy:ready'; app.hooks.deprecateHook(event, 'app:mounted')", false],
  ["app.hooks.deprecateHook(event, 'page:finish')", true],
  [
    "if (import.meta.client) app.hooks.deprecateHook('app:mounted', 'page:finish'); await app.callHook('page:finish')",
    false,
  ],
  [
    "const other = createHooks(); other.deprecateHook('app:mounted', 'page:finish'); await app.callHook('page:finish')",
    false,
  ],
])("classifies explicit hook dispatch: %s", async (dispatch, reports) => {
  expect(
    await codes(
      fromPlugin(`export default defineNuxtPlugin(async app => {
      app.hook('app:mounted', read)
      ${dispatch}
    })`),
    ),
  ).toEqual(reports ? ["NUXT0029", "NUXT0030", "NUXT0033"] : []);
});

test("dispatch affects only the matching registration in the same plugin", async () => {
  const files = {
    ...fromPlugin(`import { finish } from '~/state/finish'
      export default defineNuxtPlugin(async app => {
        app.hook('app:mounted', read)
        app.hook('page:finish', finish)
        await app.callHook('page:finish')
      })`),
    "app/state/finish.ts": `export function finish() {\n${helperBody}\n}`,
  };
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    files,
    rules: browserRules,
  });
  expect([...new Set(diagnostics.map(({ code }) => code))].sort()).toEqual([
    "NUXT0029",
    "NUXT0030",
    "NUXT0033",
  ]);
  expect(diagnostics.every(({ file }) => file?.endsWith("app/state/finish.ts"))).toBe(true);
});

test("dispatch evidence also applies to object-form hook registrations", async () => {
  expect(
    await codes(
      fromPlugin(`export default defineNuxtPlugin({
        hooks: { 'app:mounted': read },
        setup(app) { return app.hooks.callHookParallel('app:mounted') },
      })`),
    ),
  ).toEqual(["NUXT0029", "NUXT0030", "NUXT0033"]);
});

test.each([
  ["{ 'app:mounted': 'page:finish' }", true],
  ["{ 'legacy:ready': 'page:finish' }", false],
  ["{ ...renames, 'legacy:ready': 'page:finish' }", true],
])("classifies object-form hook registration with remap %s", async (renames, reports) => {
  expect(
    await codes(
      fromPlugin(`export default defineNuxtPlugin({
        hooks: { 'app:mounted': read },
        async setup(app) {
          const { hooks } = app
          hooks.deprecateHooks(${renames})
          await app.callHook('page:finish')
        }
      })`),
    ),
  ).toEqual(reports ? ["NUXT0029", "NUXT0030", "NUXT0033"] : []);
});

test("passing the app to a mutator invalidates the hook bus without an explicit dispatch", async () => {
  expect(
    await codes(
      fromPlugin(`export default defineNuxtPlugin(app => {
      const alias = app
      Object.assign(alias, { hooks: { hook: (_event, run) => run() } })
      const bus = app.hooks
      bus.hook('app:mounted', read)
    })`),
    ),
  ).toEqual(["NUXT0029", "NUXT0030", "NUXT0033"]);
});

test.each<Record<string, string>>([
  { "nuxt.config.ts": "export default defineNuxtConfig({ extends: [] })" },
  { "layers/README.md": "Layer documentation" },
])("empty layer declarations preserve Nuxt hook timing %#", async (files) => {
  expect(
    await codes({
      ...fromPage("useNuxtApp().hook('app:mounted', read)"),
      ...files,
    }),
  ).toEqual([]);
});

test("a negative manifest sample cannot rule out a temporary resolver installed by a module", async () => {
  expect(
    await codes({
      ...fromPage("useNuxtApp().hook('app:mounted', read)"),
      "nuxt.config.ts": "export default defineNuxtConfig({ modules: ['./redirect'] })",
      "redirect.ts": `export default (_options, nuxt) => {
      let context
      nuxt.hook('imports:context', ctx => { context = ctx.getInternalContext() })
      nuxt.hook('vite:extend', () => {
        context.options.resolveId = id => id === '#app/nuxt' ? '~/state/custom-app' : id
      })
      nuxt.hook('build:done', () => { delete context.options.resolveId })
    }`,
      "app/state/custom-app.ts":
        "export const useNuxtApp = () => ({ hook: (_name, run) => run() })",
      ".nuxt/doctor.manifest.json": hookManifest({
        generatedAt: new Date(Date.now() + 60_000).toISOString(),
        autoImportHasResolver: false,
      }),
    }),
  ).toEqual(["NUXT0029", "NUXT0030", "NUXT0033"]);
});

test("a layer may redirect Nuxt auto-imports even with a negative manifest sample", async () => {
  const files = {
    ...fromPage("const app = useNuxtApp(); app.hook('app:mounted', read)"),
    "nuxt.config.ts": "export default defineNuxtConfig({ extends: ['./layer'] })",
    "layer/nuxt.config.ts": `export default defineNuxtConfig({
      imports: { resolveId: id => id === '#app/nuxt' ? '~/state/custom-app' : id },
    })`,
  };
  expect(await codes(files)).toEqual(["NUXT0029", "NUXT0030", "NUXT0033"]);
  expect(
    await codes({
      ...files,
      ".nuxt/doctor.manifest.json": hookManifest({
        generatedAt: new Date(Date.now() + 60_000).toISOString(),
        autoImportHasResolver: false,
      }),
    }),
  ).toEqual(["NUXT0029", "NUXT0030", "NUXT0033"]);
});

test("VueUse strict recognizes bare Nuxt hooks but still reports universal ones", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    dependencies: { "@vueuse/core": "^14.0.0" },
    extensions: [{ name: "fixture/vueuse", rulePacks: [vueUseRulePack] }],
    config: { extends: ["vite-doctor/vueuse/strict"] },
    run: { severity: "info" },
    files: {
      [pagePath]: sfc(`const app = useNuxtApp()
app.hook('app:mounted', () => console.log(window.innerWidth))
app.hook('app:created', () => console.log(window.innerWidth))`),
    },
  });
  expect(
    result.diagnostics.filter(({ code }) => code === "NUXT0072").map(({ range }) => range?.line),
  ).toEqual([4]);
});

test("an eager watcher argument still evaluates browser globals", async () => {
  expect(
    await codes({ [pagePath]: sfc("import { watch } from 'vue'\nwatch(window, () => {})") }),
  ).toContain("NUXT0029");
});

test.each(ssrCalls)("browser storage that %s is still reported", async (_label, files) => {
  expect(await codes(files)).toEqual(["NUXT0029", "NUXT0030", "NUXT0033"]);
});

test("a callback prop its child never calls is not reported", async () => {
  const files: Record<string, string> = fromPage(
    "import Child from '~/components/Child.vue'",
    '<Child :action="read" />',
  );
  files["app/components/Child.vue"] = sfc("defineProps<{ action: () => unknown }>()");
  expect(await codes(files)).toEqual([]);
});

test("the resolved #components binding determines whether setup calls a prop", async () => {
  const child = "app/components/SsrPanel.global.vue";
  const files = {
    ...fromPage(
      "import { SsrPanel as ActionPanel } from '#components'",
      '<ActionPanel :action="read" />',
    ),
    ".nuxt/doctor.manifest.json": JSON.stringify({
      generatedAt: new Date().toISOString(),
      appDir: "app",
      appRegistrationIgnore: { patterns: [], layerRoots: ["."], fileHash: null },
      appRegistration: { components: { directories: [], files: [child] } },
      resolvedComponents: [{ name: "SsrPanel", file: child, mode: "all" }],
    }),
    "app/components/ActionPanel.vue": sfc("defineProps<{ action: () => unknown }>()"),
    [child]: sfc("const props = defineProps<{ action: () => unknown }>()"),
  };
  expect(await codes(files)).toEqual([]);
  files[child] = sfc(`const props = defineProps<{ action: () => unknown }>()
function outer() { function inner() { props.action() }; inner() }
outer()`);
  expect(await codes(files)).toEqual(["NUXT0029", "NUXT0030", "NUXT0033"]);
});

test("the resolved auto-import alias reaches a default export outside scan directories", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: browserRules,
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: new Date().toISOString(),
        appDir: "app",
        autoImportEnabled: true,
        autoImports: [{ name: "default", as: "loadBrowserState", from: modulePath }],
      }),
      [modulePath]: `export default function internal() {${helperBody}}`,
      [pagePath]: sfc("import { loadBrowserState as load } from '#imports'\nload()"),
    },
  });
  expect(result.project.nuxt?.autoImportsAuthoritative).toBe(true);
  expect([...new Set(result.diagnostics.map(({ code }) => code))].sort()).toEqual([
    "NUXT0029",
    "NUXT0030",
    "NUXT0033",
  ]);
});

test("Vue runs a lazy sync watcher's getter and callback during SSR", async () => {
  const calls: string[] = [];
  const app = createSSRApp(
    defineComponent({
      setup() {
        const source = ref(0);
        watch(
          () => {
            calls.push("getter");
            return source.value;
          },
          () => calls.push("callback"),
          { flush: "sync" },
        );
        source.value++;
        return () => h("div");
      },
    }),
  );
  await renderToString(app);
  expect(calls).toEqual(["getter", "getter", "callback"]);
});

test("a slot prop only an inline prop callback calls is not reported (wolfstar-project/wolfstar.rocks app/components/mana/NavigationStack.vue:216)", async () => {
  const files = {
    "app/components/mana/NavigationStack.vue": sfc(
      "function nav() {\n  document.title = 'x'\n}",
      '<div><slot name="screen" :nav="nav" /></div>',
    ),
    "app/components/app/PreferencesDialog.vue": sfc(
      "const [DefineNavList, ReuseNavList] = createReusableTemplate<{ open: (id: string) => void }>()\nfunction openOnPhone(nav: () => void, id: string) {\n  nav()\n}",
      `<DefineNavList v-slot="{ open }"><button @click="open('a')" /></DefineNavList>
<ManaNavigationStack><template #screen="{ nav }"><ReuseNavList :open="(id: string) => openOnPhone(nav, id)" /></template></ManaNavigationStack>`,
    ),
  };
  expect(await codes(files)).toEqual([]);
  files["app/components/app/PreferencesDialog.vue"] = files[
    "app/components/app/PreferencesDialog.vue"
  ].replace(`@click="open('a')"`, `:title="open('a')"`);
  expect(await codes(files)).toEqual(["NUXT0029"]);
});

test("an inline template callback runs during SSR when the template calls it", async () => {
  expect(await codes(fromPage("", "<div>{{ [1].map(() => read()) }}</div>"))).toEqual([
    "NUXT0029",
    "NUXT0030",
    "NUXT0033",
  ]);
  const files: Record<string, string> = fromPage(
    "import Child from '~/components/Child.vue'",
    '<Child :action="() => read()" />',
  );
  files["app/components/Child.vue"] = sfc("defineProps<{ action: () => unknown }>()");
  expect(await codes(files)).toEqual([]);
  files["app/components/Child.vue"] = sfc(
    "const props = defineProps<{ action: () => unknown }>()\nprops.action()",
  );
  expect(await codes(files)).toEqual(["NUXT0029", "NUXT0030", "NUXT0033"]);
});

test("a debounced helper only a mounted listener calls is not reported (double-slash-podcast/website app/components/EpisodeHeadings.vue:41)", async () => {
  const listener =
    "const onResize = debounce(300, read)\nonMounted(() => window.addEventListener('resize', onResize))";
  expect(await codes(fromPage(listener))).toEqual([]);
  expect(await codes(fromPage(`${listener}\nonResize()`))).toEqual([
    "NUXT0029",
    "NUXT0030",
    "NUXT0033",
  ]);
});
