import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { buildNuxt, loadNuxt } from "nuxt/kit";
import { dirname, join } from "pathe";
import { expect, test } from "vite-plus/test";
import { defineDoctorExtension, defineRulePack, runDoctor } from "../../../src/core/index.ts";
import nuxtDoctorModule from "../../../src/rule-packs/nuxt/module.ts";
import { requireLifecycleCleanup } from "../../../src/rule-packs/vue/rules/vue/index.js";
import {
  noBrowserGlobalInUniversalCode,
  preferUseCookieForInitialClientState,
} from "../../../src/rule-packs/nuxt/rules/nuxt.ts";
import { runRuleFixture } from "../../../src/core/testkit.ts";

async function reported(rule: any, files: Record<string, string>) {
  const result = await runRuleFixture({ rule, framework: "nuxt", files });
  return result.diagnostics
    .map((item) => `${item.file?.replace(/^.*?\/app\//, "app/")}:${item.range?.line}`)
    .sort();
}

const onboarding = (
  initial = "false",
  extra = "",
) => `export function emitOnboardingEvent(action: string) {
  window.dispatchEvent(new CustomEvent('onboarding', { detail: { action } }))
}

export function useOnboarding() {
  const state = useState('onboarding', () => ({
    loaded: false,
    demoWarm: ${initial},
    demoOpen: ${initial},
    demoPanelOpen: false,
  }))
  let hintTimer: ReturnType<typeof setTimeout> | undefined

  function load(autoOpen: boolean) {
    if (state.value.loaded) return
    state.value.loaded = true
    if (autoOpen) openGuide()
  }
  function openGuide() {
    state.value.demoWarm = true
    clearTimeout(hintTimer)
    hintTimer = setTimeout(() => { state.value.demoPanelOpen = false }, 6000)
  }
  function tryDemo() {
    state.value.demoWarm = true
    state.value.demoOpen = true
    state.value.demoPanelOpen = true
  }
  function warmDemo() {
    state.value.demoWarm = true
  }
  function exitDemo() {
    state.value.demoOpen = false
  }
${extra}
  return { state, load, openGuide, warmDemo, tryDemo, exitDemo }
}
`;

// linkcraftstudio/feedlog app/components/onboarding/OnboardingDemoWidget.vue, trimmed.
const demoWidget = `<script setup lang="ts">
const { state, exitDemo } = useOnboarding()
const frame = ref<HTMLIFrameElement | null>(null)
const src = ref('')
const frameReady = ref(false)

const currentTheme = () => document.documentElement.classList.contains('dark') ? 'dark' : 'light'

function embedUrl() {
  const url = new URL('/widget/embed', window.location.origin)
  url.searchParams.set('theme', currentTheme())
  return url.toString()
}

function shownConversation(): Promise<string | null> {
  const target = frame.value?.contentWindow
  if (!target || !frameReady.value) return Promise.resolve(null)
  return new Promise((resolve) => {
    function done(id: string | null) {
      window.removeEventListener('message', receive)
      resolve(id)
    }
    function receive(event: MessageEvent) { done(String(event.data)) }
    window.addEventListener('message', receive)
    target.postMessage({ type: 'resume-state-request' }, window.location.origin)
  })
}

async function guestConversations() {
  const token = localStorage.getItem('guest-token')
  return token ? [token] : []
}

let poller: ReturnType<typeof setInterval> | undefined
async function checkLanded() {
  if (document.hidden || !state.value.demoPanelOpen) return
  const id = await shownConversation()
  if (id) await guestConversations()
}
function startWatching() {
  stopWatching()
  void checkLanded()
  poller = setInterval(checkLanded, 3000)
}
function stopWatching() {
  clearInterval(poller)
}

function load() {
  if (src.value) return
  frameReady.value = false
  src.value = embedUrl()
}
function syncDisplay() {
  if (!frameReady.value) return
  frame.value?.contentWindow?.postMessage({ type: 'set-theme' }, window.location.origin)
}

let idle: number | undefined
watch(() => state.value.demoWarm, (warm) => {
  if (!warm || src.value || idle !== undefined) return
  if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return
  idle = typeof requestIdleCallback === 'function'
    ? requestIdleCallback(load, { timeout: 3000 })
    : window.setTimeout(load, 2500)
}, { immediate: true })

watch(() => state.value.demoOpen, (open) => {
  if (open) {
    load()
    syncDisplay()
    startWatching()
  }
  else {
    stopWatching()
  }
}, { immediate: true })

function expand() {
  state.value.demoPanelOpen = true
  void checkLanded()
}
</script>

<template>
  <div v-if="state.demoOpen">
    <iframe ref="frame" :src="src" />
    <button @click="expand">open</button>
    <button @click="exitDemo">exit</button>
  </div>
</template>
`;

const consumers = {
  // app/layouts/dashboard.vue:85-86
  "app/layouts/dashboard.vue": `<script setup lang="ts">
const onboarding = useOnboarding()
const onboardingStatus = useState<{ autoOpen: boolean } | null>('onboarding-status')
onMounted(() => onboarding.load(onboardingStatus.value?.autoOpen === true))
</script>
<template><div><slot /><OnboardingDemoWidget /></div></template>
`,
  // app/components/onboarding/OnboardingInstallCard.vue:4-17
  "app/components/onboarding/OnboardingInstallCard.vue": `<script setup lang="ts">
const { state, tryDemo, warmDemo } = useOnboarding()
onMounted(() => { if (!state.value.demoOpen) warmDemo() })
</script>
<template><button type="button" @click="tryDemo()">Try</button></template>
`,
  // app/components/onboarding/OnboardingGuide.vue:6,210
  "app/components/onboarding/OnboardingGuide.vue": `<script setup lang="ts">
const { tryDemo } = useOnboarding()
</script>
<template><button type="button" @click="tryDemo()">Try</button></template>
`,
};

const feedlog = (composable = onboarding(), extra: Record<string, string> = {}) => ({
  "app/composables/useOnboarding.ts": composable,
  "app/components/onboarding/OnboardingDemoWidget.vue": demoWidget,
  ...consumers,
  ...extra,
});

test.each([
  ["false", "", false],
  ["true", "", true],
  ["false", "  tryDemo()\n", true],
] as const)(
  "VUE0004 respects the immediate watcher gate (initial: %s, setup: %s)",
  async (initial, setup, leaks) => {
    const widget = "app/components/onboarding/OnboardingDemoWidget.vue";
    const source = demoWidget.replace("</script>", "onBeforeUnmount(stopWatching)\n</script>");
    const line = source.slice(0, source.indexOf("poller = setInterval")).split("\n").length;
    const lines = await reported(
      requireLifecycleCleanup,
      feedlog(onboarding(initial, setup), { [widget]: source }),
    );
    expect(lines.includes(`${widget}:${line}`)).toBe(leaks);
  },
);

test.each([
  ["", false],
  ["onMounted(() => { enabled.value = true })", false],
  ["enabled.value = true", true],
  ["const alias = enabled; onMounted(() => { alias.value = true })", false],
  ["const alias = enabled; alias.value = true", true],
  ["const alias = enabled; configure(alias)", true],
  ["configure(enabled)", true],
  ["function enable() { enabled.value = true }; configure(enable)", true],
] as const)(
  "VUE0004 traces writable computed assignments before an immediate watcher (%s)",
  async (setup, leaks) => {
    const file = "app/components/Poller.vue";
    const lines = await reported(requireLifecycleCleanup, {
      [file]: `<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from "vue"
const ready = useState('polling-ready', () => false)
const enabled = computed({ get: () => ready.value, set: value => { ready.value = value } })
let timer: ReturnType<typeof setInterval> | undefined
${setup}
watch(() => ready.value, (value) => {
  if (!value) return
  clearInterval(timer)
  timer = setInterval(() => {}, 1000)
}, { immediate: true })
onBeforeUnmount(() => clearInterval(timer))
</script>`,
    });
    expect(lines).toEqual(leaks ? [`${file}:10`] : []);
  },
);

test("immediate watchers behind a useState flag only client actions set do not run browser code on the server (linkcraftstudio/feedlog app/components/onboarding/OnboardingDemoWidget.vue:32)", async () => {
  expect(await reported(noBrowserGlobalInUniversalCode, feedlog())).toEqual([]);
  expect(await reported(preferUseCookieForInitialClientState, feedlog())).toEqual([]);
});

test("the flag still gates nothing when its initial value is true", async () => {
  const lines = await reported(noBrowserGlobalInUniversalCode, feedlog(onboarding("true")));
  expect(lines).toContain("app/components/onboarding/OnboardingDemoWidget.vue:62");
  expect(lines).toContain("app/components/onboarding/OnboardingDemoWidget.vue:36");
});

test("a component that opens the demo during setup makes the flag true on the server", async () => {
  const lines = await reported(
    noBrowserGlobalInUniversalCode,
    feedlog(undefined, {
      "app/pages/demo.vue": `<script setup lang="ts">
const { tryDemo } = useOnboarding()
tryDemo()
</script>
<template><OnboardingDemoWidget /></template>
`,
    }),
  );
  expect(lines).toContain("app/components/onboarding/OnboardingDemoWidget.vue:62");
  expect(lines).toContain("app/components/onboarding/OnboardingDemoWidget.vue:36");
});

test("a composable that opens the demo from its own body makes the flag true on the server", async () => {
  const lines = await reported(
    noBrowserGlobalInUniversalCode,
    feedlog(onboarding("false", "  if (useRoute().query.demo) tryDemo()\n")),
  );
  expect(lines).toContain("app/components/onboarding/OnboardingDemoWidget.vue:62");
});

test("a consumer that writes the flag during setup makes it true on the server", async () => {
  const lines = await reported(
    noBrowserGlobalInUniversalCode,
    feedlog(undefined, {
      "app/pages/demo.vue": `<script setup lang="ts">
const { state } = useOnboarding()
state.value.demoWarm = true
</script>
<template><OnboardingDemoWidget /></template>
`,
    }),
  );
  expect(lines).toContain("app/components/onboarding/OnboardingDemoWidget.vue:62");
  expect(lines).not.toContain("app/components/onboarding/OnboardingDemoWidget.vue:36");
});

test("another useState with the same key can set the flag", async () => {
  const lines = await reported(
    noBrowserGlobalInUniversalCode,
    feedlog(undefined, {
      "app/plugins/demo.ts": `export default defineNuxtPlugin(() => {
  useState('onboarding', () => ({ demoWarm: true, demoOpen: true }))
})
`,
    }),
  );
  expect(lines).toContain("app/components/onboarding/OnboardingDemoWidget.vue:62");
});

test.each([
  "useState(`gate`, () => true)",
  "import { useState as state } from '#app'; state('gate', () => true)",
  "import * as app from '#app'; app.useState('gate', () => true)",
  "const key = 'gate'; useState(key, () => true)",
  "useState(getKey(), () => true)",
])("another potentially shared Nuxt state call keeps the watcher diagnostic: %s", async (other) => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      "app/pages/index.vue": gatePage("const flag = useState('gate', () => false)"),
      "app/plugins/gate.ts": other,
    }),
  ).toContain("app/pages/index.vue:3");
});

const gatePage = (setup: string) => `<script setup>
${setup}
watch(() => flag.value, () => { if (!flag.value) return; document.title = 'open' }, { immediate: true })
</script>
<template><article /></template>`;

test("an immediate watcher behind an unshared false state stays quiet", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      "app/pages/index.vue": gatePage("const flag = useState('gate', () => false)"),
    }),
  ).toEqual([]);
});

test.each([
  "[flag.value] = [true]",
  "({ open: flag.value } = { open: true })",
  "for (flag.value of [true]) {}",
])("a nested or loop assignment keeps the watcher diagnostic: %s", async (write) => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      "app/pages/index.vue": gatePage(`const flag = useState('gate', () => false); ${write}`),
    }),
  ).toContain("app/pages/index.vue:3");
});

test.each([
  ["if (import.meta.server) return { flag: ref(true) }; return { flag }", "", ""],
  ["return { flag, open, activate: open }", ", open", "; open()"],
  ["return { flag }", "", ""],
])(
  "an alternate return or another SSR consumer keeps the watcher diagnostic: %s",
  async (body, alias, call) => {
    expect(
      await reported(noBrowserGlobalInUniversalCode, {
        "app/pages/index.vue": gatePage(`const { flag${alias} } = useGate()${call}`),
        "app/composables/useGate.ts": `export function useGate() {
      const flag = useState('gate', () => false)
      function open() { flag.value = true }
      ${body}
    }`,
        ...(body === "return { flag }" && {
          "app/plugins/gate.ts": `import * as gates from '../composables/useGate'
        export default defineNuxtPlugin(() => { const { flag } = gates.useGate(); flag.value = true })`,
        }),
      }),
    ).toContain("app/pages/index.vue:3");
  },
);

test("an immediate watcher that reaches window without a server-false gate still reports", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      "app/components/Article.vue": `<script setup lang="ts">
const props = defineProps<{ slug: string }>()
const open = ref(true)
watch(() => props.slug, async () => {
  if (open.value) await document.fonts.ready
}, { immediate: true })
</script>
<template><article /></template>
`,
    }),
  ).toEqual(["app/components/Article.vue:5"]);
});

// linkcraftstudio/feedlog app/components/WidgetEmbed/WidgetEmbedArticle.vue:43, rendered by
// WidgetEmbedChat.vue inside pages/widget/embed.vue, which routeRules mark `ssr: false`.
test("components that only ssr: false pages render do not run browser code on the server", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-client-only-page-"));
  const cwd = process.cwd();
  const article = `<script setup lang="ts">
const props = defineProps<{ slug: string }>()
watch(() => props.slug, async () => {
  await document.fonts.ready
}, { immediate: true })
</script>
<template><article /></template>
`;
  const files = {
    "nuxt.config.ts": "export default { routeRules: { '/widget/embed': { ssr: false } } }",
    "app/pages/widget/embed.vue": `<script setup>
import MetaWidget from '../../components/MetaWidget.vue'
definePageMeta({ embedWidget: MetaWidget })
</script>
<template><WidgetEmbedChat /><SharedArticle slug="a" /><BarrelArticle slug="a" /></template>`,
    "app/pages/index.vue": `<script setup>
import { Article } from '../ui'
</script>
<template><SharedArticle slug="a" /><Article slug="a" /></template>`,
    "app/ui.ts": "export { default as Article } from './components/BarrelArticle.vue'",
    "app/components/BarrelArticle.vue": article,
    "app/components/MetaWidget.vue": `<script>document.title = 'embed'</script>
<template><article /></template>`,
    "app/components/WidgetEmbed/WidgetEmbedChat.vue":
      '<template><WidgetEmbedArticle slug="a" /></template>',
    "app/components/WidgetEmbed/WidgetEmbedArticle.vue":
      article + `<script lang="ts">document.title = 'module'</script>`,
    "app/components/SharedArticle.vue": article,
  };
  let nuxt: Awaited<ReturnType<typeof loadNuxt>> | undefined;
  try {
    symlinkSync(
      fileURLToPath(new URL("../../../node_modules", import.meta.url)),
      join(root, "node_modules"),
      "junction",
    );
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ type: "module", dependencies: { nuxt: "^4.0.0" } }),
    );
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    process.chdir(root);
    nuxt = await loadNuxt({
      cwd: root,
      overrides: { _prepare: true, modules: [nuxtDoctorModule], telemetry: false },
    });
    await buildNuxt(nuxt);
    await nuxt.close();
    nuxt = undefined;
    const result = await runDoctor({
      root,
      framework: "nuxt",
      cache: false,
      extensions: [
        defineDoctorExtension({
          name: "fixture",
          rulePacks: [
            defineRulePack({
              name: "fixture",
              version: "0.0.0",
              rules: [noBrowserGlobalInUniversalCode],
              presets: { recommended: [noBrowserGlobalInUniversalCode.meta.id] },
            }),
          ],
        }),
      ],
    });
    expect(
      result.diagnostics
        .filter(({ code }) => code === "NUXT0029")
        .map(({ file, range }) => `${file?.split("/").pop()}:${range?.line}`)
        .sort(),
    ).toEqual([
      "BarrelArticle.vue:4",
      "MetaWidget.vue:1",
      "SharedArticle.vue:4",
      "WidgetEmbedArticle.vue:8",
    ]);
  } finally {
    await nuxt?.close();
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
});
