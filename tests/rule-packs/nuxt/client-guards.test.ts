import { expect, test } from "vite-plus/test";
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

const guardImports = {
  ".nuxt/doctor.manifest.json": JSON.stringify({
    generatedAt: "2099-01-01T00:00:00.000Z",
    autoImportEnabled: true,
    autoImports: [
      { name: "useMounted", from: "@vueuse/core" },
      { name: "whenever", from: "@vueuse/shared" },
      { name: "ref", from: "vue" },
      { name: "onMounted", from: "vue" },
    ],
  }),
};

const notifications = (guard: string) => `const KEY = 'mr.notify'

export function useNotifications() {
  const supported = ${guard}
  const enabled = useState<boolean>('notify.enabled', () => {
    try { return supported && localStorage.getItem(KEY) === '1' && Notification.permission === 'granted' } catch { return false }
  })
  return { supported, enabled }
}
`;

test("a const holding a typeof window check guards browser storage (taovc/pr-cockpit app/composables/useNotifications.ts:8)", async () => {
  expect(
    await reported(preferUseCookieForInitialClientState, {
      "app/composables/useNotifications.ts": notifications(
        "typeof window !== 'undefined' && 'Notification' in window",
      ),
    }),
  ).toEqual([]);
  expect(
    await reported(preferUseCookieForInitialClientState, {
      "app/composables/useNotifications.ts": notifications(
        "'undefined' != typeof window && 'Notification' in window",
      ),
    }),
  ).toEqual([]);
});

test("a const that is true on the server still reports", async () => {
  expect(
    await reported(preferUseCookieForInitialClientState, {
      "app/composables/useNotifications.ts": notifications("typeof window === 'undefined'"),
    }),
  ).toEqual(["app/composables/useNotifications.ts:6"]);
  expect(
    await reported(preferUseCookieForInitialClientState, {
      "app/composables/useNotifications.ts": notifications("typeof process !== 'undefined'"),
    }),
  ).toEqual(["app/composables/useNotifications.ts:6"]);
});

test.each([
  ["undefined", ["app/pages/index.vue:2"]],
  ["false", []],
])("useState hydration with a %s server fallback", async (fallback, expected) => {
  const files = {
    "app/pages/index.vue": page(
      `const theme = useState('theme', () => typeof window !== 'undefined' ? localStorage.getItem('theme') : ${fallback})`,
      "{{ theme ?? 'light' }}",
    ),
  };
  expect(await reported(noBrowserGlobalInUniversalCode, files)).toEqual([]);
  expect(await reported(preferUseCookieForInitialClientState, files)).toEqual(expected);
});

test("cross-file callers use their own Nuxt auto-import evidence", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      ...guardImports,
      "app/utils/read-title.ts": "export const readTitle = () => document.title",
      "app/pages/a.vue": page(
        "import { readTitle } from '../utils/read-title'\nconst mounted = useMounted()\nconst title = mounted.value && readTitle()",
      ),
      "app/pages/b.vue": page(
        "import { readTitle } from '../utils/read-title'\nwhenever(trigger, readTitle)",
      ),
      "app/pages/c.vue": page(
        "import { readTitle } from '../utils/read-title'\nwhenever(trigger, () => readTitle())",
      ),
    }),
  ).toEqual([]);
});

test.each(["", "import { readTitle } from '#imports'\n"])(
  "traces the host app's auto-imports from a registered layer (%j)",
  async (imports) => {
    expect(
      await reported(noBrowserGlobalInUniversalCode, {
        ".nuxt/doctor.manifest.json": JSON.stringify({
          generatedAt: "2099-01-01T00:00:00.000Z",
          autoImportEnabled: true,
          autoImports: [{ name: "readTitle", from: "app/utils/read-title.ts" }],
          layers: [
            { root: ".", priority: 0 },
            { root: "layers/base", priority: 1 },
          ],
        }),
        "app/utils/read-title.ts": "export const readTitle = () => document.title",
        "app/pages/index.vue": page("", "<LayerTitle />"),
        "layers/base/nuxt.config.ts": "export default defineNuxtConfig({})",
        "layers/base/app/components/LayerTitle.vue": page(
          `${imports}const title = readTitle()`,
          "{{ title }}",
        ),
      }),
    ).toEqual(["app/utils/read-title.ts:1"]);
  },
);

test.each(["~/utils", "@/utils", "~~/app/utils", "@@/app/utils"])(
  "resolves %s from the importer rather than matching another layer's suffix",
  async (alias) => {
    const files = {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2099-01-01T00:00:00.000Z",
        layers: [
          { root: ".", srcDir: "app", priority: 0 },
          { root: "layers/base", srcDir: "app", priority: 1 },
        ],
      }),
      "app/utils/read-title.ts": "export const readTitle = () => 'host'",
      "app/pages/index.vue": page(
        `import { readTitle } from '${alias}/read-title'\nconst title = readTitle()`,
        "{{ title }}<LayerTitle />",
      ),
      "layers/base/nuxt.config.ts": "export default defineNuxtConfig({})",
      "layers/base/app/utils/read-title.ts": "export const readTitle = () => document.title",
    };
    expect(await reported(noBrowserGlobalInUniversalCode, files)).toEqual([]);
    expect(
      await reported(noBrowserGlobalInUniversalCode, {
        ...files,
        "layers/base/app/components/LayerTitle.vue": page(
          `import { readTitle } from '${alias}/read-title'\nconst title = readTitle()`,
          "{{ title }}",
        ),
      }),
    ).toEqual(["app/utils/read-title.ts:1"]);
  },
);

test.each(["~/utils", "@/utils"])(
  "resolves %s JavaScript specifiers to TypeScript only without an exact file",
  async (alias) => {
    const files = {
      "app/utils/direct.ts": "export const direct = () => document.title",
      "app/utils/read-title.ts": "export const readTitle = () => document.title",
      "app/utils/barrel.ts": `export { readTitle } from '${alias}/read-title.js'`,
      "app/pages/index.vue": page(
        `import { direct } from '${alias}/direct.js'
         import { readTitle } from '${alias}/barrel'
         const title = direct() + readTitle()`,
        "{{ title }}",
      ),
    };
    expect(await reported(noBrowserGlobalInUniversalCode, files)).toEqual([
      "app/utils/direct.ts:1",
      "app/utils/read-title.ts:1",
    ]);
    expect(
      await reported(noBrowserGlobalInUniversalCode, {
        ...files,
        "app/utils/direct.js": "export const direct = () => 'safe'",
        "app/utils/read-title.js": "export const readTitle = () => 'safe'",
      }),
    ).toEqual([]);
  },
);

test("resolves aliases in an auto-registered local layer without a manifest", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      "app/utils/read-title.ts": "export const readTitle = () => 'host'",
      "layers/base/nuxt.config.ts": "export default defineNuxtConfig({})",
      "layers/base/app/utils/read-title.ts": "export const readTitle = () => document.title",
      "layers/base/app/pages/index.vue": page(
        "import { readTitle } from '~/utils/read-title'\nconst title = readTitle()",
        "{{ title }}",
      ),
    }),
  ).toEqual(["app/utils/read-title.ts:1"]);
});

test("resolves aliases from current configuration instead of a stale manifest", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      "nuxt.config.ts": "export default defineNuxtConfig({ srcDir: 'app' })",
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2000-01-01T00:00:00.000Z",
        appDir: "old",
        aliases: { "~": "/old" },
        layers: [{ root: ".", srcDir: "old", priority: 0 }],
      }),
      "app/utils/read-title.ts": "export const readTitle = () => document.title",
      "app/pages/index.vue": page(
        "import { readTitle } from '~/utils/read-title'\nconst title = readTitle()",
        "{{ title }}",
      ),
    }),
  ).toEqual(["app/utils/read-title.ts:1"]);
});

test("an unknown Nuxt srcDir is not evidence for a suffix match", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      "nuxt.config.ts": "export default defineNuxtConfig({ srcDir: process.env.APP_DIR })",
      "app/utils/read-title.ts": "export const readTitle = () => document.title",
      "app/pages/index.vue": page(
        "import { readTitle } from '~/utils/read-title'\nconst title = readTitle()",
        "{{ title }}",
      ),
    }),
  ).toEqual([]);
});

test("scans sibling layers without treating independent workspace apps as layers", async () => {
  const appPackage = JSON.stringify({ dependencies: { nuxt: "^4.0.0" } });
  const layer = "layers/base";
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
      "apps/admin/package.json": appPackage,
      "apps/shop/package.json": appPackage,
      "apps/admin/.nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2099-01-01T00:00:00.000Z",
        autoImportEnabled: true,
        autoImports: [
          { name: "readTitle", from: "apps/admin/app/utils/read-title.ts" },
          { name: "readHeading", from: "apps/admin/app/utils/read-heading.ts" },
        ],
        layers: [
          { root: "apps/admin", priority: 0 },
          { root: layer, priority: 1 },
        ],
      }),
      "apps/admin/app/utils/read-title.ts": "export const readTitle = () => document.title",
      "apps/admin/app/utils/read-heading.ts": "export const readHeading = () => document.title",
      "apps/admin/app/pages/index.vue": page("", "<LayerTitle />"),
      "apps/shop/app/pages/index.vue": page("const heading = readHeading()", "{{ heading }}"),
      [`${layer}/nuxt.config.ts`]: "export default defineNuxtConfig({})",
      [`${layer}/app/components/LayerTitle.vue`]: page("const title = readTitle()", "{{ title }}"),
    }),
  ).toEqual(["app/utils/read-title.ts:1"]);
});

test.each([
  ["", []],
  ["{{ readTitle() }}", ["app/pages/index.vue:4"]],
])("traces template calls separately from lazy watchers (%j)", async (template, expected) => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      "app/pages/index.vue": page(
        "import { whenever } from '@vueuse/core'\nconst trigger = ref(false)\nconst readTitle = () => document.title\nwhenever(trigger, readTitle)",
        template,
      ),
    }),
  ).toEqual(expected);
});

test("an availability check guards only the global it checks", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      "app/pages/a.vue": page(
        "const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent",
      ),
      "app/pages/b.vue": page(
        "const ua = computed(() => { if ('undefined' === typeof navigator) return ''; return navigator.userAgent })",
      ),
      "app/pages/c.vue": page(
        "const hasNavigator = typeof navigator !== 'undefined'; const ua = hasNavigator && navigator.userAgent",
      ),
      "app/pages/d.vue": page("const ua = typeof navigator === 'undefined' ? '' : document.title"),
    }),
  ).toEqual(["app/pages/d.vue:2"]);
});

const key = (mounted: string) => `<script setup lang="ts">
const props = defineProps<{ platform?: 'mac' | 'windows' }>()

const mounted = ${mounted}
const isMac = computed(() => props.platform
  ? props.platform === 'mac'
  : mounted.value && /mac ?os/i.test(navigator?.userAgent))
</script>

<template>
  <kbd>{{ isMac ? '⌘' : 'Ctrl' }}</kbd>
</template>
`;

test("a read behind VueUse's useMounted() is client-only (L33Z22L11/blog-v3 app/components/content/Key.vue:32)", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      ...guardImports,
      "app/components/Key.vue": key("useMounted()"),
    }),
  ).toEqual([]);
});

test("a read behind a ref only onMounted() sets is client-only", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      ...guardImports,
      "app/components/Key.vue": key("ref(false)\nonMounted(() => { mounted.value = true })"),
    }),
  ).toEqual([]);
});

test("a read behind a ref setup sets, or that starts true, still reports", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      ...guardImports,
      "app/components/Key.vue": key("ref(false)\nmounted.value = true"),
    }),
  ).toEqual(["app/components/Key.vue:8"]);
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      ...guardImports,
      "app/components/Key.vue": key("ref(true)"),
    }),
  ).toEqual(["app/components/Key.vue:7"]);
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      ...guardImports,
      "app/components/Key.vue": key("ref(false)\nprovide('mounted', mounted)"),
    }),
  ).toEqual(["app/components/Key.vue:8"]);
});

const mermaid = (trigger: string) => `<script setup lang="ts">
const props = defineProps<{ code: string }>()

const container = useTemplateRef('mermaid')
const isVisible = useElementVisibility(container, { rootMargin: '50%' })
const shouldRender = ref(false)
${trigger}

const diagram = computedAsync(async () => {
  const { code } = props
  if (!shouldRender.value)
    return {}

  try {
    const { default: mermaid } = await import('mermaid')
    await Promise.all([nextTick(), document.fonts.ready])
    const style = getComputedStyle(document.documentElement)
    return { svg: code, color: style.getPropertyValue('--c-bg') }
  }
  catch (error) {
    return { error: String(error) }
  }
})
</script>

<template>
  <div ref="mermaid" v-html="diagram.svg" />
</template>
`;

test("a read after a ref only a whenever() callback sets is client-only (L33Z22L11/blog-v3 app/components/content/Mermaid.vue:32)", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      ...guardImports,
      "app/components/Mermaid.vue": mermaid(
        "whenever(isVisible, () => shouldRender.value = true, { once: true })",
      ),
    }),
  ).toEqual([]);
});

test("a read after a ref an immediate watcher sets still reports", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      ...guardImports,
      "app/components/Mermaid.vue": mermaid(
        "whenever(isVisible, () => shouldRender.value = true, { immediate: true })",
      ),
    }),
  ).toEqual(["app/components/Mermaid.vue:16", "app/components/Mermaid.vue:17"]);
});

const page = (script: string, template = "") =>
  `<script setup lang="ts">\n${script}\n</script>\n<template>${template}</template>`;

test.each(["navigator", "localStorage", "sessionStorage"])(
  "typeof %s is not a client discriminator",
  async (name) => {
    expect(
      await reported(noBrowserGlobalInUniversalCode, {
        "app/pages/a.vue": page(
          `const supported = typeof ${name} !== 'undefined'\nconst title = supported && document.title`,
        ),
        "app/pages/b.vue": page(
          `const title = computed(() => {\n  if ('undefined' === typeof ${name}) return ''\n  return document.title\n})`,
        ),
      }),
    ).toEqual(["app/pages/a.vue:3", "app/pages/b.vue:4"]);
  },
);

test("an SSR-only guard does not prevent an initial render mismatch", async () => {
  const files = {
    "app/pages/index.vue": page(
      "const supported = typeof window !== 'undefined'\nconst theme = supported ? localStorage.getItem('theme') : 'light'",
      "{{ theme }}",
    ),
  };
  expect(await reported(noBrowserGlobalInUniversalCode, files)).toEqual([]);
  expect(await reported(preferUseCookieForInitialClientState, files)).toEqual([
    "app/pages/index.vue:3",
  ]);
});

test("a lazy watcher in a universal plugin can run during SSR", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      ...guardImports,
      "app/plugins/universal.ts": `import { whenever } from '@vueuse/core'
export default defineNuxtPlugin(async () => {
  const trigger = ref(false)
  const mounted = ref(false)
  whenever(trigger, () => { mounted.value = true; return document.title })
  trigger.value = true
  await nextTick()
  return mounted.value && document.title
})`,
    }),
  ).toEqual(["app/plugins/universal.ts:5", "app/plugins/universal.ts:8"]);
});

test("unverified VueUse names do not prove a guard", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2099-01-01T00:00:00.000Z",
        autoImportEnabled: true,
        autoImports: [{ name: "useMounted", from: "app/composables/useMounted.ts" }],
      }),
      "app/composables/useMounted.ts": "export const useMounted = () => ref(true)",
      "app/pages/a.vue": page(
        "const mounted = useMounted()\nconst title = mounted.value && document.title",
      ),
      "app/pages/b.vue": page(
        "function whenever(source, callback) { if (source) callback() }\nwhenever(true, () => document.title)",
      ),
    }),
  ).toEqual(["app/pages/a.vue:3", "app/pages/b.vue:3"]);
});

test.each([
  "[mounted.value] = [true]",
  "for (mounted.value of [true]) {}",
  "onMounted((mounted.value = true, () => {}))",
  "const writable = computed({ get: () => false, set: value => { mounted.value = value } }); writable.value = true",
])("a potential SSR ref write still reports: %s", async (mutation) => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      ...guardImports,
      "app/pages/index.vue": page(
        `const mounted = ref(false)\nonMounted(() => { mounted.value = true });\n${mutation}\nconst title = mounted.value && document.title`,
      ),
    }),
  ).toEqual(["app/pages/index.vue:5"]);
});

test("inline and early-exit typeof guards use the same evidence as aliased guards", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      "app/pages/a.vue": page("const title = typeof navigator !== 'undefined' && document.title"),
      "app/pages/b.vue": page(
        "const title = computed(() => {\n  if (typeof navigator === 'undefined') return ''\n  return document.title\n})",
      ),
      "app/pages/c.vue": page("const title = 'undefined' != typeof document && document.title"),
      "app/pages/d.vue": page(
        "const title = computed(() => {\n  if ('undefined' === typeof document) return ''\n  return document.title\n})",
      ),
    }),
  ).toEqual(["app/pages/a.vue:2", "app/pages/b.vue:4"]);
});

test("explicitly imported VueUse aliases work without a Nuxt import manifest", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      "app/pages/a.vue": page(
        "import { useMounted as mountedRef } from '@vueuse/core'\nconst mounted = mountedRef()\nconst title = mounted.value && document.title",
      ),
      "app/pages/b.vue": page(
        "import { whenever as onTruthy } from '@vueuse/core'\nonTruthy(trigger, () => document.title)",
      ),
      "app/pages/c.vue": page(
        "const mounted = useMounted()\nconst title = mounted.value && document.title",
      ),
    }),
  ).toEqual(["app/pages/c.vue:3"]);
});

test("writable mounted refs and bindings exposed to other code still report", async () => {
  expect(
    await reported(noBrowserGlobalInUniversalCode, {
      ...guardImports,
      "app/pages/a.vue": page(
        "import { useMounted } from '@vueuse/core'\nconst mounted = useMounted()\nmounted.value = true\nconst title = mounted.value && document.title",
      ),
      "app/pages/b.vue": page(
        "const mounted = ref(false)\nonMounted(() => { mounted.value = true })\nconst title = computed(() => mounted.value && document.title)",
        "{{ mounted = true }} {{ title }}",
      ),
      "app/plugins/c.ts":
        "export const mounted = ref(false)\nonMounted(() => { mounted.value = true })\nexport { mounted as shared }\nexport default defineNuxtPlugin(() => mounted.value && document.title)",
      "app/plugins/d.ts":
        "export const mounted = ref(false)\nonMounted(() => { mounted.value = true })\nexport default defineNuxtPlugin(() => mounted.value && document.title)",
    }),
  ).toEqual(["app/pages/a.vue:5", "app/pages/b.vue:4", "app/plugins/c.ts:4", "app/plugins/d.ts:3"]);
});
