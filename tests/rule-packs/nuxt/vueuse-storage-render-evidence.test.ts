import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { requireInitOnMountedStorage } from "../../../src/rule-packs/nuxt/rules/vueuse-storage.ts";

async function diagnose(files: Record<string, string>) {
  const { diagnostics } = await runRuleFixture({
    rule: requireInitOnMountedStorage,
    framework: "nuxt",
    dependencies: { "@vueuse/nuxt": "^14.0.0" },
    files,
  });
  return diagnostics;
}

const component = (script: string, template: string) =>
  `<script setup lang="ts">${script}</script><template>${template}</template>`;

const editor = component(
  `const changes = useLocalStorage('docs-l10n:changes', new Map())
const drafts = useLocalStorage('docs-l10n:drafts', new Map())
const note = useLocalStorage('docs-l10n:note', '')`,
  "<p>{{ changes.size }} {{ drafts.size }} {{ note }}</p>",
);

test("nuxt/nuxt.com app/components/DocsL10nEditor.vue:44 skips a lazy editor mounted inside ClientOnly", async () => {
  expect(
    await diagnose({
      "app/components/DocsL10nEditor.vue": editor,
      "app/components/DocsL10nStatus.vue":
        "<template><ClientOnly><LazyDocsL10nEditor /></ClientOnly></template>",
      "app/pages/index.vue": "<template><DocsL10nStatus /></template>",
    }),
  ).toEqual([]);
});

test("nuxt/nuxt.com app/components/DocsL10nEditor.vue:44 keeps SSR fallback and unwrapped uses", async () => {
  const files = {
    "app/components/DocsL10nEditor.vue": editor,
    "app/pages/index.vue":
      "<template><ClientOnly><LazyDocsL10nEditor /><template #fallback><DocsL10nEditor /></template></ClientOnly></template>",
  };
  expect(await diagnose(files)).toHaveLength(3);
  expect(
    await diagnose({ ...files, "app/pages/index.vue": "<template><DocsL10nEditor /></template>" }),
  ).toHaveLength(3);
});

test("alexanderop/second-brain-nuxt app/composables/useContentTable.ts:180 skips a returned scroll ref used only after mount", async () => {
  const files = {
    "app/composables/useContentTable.ts": `export function useContentTable() {
  const scrollPosition = useSessionStorage('table-scroll', 0)
  return { scrollPosition, items: [] }
}`,
    "app/pages/table.vue": component(
      `import { useContentTable } from '~/composables/useContentTable'
const { scrollPosition, items } = useContentTable()
watchThrottled(y, (pos) => { scrollPosition.value = pos }, { throttle: 100 })
onMounted(() => { if (scrollPosition.value > 0) table.value?.scrollTo(0, scrollPosition.value) })`,
      "<div>{{ items }}</div>",
    ),
  };
  expect(await diagnose(files)).toEqual([]);
  expect(
    await diagnose({
      ...files,
      "app/pages/visible.vue": component(
        "const { scrollPosition: position } = useContentTable()\nconst shown = computed(() => position.value)",
        "<p>{{ shown }}</p>",
      ),
    }),
  ).toHaveLength(1);
});

test("wolfstar-project/wolfstar.rocks app/composables/useDashboardNavPrefs.ts:20 requires SSR on a consuming page", async () => {
  const page = component("const { collapsed } = useDashboardNavPrefs()", "<p>{{ collapsed }}</p>");
  const files = {
    "nuxt.config.ts": "export default defineNuxtConfig({ routeRules: { '/app': { ssr: false } } })",
    "app/composables/useDashboardNavPrefs.ts": `export function useDashboardNavPrefs() {
  const collapsed = useLocalStorage('dashboard:collapsed', false)
  return { collapsed }
}`,
    "app/pages/app.vue": page,
  };
  expect(await diagnose(files)).toEqual([]);
  expect(
    await diagnose({
      ...files,
      "app/pages/app.vue": page.replace(
        'lang="ts">',
        "lang=\"ts\">definePageMeta({ alias: ['/appeal'] }); ",
      ),
    }),
  ).toHaveLength(1);
});

test("Ojansen/co-driver app/composables/useUnits.ts:110 warns that deferring the read also defers migration", async () => {
  const diagnostics = await diagnose({
    "app/composables/useUnits.ts": `export function useUnits() {
  const prefs = useLocalStorage<UnitPrefs>('co-driver:units', DEFAULT_UNIT_PREFS, { mergeDefaults: true })
  if ((prefs.value.springRate as string) === 'kgmm') {
    prefs.value = { ...prefs.value, springRate: 'nmm' }
  }
  return { prefs }
}`,
    "app/pages/index.vue": component(
      "const { prefs } = useUnits()",
      "<p>{{ prefs.springRate }}</p>",
    ),
  });
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]?.suggestion).toContain("Move the setup read");
  expect(diagnostics[0]?.suggestion).toContain("after storage initializes");
});

test("Rule-34/App app/composables/useSelectedDomainFromStorage.ts:7 warns about one-time setup seeds in callers", async () => {
  const diagnostics = await diagnose({
    "app/composables/useSelectedDomainFromStorage.ts": `import { useLocalStorage } from '@vueuse/core'
export default function () {
  let selectedBooru = ref<string | undefined>(undefined)
  if (import.meta.client) {
    selectedBooru = useLocalStorage<string | undefined>('user-selectedBooru', undefined, { writeDefaults: false })
  }
  return { selectedDomainFromStorage: selectedBooru }
}`,
    "app/pages/index.vue": component(
      `const { selectedDomainFromStorage } = useSelectedDomainFromStorage()
const selectedBooru = ref(getDefaultBooru())
watch(selectedBooru, (booru) => { selectedDomainFromStorage.value = booru.domain })
function getDefaultBooru() {
  const domain = selectedDomainFromStorage.value
  return booruList.value.find(booru => booru.domain === domain) ?? getFallbackBooru()
}`,
      "<p>{{ selectedBooru.domain }}</p>",
    ),
  });
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]?.suggestion).toContain("Move the setup read");
  expect(diagnostics[0]?.suggestion).toContain("after storage initializes");
});

test("qualifies reports when the returned ref's consumers cannot be traced", async () => {
  const diagnostics = await diagnose({
    "app/composables/usePreferences.ts": `export function usePreferences() {
  const preferences = useLocalStorage('preferences', {})
  return { preferences }
}`,
  });
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toMatchObject({
    confidence: "heuristic-low",
    why: expect.stringContaining("could not trace"),
  });
});

const prefs = component("const prefs = useLocalStorage('prefs', '')", "<p>{{ prefs }}</p>");
const usePrefs = `export function usePrefs() {
  const prefs = useLocalStorage('prefs', '')
  return { prefs }
}`;

test.each([
  [
    "nested routes",
    "'/account': { ssr: false }",
    { "app/pages/account/settings.vue": "<template>Settings</template>" },
    prefs.replace("</p>", "<NuxtPage /></p>"),
  ],
  [
    "inline route rules",
    "'/account': { ssr: false }",
    {},
    prefs.replace('lang="ts">', 'lang="ts">defineRouteRules({ ssr: true }); '),
  ],
  [
    "wrapped aliases",
    "'/account': { ssr: false }",
    {},
    prefs.replace('lang="ts">', 'lang="ts">(definePageMeta({ alias: "/public" }) as void); '),
  ],
  ["case-folded route rules", "'/**': { ssr: false }, '/ACCOUNT': { ssr: true }", {}, prefs],
] as const)("keeps SSR evidence for %s", async (_name, routeRules, extraFiles, page) => {
  expect(
    await diagnose({
      "nuxt.config.ts": `export default defineNuxtConfig({ experimental: { inlineRouteRules: true }, routeRules: { ${routeRules} } })`,
      "app/pages/account.vue": page,
      ...extraFiles,
    }),
  ).toHaveLength(1);
});

test.each([
  ["{ components: { Prefs } }", "Prefs"],
  ["defineComponent({ components: { Panel: Prefs } })", "Panel"],
])("traces Options API registration %s through its template tag", async (options, tag) => {
  const page = `<script>
import { defineComponent } from 'vue'
import Prefs from '~/components/Prefs.vue'
export default ${options}
</script>`;
  const files = {
    "app/components/Prefs.vue": prefs,
    "app/pages/index.vue": `${page}<template><ClientOnly><${tag} /></ClientOnly></template>`,
  };
  expect(await diagnose(files)).toEqual([]);
  expect(
    await diagnose({ ...files, "app/pages/other.vue": `${page}<template><${tag} /></template>` }),
  ).toHaveLength(1);
});

test("traces an Options API registration to the declaration it names", async () => {
  expect(
    await diagnose({
      "app/components/Prefs.vue": prefs,
      "app/components/Other.vue": "<template><div /></template>",
      "app/pages/index.vue": "<template><ClientOnly><Prefs /></ClientOnly></template>",
      "app/pages/other.vue": `<script>
import prefsPanel from '~/components/Prefs.vue'
import PrefsPanel from '~/components/Other.vue'
export default { components: { Panel: prefsPanel } }
</script><template><Panel /></template>`,
    }),
  ).toHaveLength(1);
});

test.each(['is="Panel"', `:is="'Panel'"`])(
  "traces registered dynamic components with %s",
  async (attribute) => {
    const script = `<script>
import Prefs from '~/components/Prefs.vue'
export default { components: { Panel: Prefs } }
</script>`;
    const tag = `<component ${attribute} />`;
    expect(
      await diagnose({
        "app/components/Prefs.vue": prefs,
        "app/pages/index.vue": `${script}<template><ClientOnly>${tag}</ClientOnly></template>`,
      }),
    ).toEqual([]);
    expect(
      await diagnose({
        "app/components/Prefs.vue": prefs,
        "app/pages/index.vue": "<template><ClientOnly><Prefs /></ClientOnly></template>",
        "app/pages/other.vue": `${script}<template>${tag}</template>`,
      }),
    ).toHaveLength(1);
  },
);

test("keeps storage diagnostics for an unresolved dynamic registration lookup", async () => {
  expect(
    await diagnose({
      "app/components/Prefs.vue": prefs,
      "app/pages/index.vue": "<template><ClientOnly><Prefs /></ClientOnly></template>",
      "app/pages/other.vue": `<script>
import Prefs from '~/components/Prefs.vue'
export default { components: { Panel: Prefs }, props: ['selected'] }
</script><template><component :is="selected" /></template>`,
    }),
  ).toHaveLength(1);
});

test("gives setup imports precedence over Options API registrations for direct tags", async () => {
  expect(
    await diagnose({
      "app/components/Prefs.vue": prefs,
      "app/components/Other.vue": "<template><p>Other</p></template>",
      "app/pages/index.vue": "<template><ClientOnly><Prefs /></ClientOnly></template>",
      "app/pages/other.vue": `<script>
import Other from '~/components/Other.vue'
export default { components: { Prefs: Other } }
</script><script setup>
import Prefs from '~/components/Prefs.vue'
</script><template><Prefs /></template>`,
    }),
  ).toHaveLength(1);
});

test("keeps Options API registrations when a setup binding differs only in case", async () => {
  expect(
    await diagnose({
      "app/components/Prefs.vue": prefs,
      "app/pages/index.vue": "<template><ClientOnly><Prefs /></ClientOnly></template>",
      "app/pages/other.vue": `<script>
import Panel from '~/components/Prefs.vue'
export default { components: { Prefs: Panel } }
</script><script setup>
import { ref } from 'vue'
const prefs = ref('compact')
</script><template><h1>{{ prefs }}</h1><Prefs /></template>`,
    }),
  ).toHaveLength(1);
});

test("keeps the report when an SSR tag could bind either of two imports", async () => {
  expect(
    await diagnose({
      "app/components/PrefsPanel.vue": prefs,
      "app/components/Other.vue": "<template><div /></template>",
      "app/pages/index.vue": "<template><ClientOnly><PrefsPanel /></ClientOnly></template>",
      "app/pages/other.vue": `<script setup>
import prefsPanel from '~/components/PrefsPanel.vue'
import PrefsPanel from '~/components/Other.vue'
</script><template><prefs-panel /></template>`,
    }),
  ).toHaveLength(1);
});

test("does not prove client-only rendering from a ClientOnly tag that could bind another import", async () => {
  expect(
    await diagnose({
      "app/components/PrefsPanel.vue": prefs,
      "app/components/Other.vue": "<template><div /></template>",
      "app/pages/index.vue": `<script setup>
import prefsPanel from '~/components/Other.vue'
import PrefsPanel from '~/components/PrefsPanel.vue'
</script><template><ClientOnly><prefs-panel /></ClientOnly></template>`,
    }),
  ).toHaveLength(1);
});

test.each([
  ["Prefs", "const prefs = 'compact'"],
  ["prefs-panel", "const prefsPanel = ref('compact')"],
])("resolves <%s> to the setup binding Vue picks", async (tag, binding) => {
  expect(
    await diagnose({
      "app/components/PrefsPanel.vue": prefs,
      "app/pages/index.vue": "<template><ClientOnly><PrefsPanel /></ClientOnly></template>",
      "app/pages/other.vue": `<script setup>
import { ref } from 'vue'
${binding}
import ${tag === "Prefs" ? "Prefs" : "PrefsPanel"} from '~/components/PrefsPanel.vue'
</script><template><${tag} /></template>`,
    }),
  ).toHaveLength(1);
});

test("keeps storage diagnostics when another page renders the component in script", async () => {
  expect(
    await diagnose({
      "app/components/Prefs.vue": prefs,
      "app/pages/index.vue": "<template><ClientOnly><Prefs /></ClientOnly></template>",
      "app/pages/other.vue": `<script>
import { h } from 'vue'
import Panel from '~/components/Prefs.vue'
export default { render: () => h(Panel) }
</script>`,
    }),
  ).toHaveLength(1);
});

test.each([
  [
    "direct module",
    "import * as p from '~/composables/usePrefs'; const { prefs } = p.usePrefs()",
    "<p>{{ prefs }}</p>",
  ],
  [
    "matching member",
    "import * as p from '#imports'; const { prefs } = p['usePrefs']()",
    "<p>{{ prefs }}</p>",
  ],
  [
    "dynamic member",
    "import * as p from '#imports'; const { prefs } = p[key]()",
    "<p>{{ prefs }}</p>",
  ],
  [
    "escaping namespace",
    "import * as p from '#imports'; const { prefs } = call(p)",
    "<p>{{ prefs }}</p>",
  ],
  ["template use", "import * as p from '#imports'", "<p>{{ p.usePrefs().prefs }}</p>"],
])("keeps namespace caller evidence partial for %s", async (_name, script, template) => {
  const diagnostics = await diagnose({
    "app/composables/usePrefs.ts": usePrefs,
    "app/pages/index.vue": component(
      "const { prefs } = usePrefs(); onMounted(() => console.log(prefs.value))",
      "<p>Home</p>",
    ),
    "app/pages/other.vue": component(script, template),
  });
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]?.confidence).toBe("heuristic-low");
  expect(diagnostics[0]?.suggestion).toContain("check for one-time setup reads");
});

test("ignores unrelated static members of the Nuxt auto-import namespace", async () => {
  expect(
    await diagnose({
      "app/composables/usePrefs.ts": usePrefs,
      "app/pages/index.vue": component(
        `import * as nuxt from '#imports'
const state = nuxt.useState()
const { prefs } = usePrefs()
onMounted(() => console.log(prefs.value))`,
        "<p>{{ state }}</p>",
      ),
    }),
  ).toEqual([]);
});

test("warns about a one-time setup seed that unwraps the storage ref", async () => {
  const diagnostics = await diagnose({
    "app/composables/usePrefs.ts": usePrefs,
    "app/pages/index.vue": component(
      "const { prefs } = usePrefs(); const seed = ref(unref(prefs))",
      "<p>{{ seed }}</p>",
    ),
  });
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]?.suggestion).toContain("Move the setup read");
});
