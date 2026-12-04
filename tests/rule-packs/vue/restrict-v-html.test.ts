import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { restrictVHtml } from "../../../src/rule-packs/vue/rules/vue/restrict-v-html.ts";

async function vHtml(
  files: Record<string, string>,
  framework: "vue" | "nuxt" = "vue",
  dependencies?: Record<string, string>,
) {
  const result = await runRuleFixture({ rule: restrictVHtml, framework, files, dependencies });
  return result.diagnostics.map((diagnostic) => ({
    line: diagnostic.range?.line,
    severity: diagnostic.severity,
    confidence: diagnostic.confidence,
    why: diagnostic.why,
  }));
}

test("reports route, storage, fetch and form input as errors", async () => {
  const diagnostics = await vHtml({
    "src/Profile.vue": `<script setup lang="ts">
import { computed, onMounted, ref } from "vue"
import { useRoute } from "vue-router"
const route = useRoute()
const bio = computed(() => String(route.query.bio ?? ""))
const saved = ref("")
onMounted(() => {
  saved.value = localStorage.getItem("note") ?? ""
})
const remote = ref("")
async function load() {
  remote.value = await $fetch<string>("/api/note/" + route.query.id)
}
const draft = ref("")
const comments = ref<Array<{ body: string }>>([])
fetch("/api/comments").then((response) => response.json()).then((list) => { comments.value = list })
</script>
<template>
  <div v-html="bio" />
  <div v-html="saved" />
  <div v-html="remote" @click="load" />
  <textarea v-model="draft" />
  <div v-html="draft" />
  <div v-for="comment in comments" :key="comment.body" v-html="comment.body" />
  <div v-html="$route.params.slug" />
</template>`,
  });

  expect(diagnostics.map(({ line, severity, confidence }) => [line, severity, confidence])).toEqual(
    [
      [19, "error", "heuristic-high"],
      [20, "error", "heuristic-high"],
      [21, "error", "heuristic-high"],
      [23, "error", "heuristic-high"],
      [24, "error", "heuristic-high"],
      [25, "error", "heuristic-high"],
    ],
  );
  expect(diagnostics[0]!.why).toContain("`useRoute()`");
  expect(diagnostics[1]!.why).toContain("`localStorage`");
  expect(diagnostics[2]!.why).toContain("`$fetch()`");
  expect(diagnostics[3]!.why).toContain("v-model");
  expect(diagnostics[4]!.why).toContain("`fetch()`");
  expect(diagnostics[5]!.why).toContain("`$route`");
}, 30_000);

test("reports a prop it cannot trace as a low-confidence warning that says so", async () => {
  const diagnostics = await vHtml({
    "src/Rendered.vue": `<script setup lang="ts">
const props = defineProps<{ html: string; body: string }>()
</script>
<template>
  <div v-html="html" />
  <div v-html="props.body" />
</template>`,
  });

  expect(diagnostics).toEqual([
    expect.objectContaining({ line: 5, severity: "warn", confidence: "heuristic-low" }),
    expect.objectContaining({ line: 6, severity: "warn", confidence: "heuristic-low" }),
  ]);
  expect(diagnostics[0]!.why).toContain("the prop `html`");
  expect(diagnostics[0]!.why).toContain("could not trace");
  expect(diagnostics[1]!.why).toContain("the prop `body`");
}, 30_000);

test("warns instead of erroring for a fetch of a fixed app endpoint", async () => {
  const diagnostics = await vHtml(
    {
      "app/components/DocsBanner.vue": `<script setup lang="ts">
const { data: banner } = useFetch('/api/banner')
const { data: note } = useFetch('/api/note', { query: { lang: 'en' } })
const route = useRoute()
const { data: page } = useFetch('/api/page', { query: { slug: route.params.slug } })
const { data: dynamic } = useFetch('/api/page/' + route.params.slug)
const { data: remote } = useFetch('https://example.com/banner')
</script>
<template>
  <span v-html="banner.content" />
  <span v-html="note.content" />
  <span v-html="page.content" />
  <span v-html="dynamic.content" />
  <span v-html="remote.content" />
</template>`,
    },
    "nuxt",
  );

  expect(diagnostics.map(({ line, severity, confidence }) => [line, severity, confidence])).toEqual(
    [
      [10, "warn", "heuristic-low"],
      [11, "warn", "heuristic-low"],
      [12, "error", "heuristic-high"],
      [13, "error", "heuristic-high"],
      [14, "error", "heuristic-high"],
    ],
  );
  expect(diagnostics[0]!.why).toContain("could not trace");
  expect(diagnostics[0]!.why).toContain('useFetch("/api/banner")');
}, 30_000);

test("requires a fixed destination, request inputs, and response source", async () => {
  const cases = [
    ["useFetch('/api/banner', { baseURL: '/internal', headers: { accept: 'text/html' } })", "warn"],
    ["$fetch(`/api/banner`, { method: 'POST', body: { tags: ['news', 'docs'] } })", "warn"],
    ["useLazyFetch('/api/banner', { baseURL: 'https://example.com' })", "error"],
    ["useFetch('/api/banner', { baseURL: '//example.com' })", "error"],
    ["useFetch('/api/banner', { transform: () => route.query.html })", "error"],
    ["useFetch('/api/banner', { getCachedData: () => route.query.html })", "error"],
    ["$fetch('/api/banner', { onResponse: () => {} })", "error"],
    ["useFetch('/api/banner', { $fetch: customFetch })", "error"],
    [
      "useFetch('/api/banner', { query: { lang: route.query.lang === 'en' ? 'en' : 'fr' } })",
      "error",
    ],
    ["useFetch('/api/banner', { method: route.query.method ? 'GET' : 'POST' })", "error"],
    ["useFetch('/api/banner', { ...options })", "error"],
    ["fetch('/api/banner')", "error"],
  ];
  const diagnostics = await vHtml(
    {
      "app/components/BannerOptions.vue": `<script setup lang="ts">
const route = useRoute()
${cases.map(([call], index) => `const result${index} = ${call}`).join("\n")}
</script>
<template>
${cases.map((_, index) => `<span v-html="result${index}" />`).join("\n")}
</template>`,
    },
    "nuxt",
  );

  expect(diagnostics.map(({ line, severity }) => [line, severity])).toEqual(
    cases.map(([, severity], index) => [cases.length + 5 + index, severity]),
  );
}, 30_000);

test("skips Shiki, uqr, sanitizer output and literals", async () => {
  const diagnostics = await vHtml({
    "src/Code.vue": `<script setup lang="ts">
import { createHighlighter } from "shiki"
import { ref, watch } from "vue"
import DOMPurify from "dompurify"
import sanitizeHtml from "sanitize-html"
import { useRoute } from "vue-router"
import { qrCode } from "./qr"
const highlighter = createHighlighter({ themes: [], langs: [] })
const props = defineProps<{ content: string; url: string }>()
const route = useRoute()
const html = ref("")
watch(() => props.content, async (content) => {
  html.value = ""
  const instance = await highlighter!
  const rendered = instance.codeToHtml(content, { lang: "ts", theme: "github-dark" })
  html.value = rendered
}, { immediate: true })
const clean = DOMPurify.sanitize(String(route.query.bio))
const icon = "<svg><path d='M0 0' /></svg>"
</script>
<template>
  <div v-html="html" />
  <div v-html="qrCode(url)" />
  <div v-html="clean" />
  <div v-html="sanitizeHtml(props.content)" />
  <div v-html="icon" />
  <div v-html="\`<b>\${'static'}</b>\`" />
</template>`,
    "src/qr.ts": `import { renderSVG } from "uqr"
export function qrCode(url: string): string {
  return renderSVG(url, { border: 1 })
}`,
  });

  expect(diagnostics).toEqual([]);
}, 30_000);

test("treats a Markdown renderer as its input", async () => {
  const diagnostics = await vHtml({
    "src/Markdown.vue": `<script setup lang="ts">
import { computed } from "vue"
import MarkdownIt from "markdown-it"
import { marked } from "marked"
import { useRoute } from "vue-router"
const props = defineProps<{ source: string }>()
const md = new MarkdownIt({ html: true })
const route = useRoute()
const fromProp = computed(() => md.render(props.source))
const fromRoute = computed(() => marked.parse(String(route.query.text)))
const fixed = md.render("# Title")
</script>
<template>
  <div v-html="fromProp" />
  <div v-html="fromRoute" />
  <div v-html="fixed" />
</template>`,
  });

  expect(diagnostics.map(({ line, severity }) => [line, severity])).toEqual([
    [14, "warn"],
    [15, "error"],
  ]);
  expect(diagnostics[0]!.why).toContain("markdown-it");
  expect(diagnostics[1]!.why).toContain("`useRoute()`");
}, 30_000);

test("follows a Nuxt utils auto-import to its Shiki output", async () => {
  const diagnostics = await vHtml(
    {
      "nuxt.config.ts": "export default defineNuxtConfig({})",
      "app/utils/highlight.ts": `import { createHighlighter } from "shiki"
const highlighter = createHighlighter({ themes: [], langs: [] })
export async function highlightCodeLines(code: string, lang: string): Promise<string> {
  const html = (await highlighter!).codeToHtml(code, { lang, theme: "github-dark" })
  return (html.match(/<code>([\\s\\S]*)<\\/code>/)?.[1] ?? "").replaceAll("</span>\\n", "\\n</span>")
}`,
      "app/components/CodeTree.vue": `<script setup lang="ts">
const rewrite = shallowRef<{ code: string; html: string }>()
const shown = computed(() => (rewrite.value?.code ? rewrite.value : undefined))
async function update(code: string) {
  rewrite.value = undefined
  const html = await highlightCodeLines(code, "ts")
  rewrite.value = { code, html }
}
</script>
<template>
  <code v-if="shown" v-html="shown.html" @click="update('x')" />
</template>`,
    },
    "nuxt",
  );

  expect(diagnostics).toEqual([]);
}, 30_000);

test("does not retain trusted initializers across writes", async () => {
  const diagnostics = await vHtml({
    "src/Writes.vue": `<script setup>
import { reactive, ref } from "vue"
import { useRoute } from "vue-router"
const route = useRoute()
const state = reactive({ html: '' })
state.html = String(route.query.html)
const nested = ref({ html: '' })
nested.value.html = String(route.query.html)
let render = () => '<b>static</b>'
render = () => String(route.query.html)
const html = render()
</script>
<template><div v-html="state.html" /><div v-html="nested.html" /><div v-html="html" /></template>`,
  });
  expect(diagnostics.map(({ severity }) => severity)).toEqual(["error", "error", "warn"]);
});

test("requires provenance for renderer and sanitizer methods", async () => {
  const diagnostics = await vHtml({
    "src/Names.vue": `<script setup>
import { useRoute } from "vue-router"
const route = useRoute()
const renderer = { codeToHtml: input => input }
const DOMPurify = { sanitize: input => input }
const html = renderer.codeToHtml(String(route.query.html))
const clean = DOMPurify.sanitize(String(route.query.html))
</script>
<template><div v-html="html" /><div v-html="clean" /></template>`,
  });
  expect(diagnostics.map(({ severity }) => severity)).toEqual(["warn", "warn"]);
});

test("preserves selected properties through lists, parameters and model writes", async () => {
  const diagnostics = await vHtml({
    "src/Properties.vue": `<script setup>
import { reactive } from "vue"
import DOMPurify from "dompurify"
import { useRoute } from "vue-router"
const route = useRoute()
const item = { raw: String(route.query.html), html: DOMPurify.sanitize(String(route.query.html)) }
const items = [item]
function getHtml(item) { return item.html }
function getRaw(item) { return item.raw }
const form = reactive({ name: '', html: '<b>static</b>' })
</script>
<template>
<div v-for="item in items" v-html="item.html" />
<div v-html="getHtml(item)" />
<input v-model="form.name" /><div v-html="form.html" />
<div v-for="item in items" v-html="item.raw" />
<div v-html="getRaw(item)" /><div v-html="form.name" />
</template>`,
  });
  expect(diagnostics.map(({ severity }) => severity)).toEqual(["error", "error", "error"]);
});

test("distinguishes escaping, HTML-enabled and customized markdown-it", async () => {
  const diagnostics = await vHtml({
    "src/MarkdownModes.vue": `<script setup>
import MarkdownIt from "markdown-it"
import { useRoute } from "vue-router"
const route = useRoute()
const safe = new MarkdownIt()
const disabled = new MarkdownIt({ html: false })
const enabled = new MarkdownIt({ html: true })
const common = new MarkdownIt('commonmark')
const custom = new MarkdownIt()
custom.use(plugin)
</script>
<template>
<div v-html="safe.render(String(route.query.html))" />
<div v-html="safe.renderInline(String(route.query.html))" />
<div v-html="disabled.render(String(route.query.html))" />
<div v-html="enabled.render(String(route.query.html))" />
<div v-html="common.renderInline(String(route.query.html))" />
<div v-html="custom.render(String(route.query.html))" />
</template>`,
  });
  expect(diagnostics.map(({ severity }) => severity)).toEqual(["error", "error", "warn"]);
});

test("traces indexed collections and mapped results without tainting safe siblings", async () => {
  const diagnostics = await vHtml({
    "src/Indexed.vue": `<script setup>
import { useRoute } from "vue-router"
import DOMPurify from "dompurify"
const route = useRoute()
const items = [{ html: String(route.query.html), safe: DOMPurify.sanitize(String(route.query.html)) }]
function firstHtml(items) { return items[0].html }
const mapped = [String(route.query.html)].map(html => ({ html }))
const nested = [[{ html: String(route.query.html) }]]
</script>
<template>
<div v-html="items[0].html" />
<div v-html="firstHtml(items)" />
<div v-html="mapped[0].html" />
<div v-html="nested[0][0].html" />
<div v-html="items[0].safe" />
<div v-for="item in items" v-html="item.safe" />
</template>`,
  });
  expect(diagnostics.map(({ severity }) => severity)).toEqual(["error", "error", "error", "error"]);
  for (const diagnostic of diagnostics) expect(diagnostic.why).toContain("`useRoute()`");
});

test("computed write keys keep their original provenance", async () => {
  const diagnostics = await vHtml({
    "src/Keys.vue": `<script setup>
import { useRoute } from "vue-router"
const route = useRoute()
const label = '<b>Static label</b>'
const cache = {}
cache[label] = String(route.query.html)
</script>
<template><div v-html="label" /><div v-html="cache[label]" /></template>`,
  });
  expect(diagnostics.map(({ severity }) => severity)).toEqual(["error"]);
  expect(diagnostics[0]!.why).toContain("`useRoute()`");
});

test("L33Z22L11/blog-v3 app/components/content/ProsePre.vue:93 trusts the es-toolkit escaped initial HTML", async () => {
  const diagnostics = await vHtml({
    "app/components/content/ProsePre.vue": `<script setup lang="ts">
import { escape } from 'es-toolkit/string'
import { escape as escapeCompat } from 'es-toolkit/compat'
import { escape as escapeLodash } from 'lodash-es'
import escapeDefault from 'lodash/escape'
import lodash from 'lodash'
import { escape as customEscape } from './custom'
const props = defineProps<{ code: string }>()
const rawHtml = ref(escape(props.code))
</script>
<template>
  <code v-html="rawHtml" />
  <code v-html="escapeCompat(props.code)" />
  <code v-html="escapeLodash(props.code)" />
  <code v-html="escapeDefault(props.code)" />
  <code v-html="lodash.escape(props.code)" />
  <code v-html="customEscape($route.query.code)" />
</template>`,
    "app/components/content/custom.ts": "export const escape = (value: string) => value",
  });
  expect(diagnostics.map(({ line, severity }) => [line, severity])).toEqual([[17, "error"]]);
});

test("L33Z22L11/blog-v3 app/components/popover/SearchItem.vue:23 follows a shared Nuxt utility", async () => {
  const diagnostics = await vHtml(
    {
      "nuxt.config.ts": "export default defineNuxtConfig({})",
      "app/components/popover/SearchItem.vue": `<script setup lang="ts">
defineProps<{ content: string; queryTerms: string[] }>()
</script>
<template>
  <p v-html="highlightHtml(content, queryTerms)" />
  <p v-html="highlightHtml(content, queryTerms, $route.query.style)" />
</template>`,
      "shared/utils/str.ts": `import { escape, escapeRegExp } from 'es-toolkit/string'
export function highlightHtml(text: string, words: string[], className?: string) {
  const validTerms = words.filter(t => !!t?.trim()).map(t => t.toLowerCase())
  const highlightRegex = new RegExp(\`(\${Array.from(validTerms, escapeRegExp).join('|')})\`, 'gi')
  return text
    .split(highlightRegex)
    .map(part => part && validTerms.includes(part.toLowerCase())
      ? \`<mark\${className ? \` class="\${className}"\` : ''}>\${escape(part)}</mark>\`
      : escape(part))
    .join('')
    .replace(/\\n+/g, '<br>')
}`,
    },
    "nuxt",
  );

  expect(diagnostics.map(({ line, severity }) => [line, severity])).toEqual([[6, "error"]]);
  expect(diagnostics[0]?.why).toContain("$route");
});

test("taovc/pr-cockpit app/components/ProjectConfig.vue:605 traces local locale messages and checks interpolation", async () => {
  const diagnostics = await vHtml(
    {
      "nuxt.config.ts": `export default defineNuxtConfig({
  modules: ['@nuxtjs/i18n'],
  i18n: { langDir: 'locales', locales: [{ code: 'en', file: 'en.json' }] },
})`,
      "i18n/locales/en.json": JSON.stringify({
        config: {
          warnModal: {
            body: "“{name}” contains terms that <b>look like an “operations flow”</b>.",
            note: "Most are “descriptive mentions” with no impact.<br />This is a warning.",
          },
          genModal: {
            intro: "The result is saved as a <b>new candidate</b>. {mode}",
            modeOptimize: "Optimizing from the active skill.",
            modeGenerate: "Generating from scratch.",
          },
        },
      }),
      "app/components/ProjectConfig.vue": `<script setup lang="ts">
const { t } = useI18n()
const warnModal = reactive({ name: '' })
Object.assign(warnModal, { name: useRoute().query.name })
</script>
<template>
  <p v-html="$t('config.warnModal.body', { name: warnModal.name })" />
  <p v-html="$t('config.warnModal.note')" />
  <p v-html="$t('config.genModal.intro', { mode: genBaseId ? $t('config.genModal.modeOptimize') : $t('config.genModal.modeGenerate') })" />
  <p v-html="$t('config.warnModal.body', { name: $route.query.name })" />
  <p v-html="$t('remote.html')" />
  <p v-html="t('config.warnModal.note')" />
</template>`,
    },
    "nuxt",
    { "@nuxtjs/i18n": "^10.0.0" },
  );

  expect(diagnostics.map(({ line, severity }) => [line, severity])).toEqual([
    [7, "warn"],
    [10, "error"],
    [11, "warn"],
  ]);
});

test("swingmx/webclient src/components/Contextmenu/ContextItem.vue:12 follows the Vite alias to a raw SVG re-export", async () => {
  const diagnostics = await vHtml({
    "vite.config.ts": `import { defineConfig } from "vite"
const path = require("path")
export default defineConfig({ resolve: { alias: { "@": path.resolve(__dirname, "src") } } })`,
    "src/icons.ts": `export { default as ExpandIcon } from "@/assets/icons/expand.svg?raw";
export { default as MissingIcon } from "@/assets/icons/missing.svg?raw";`,
    "src/assets/icons/expand.svg": "<svg><path d='M0 0' /></svg>",
    "src/components/Contextmenu/ContextItem.vue": `<script setup>
import { ExpandIcon, MissingIcon } from '@/icons'
</script>
<template>
  <div v-if="hasChildren && !option.singleChild" class="more" v-html="ExpandIcon"></div>
  <div v-html="MissingIcon" />
  <div v-html="option.icon" />
</template>`,
  });

  expect(diagnostics.map(({ line, severity }) => [line, severity])).toEqual([
    [6, "warn"],
    [7, "warn"],
  ]);
});

test("resolves an exact Vite file URL directory alias past a sibling file", async () => {
  const diagnostics = await vHtml({
    "vite.config.ts": `import { fileURLToPath } from 'node:url'
export default { resolve: { alias: { '@content': fileURLToPath(new URL('./content/', import.meta.url)) } } }`,
    "content.ts": "export const html = '<p>Static</p>'",
    "content/index.ts": "export const html = localStorage.getItem('html')",
    "src/Page.vue": `<script setup>
import { html as aliased } from '@content'
import { html as direct } from '../content/index.ts'
</script>
<template>
  <div v-html="aliased" />
  <div v-html="direct" />
</template>`,
  });
  expect(diagnostics.map(({ line, severity }) => [line, severity])).toEqual([
    [6, "error"],
    [7, "error"],
  ]);
});

test("keeps an unresolved first alias and traces aliased escapers as local code", async () => {
  const diagnostics = await vHtml({
    "vite.config.ts": `import { resolve } from 'node:path'
export default { resolve: { alias: {
  '@/content': process.env.CONTENT,
  '@': resolve(__dirname, 'src'),
  'es-toolkit/string': resolve(__dirname, 'src/local-escape.ts'),
} } }`,
    "src/content.ts": "export const html = '<p>Static</p>'",
    "src/local-escape.ts": "export const escape = (value: string) => value",
    "src/Page.vue": `<script setup>
import { html } from '@/content'
import { escape } from 'es-toolkit/string'
import * as toolkit from 'es-toolkit/string'
</script>
<template>
  <div v-html="html" />
  <div v-html="escape($route.query.text)" />
  <div v-html="toolkit.escape($route.query.text)" />
</template>`,
  });
  expect(diagnostics.map(({ line }) => line)).toEqual([7, 8, 9]);
  expect(diagnostics[0]?.severity).toBe("warn");
  expect(diagnostics[1]?.severity).toBe("error");
});

test.each([
  ["heading.ts", "export const renderHeading = (value: string) => value"],
  ["render-heading.ts", "export default (value: string) => value"],
])("does not guess between Nuxt auto-import candidates (%s)", async (file, source) => {
  const diagnostics = await vHtml(
    {
      "nuxt.config.ts": "export default defineNuxtConfig({})",
      "app/utils/heading.ts": "export const renderHeading = () => '<h1>Static</h1>'",
      [`shared/utils/${file}`]: source,
      "app/components/Page.vue": `<template><h1 v-html="renderHeading($route.query.heading)" /></template>`,
    },
    "nuxt",
  );
  expect(diagnostics.map(({ severity }) => severity)).toEqual(["warn"]);
});

test.each([
  "const { t, mergeLocaleMessage: update } = useI18n()\nupdate('en', messages)",
  "const { t } = useI18n()\nuseI18n().setLocaleMessage('en', messages)",
  "const { t } = useI18n()\nconst global = useI18n({ useScope: 'global' })\nconst update = global.setLocaleMessage\nupdate('en', messages)",
  "const { t } = useI18n()\nconst composer = useI18n({ useScope: scope })\ncomposer.setLocaleMessage('en', messages)",
  "import { useI18n } from 'vue-i18n'\nconst { t, messages: globalMessages } = useI18n()\nconst local = useI18n({ useScope: 'local', messages: globalMessages.value })\nlocal.setLocaleMessage('en', messages)",
  "import { useI18n } from 'vue-i18n'\nconst { t, messages: globalMessages } = useI18n()\nconst { mergeLocaleMessage: update } = useI18n({ useScope: 'local', messages: { en: globalMessages.value.en } })\nupdate('en', messages)",
  "import { useI18n } from 'vue-i18n'\nconst { t, messages: globalMessages } = useI18n()\nuseI18n({ useScope: 'local', messages: globalMessages.value })\nconst local = useI18n({ useScope: 'local' })\nlocal.setLocaleMessage('en', messages)",
  "const { t } = useI18n()\nconst local = useI18n({ useScope: 'local' })\nlocal.setLocaleMessage('en', messages)",
  "import { useI18n as createComposer } from '#imports'\nconst { t } = useI18n()\nconst local = createComposer({ useScope: 'local' })\nconst update = local.setLocaleMessage\nupdate('en', messages)",
])("keeps translation warnings with runtime locale writes (%s)", async (update) => {
  const diagnostics = await vHtml(
    {
      "nuxt.config.ts": `export default defineNuxtConfig({ modules: ['@nuxtjs/i18n'],
      i18n: { restructureDir: 'i18n', langDir: 'locales', locales: [{ code: 'en', file: 'en.json' }] } })`,
      "i18n/locales/en.json": JSON.stringify({ notice: "<p>Static</p>" }),
      "app/components/Page.vue": `<script setup>
const messages = { notice: String(useRoute().query.notice ?? '') }
${update}
</script>
<template>
  <div v-html="t('notice')" />
  <div v-html="$t('notice')" />
</template>`,
    },
    "nuxt",
    { "@nuxtjs/i18n": "^10.0.0" },
  );
  expect(diagnostics.map(({ severity }) => severity)).toEqual(["warn", "warn"]);
});

test.each([
  "import { useI18n } from 'vue-i18n'\nconst local = useI18n({ useScope: 'local' })\nlocal.setLocaleMessage('en', messages)",
  "import { useI18n as createComposer } from 'vue-i18n'\nconst { setLocaleMessage: update } = createComposer({ useScope: 'local', messages: { en: { notice: 'Local' } } })\nupdate('en', messages)",
  "import { useI18n } from 'vue-i18n'\nconst local = useI18n({ useScope: 'local' })\nconst alias = local\nconst setLocaleMessage = alias.setLocaleMessage\nsetLocaleMessage('en', messages)",
  "function setLocaleMessage(locale, payload) {}\nsetLocaleMessage('en', messages)",
])("keeps static global translations when a call cannot change them (%s)", async (update) => {
  const diagnostics = await vHtml(
    {
      "nuxt.config.ts": `export default defineNuxtConfig({ modules: ['@nuxtjs/i18n'],
      i18n: { langDir: 'locales', locales: [{ code: 'en', file: 'en.json' }] } })`,
      "i18n/locales/en.json": JSON.stringify({ notice: "<p>Static</p>" }),
      "app/components/Page.vue": `<script setup>
const messages = { localLabel: 'Updated' }
${update}
</script>
<template><div v-html="$t('notice')" /></template>`,
    },
    "nuxt",
    { "@nuxtjs/i18n": "^10.0.0" },
  );
  expect(diagnostics).toEqual([]);
});

test.each([
  ["", "useI18n", "vue-i18n", []],
  ["", "useI18n", "/workspace/node_modules/vue-i18n/dist/vue-i18n.mjs", []],
  ["", "useI18n", "~/composables/i18n-wrapper", ["warn", "warn"]],
  ["import { useI18n as createComposer } from '#imports'", "createComposer", "vue-i18n", []],
  [
    "import { useI18n as createComposer } from '#imports'",
    "createComposer",
    "C:\\workspace\\node_modules\\vue-i18n\\dist\\vue-i18n.runtime.mjs",
    [],
  ],
  [
    "import { useI18n as createComposer } from '#imports'",
    "createComposer",
    "/workspace/app/vendor/vue-i18n/dist/vue-i18n.mjs",
    ["warn", "warn"],
  ],
  [
    "import { useI18n as createComposer } from '#imports'",
    "createComposer",
    "~/composables/i18n-wrapper",
    ["warn", "warn"],
  ],
])("uses the resolved Nuxt factory for %s %s from %s", async (binding, factory, from, expected) => {
  const diagnostics = await vHtml(
    {
      "nuxt.config.ts": `export default defineNuxtConfig({ modules: ['@nuxtjs/i18n'],
      i18n: { langDir: 'locales', locales: [{ code: 'en', file: 'en.json' }] } })`,
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: new Date(Date.now() + 10_000).toISOString(),
        nuxtVersion: "4.5.2",
        appDir: "app",
        autoImportEnabled: true,
        autoImports: [{ name: "useI18n", from: "vue-i18n", kind: "module" }],
        runtimeAutoImports: [{ name: "useI18n", from, kind: "module" }],
      }),
      "i18n/locales/en.json": JSON.stringify({ notice: "<p>Static</p>" }),
      "app/composables/i18n-wrapper.ts": `import { useI18n as createComposer } from 'vue-i18n'
export const useI18n = () => createComposer({ useScope: 'global' })`,
      "app/components/Page.vue": `<script setup>
${binding}
const { t } = useI18n()
const local = ${factory}({ useScope: 'local' })
local.setLocaleMessage('en', { notice: 'Updated' })
</script>
<template>
  <div v-html="t('notice')" />
  <div v-html="$t('notice')" />
</template>`,
    },
    "nuxt",
    { "@nuxtjs/i18n": "^10.0.0" },
  );
  expect(diagnostics.map(({ severity }) => severity)).toEqual(expected);
});

test.each<{ configOverride: string; layers: Record<string, string>; expected: string[] }>([
  { configOverride: "", layers: {}, expected: [] },
  { configOverride: ",$production: { i18n: false }", layers: {}, expected: ["warn"] },
  {
    configOverride: "",
    layers: { "layers/ui/nuxt.config.ts": "export default defineNuxtConfig({ i18n: false })" },
    expected: ["warn"],
  },
])(
  "traces JSON loaded by an imported Nuxt I18n module only without config overrides",
  async ({ configOverride, layers, expected }) => {
    const diagnostics = await vHtml(
      {
        ...layers,
        "nuxt.config.ts": `import i18n from '@nuxtjs/i18n'
export default defineNuxtConfig({
  modules: [[i18n, { locales: [{ code: 'en', file: 'en.json' }] }]]${configOverride}
})`,
        "i18n/locales/en.json": JSON.stringify({ notice: "<p>Static</p>" }),
        "app/components/Page.vue": `<template><div v-html="$t('notice')" /></template>`,
      },
      "nuxt",
      { "@nuxtjs/i18n": "^10.0.0" },
    );
    expect(diagnostics.map(({ severity }) => severity)).toEqual(expected);
  },
);

test("uses the v8 locale directory rather than a leftover v9 locale file", async () => {
  const diagnostics = await vHtml(
    {
      "nuxt.config.ts": `export default defineNuxtConfig({ srcDir: 'app', modules: ['@nuxtjs/i18n'],
      i18n: { langDir: 'locales', locales: [{ code: 'en', file: 'en.json' }] } })`,
      "i18n/locales/en.json": JSON.stringify({ stale: "<p>Stale</p>" }),
      "app/locales/en.json": JSON.stringify({ notice: "<p>Static</p>" }),
      "app/components/Page.vue": `<template>
  <div v-html="$t('notice')" />
  <div v-html="$t('stale')" />
</template>`,
    },
    "nuxt",
    { "@nuxtjs/i18n": "^8.5.6" },
  );
  expect(diagnostics.map(({ line }) => line)).toEqual([3]);
});

test("trusts text that a hand-written escape replaced every < in", async () => {
  const diagnostics = await vHtml({
    "src/Note.vue": `<script setup lang="ts">
import { useRoute } from "vue-router"
const route = useRoute()
const raw = String(route.query.note ?? "")
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!)
const md = (s: string) => esc(s).replace(/\`([^\`]+)\`/g, "<code>$1</code>")
const chained = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
const partial = (s: string) => s.replace(/<script>/g, "")
const once = (s: string) => s.replace("<", "&lt;")
const back = (s: string) => s.replace(/</g, "$&")
</script>
<template>
  <p v-html="md(raw)" />
  <p v-html="chained(raw)" />
  <p v-html="partial(raw)" />
  <p v-html="once(raw)" />
  <p v-html="back(raw)" />
</template>`,
  });

  expect(diagnostics.map(({ line }) => line)).toEqual([15, 16, 17]);
});

test("rejects incomplete escapes and preserves text provenance in HTML composition", async () => {
  const diagnostics = await vHtml({
    "src/Note.vue": `<script setup lang="ts">
import { useRoute } from "vue-router"
const raw = String(useRoute().query.note)
const escaped = raw.replace(/</g, "&lt;")
const attr = \`<p title="\${escaped}">Note</p>\`
const added = '<p title="' + escaped + '">Note</p>'
const joined = '<p title="'.concat(escaped, '">Note</p>')
const replacedAll = raw.replaceAll(/</g, '&lt;')
const concatenated = raw.concat(/</g, '&lt;')
const sticky = raw.replace(/</gy, '&lt;')
const intersection = raw.replace(/[a&&<]/gv, '&lt;')
</script>
<template>
  <p v-html="escaped" />
  <p v-html="replacedAll" />
  <p v-html="concatenated" />
  <p v-html="sticky" />
  <p v-html="intersection" />
  <p v-html="attr" />
  <p v-html="added" />
  <p v-html="joined" />
</template>`,
  });

  expect(diagnostics.map(({ line, severity }) => [line, severity])).toEqual(
    [16, 17, 18, 19, 20, 21].map((line) => [line, "error"]),
  );
});

test("preserves text escaping through composition only when every part is text", async () => {
  const diagnostics = await vHtml({
    "src/Note.vue": `<script setup>
import { useRoute } from "vue-router"
const raw = String(useRoute().query.note)
const escaped = raw.replace(/</g, "&lt;")
const prefix = 'Note: '
const added = prefix + escaped
const concatenated = prefix.concat(escaped)
const joined = [prefix, escaped].join('')
const templated = \`Note: \${escaped} / \${escaped}\`
const mixed = ['<p title="', escaped, '">Note</p>'].join('')
const withMarkup = ['title="', escaped].join('<p ')
const choice = raw.length ? prefix : '<p title="'
const withChoice = choice + escaped
const withRaw = \`\${escaped} / \${raw}\`
</script>
<template>
  <p v-html="added" />
  <p v-html="concatenated" />
  <p v-html="joined" />
  <p v-html="templated" />
  <p v-html="mixed" />
  <p v-html="withMarkup" />
  <p v-html="withChoice" />
  <p v-html="withRaw" />
</template>`,
  });

  expect(diagnostics.map(({ line, severity }) => [line, severity])).toEqual(
    [21, 22, 23, 24].map((line) => [line, "error"]),
  );
});

test("keeps the HTML diagnostic when replacement or append puts escaped text in markup", async () => {
  const diagnostics = await vHtml({
    "src/Note.vue": `<script setup>
import { useRoute } from "vue-router"
import { ref } from "vue"
const escaped = String(useRoute().query.note).replace(/</g, "&lt;")
const replaced = '<p title="NOTE">Note</p>'.replace('NOTE', escaped)
let appended = '<p title="'
appended += escaped
appended += '">Note</p>'
const reactive = ref('<p title="')
reactive.value += escaped
reactive.value += '">Note</p>'
let text = 'Note: '
text += escaped
</script>
<template>
  <div v-html="replaced" />
  <div v-html="appended" />
  <div v-html="reactive" />
  <div v-html="text" />
</template>`,
  });

  expect(diagnostics.map(({ line, severity }) => [line, severity])).toEqual(
    [16, 17, 18].map((line) => [line, "error"]),
  );
});

test.each([
  [
    "a default export that is not a function",
    "export default { html: '' }",
    "import render from './render'",
  ],
  [
    "an overloaded function",
    "export function render(value: string): string\nexport function render(value: unknown) { return String(value) }",
    "import { render } from './render'",
  ],
  [
    "a declared function",
    "export declare function render(value: string): string",
    "import { render } from './render'",
  ],
  [
    "an import-equals binding",
    "export = (value: string) => value",
    "import render = require('./render')",
  ],
])("warns on a call to %s from a local module", async (_shape, module, importLine) => {
  const diagnostics = await vHtml({
    "src/render.ts": module,
    "src/Page.vue": `<script setup lang="ts">\n${importLine}\n</script>\n<template><div v-html="render($route.query.x)" /></template>`,
  });
  expect(diagnostics.map(({ severity }) => severity)).toEqual(["warn"]);
});
