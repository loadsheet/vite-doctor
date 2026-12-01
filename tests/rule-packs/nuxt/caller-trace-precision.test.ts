import { expect, test } from "vite-plus/test";
import {
  noBrowserGlobalInUniversalCode,
  noBrowserSideEffectsInSetup,
  preferUseCookieForInitialClientState,
} from "../../../src/rule-packs/nuxt/rules/nuxt.ts";
import { runRuleFixture } from "../../../src/core/testkit.ts";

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
