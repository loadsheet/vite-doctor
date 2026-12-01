import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture, runRuleFixture } from "../../../src/core/testkit.ts";
import nuxtRulePack, {
  requireClientOnlyFallback,
} from "../../../src/rule-packs/nuxt/rules/nuxt/index.ts";
import { getRuleDocuments, rulesCollectionSource } from "../../../docs/rules/source.ts";

const ruleId = "nuxt/hydration/require-clientonly-fallback";
const project = createProjectFixture({ framework: "nuxt", files: { "app/.gitkeep": "" } });
afterAll(() => project.dispose());

function registration(components: Record<string, string>, files: string[] = []) {
  return JSON.stringify({
    generatedAt: new Date(Date.now() + 10_000).toISOString(),
    appDir: "app",
    appRegistrationIgnore: { patterns: [], layerRoots: ["."], fileHash: null },
    appRegistration: { components: { directories: [], files } },
    resolvedComponents: Object.entries(components).map(([name, file]) => ({
      name,
      file,
      mode: "all",
    })),
  });
}

async function reported(template: string, file = "app/components/Panel.vue") {
  const result = await project.run({
    rule: requireClientOnlyFallback,
    files: { [file]: `<template>\n${template}\n</template>\n` },
  });
  return result.diagnostics;
}

test("is a Strict-only rule documented with a strict run command", async () => {
  expect(nuxtRulePack.presets.recommended).not.toContain(ruleId);
  expect(nuxtRulePack.presets.strict).toContain(ruleId);
  const document = getRuleDocuments().find((rule) => rule.id === ruleId)!;
  expect(document.diagnosticCodes).toEqual(["NUXT0086"]);
  expect(await rulesCollectionSource.getItem(document.key)).toContain(
    `pnpm nuxt doctor --extends auto,nuxt/strict --rules ${ruleId}`,
  );
});

test.each([
  ["<ClientOnly>\n  <AgGridVue :rows='rows' />\n</ClientOnly>"],
  ["<client-only><FullCalendar :options='options' /></client-only>"],
  ["<ClientOnly class='h-80'>\n  <Chart />\n</ClientOnly>"],
  ["<ClientOnly><h3>Forecast</h3><ForecastChart /></ClientOnly>"],
  ["<ClientOnly><Modal v-if='open' /><Chart /></ClientOnly>"],
  ["<ClientOnly fallback><Chart /></ClientOnly>"],
  ["<ClientOnly #fallback><Chart /><template #fallback /></ClientOnly>"],
  ["<ClientOnly v-slot:fallback><Chart /><template v-slot:fallback /></ClientOnly>"],
  ["<ClientOnly placeholder=''><Chart /></ClientOnly>"],
  ["<ClientOnly><template v-if='ready'><Chart /></template></ClientOnly>"],
  ["<ClientOnly><Chart /><template #fallback /></ClientOnly>"],
  ["<ClientOnly><Chart /><template #placeholder>\n  <!-- todo -->\n</template></ClientOnly>"],
])("reports ClientOnly without a fallback: %s", async (template) => {
  const diagnostics = await reported(template);
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toMatchObject({ ruleId, code: "NUXT0086", severity: "info" });
  expect(diagnostics[0]!.suggestion).toContain("#fallback");
});

test.each([
  ["<ClientOnly><Chart /><template #fallback><USkeleton class='h-80' /></template></ClientOnly>"],
  ["<ClientOnly><Chart /><template v-slot:placeholder>Loading</template></ClientOnly>"],
  ["<ClientOnly fallback='Loading chart'><Chart /></ClientOnly>"],
  ["<ClientOnly :placeholder='label'><Chart /></ClientOnly>"],
  ["<ClientOnly fallback-tag='div' class='h-80'><Chart /></ClientOnly>"],
  ["<ClientOnly placeholderTag='section'><Chart /></ClientOnly>"],
  ["<ClientOnly v-bind='fallbackProps'><Chart /></ClientOnly>"],
  ["<ClientOnly v-slot:fallback><USkeleton class='h-80' /></ClientOnly>"],
  ["<ClientOnly #placeholder>Loading</ClientOnly>"],
  ["<ClientOnly v-bind:[propName]='label'><Chart /></ClientOnly>"],
  ["<ClientOnly><Chart /><template v-slot:[slotName]>Loading</template></ClientOnly>"],
  ["<ClientOnly />"],
  ["<ClientOnly>\n  <!-- nothing yet -->\n</ClientOnly>"],
  ["<ClientOnly>\n  <!-- modal -->\n  <NPIFormDistributorModal v-if='open' />\n</ClientOnly>"],
  ["<ClientOnly><Teleport to='body'><Menu /></Teleport></ClientOnly>"],
  ["<ClientOnly><UNotifications /><app-toaster /></ClientOnly>"],
  [
    "<ClientOnly><template v-if='open'><Teleport to='body'><Menu /></Teleport></template></ClientOnly>",
  ],
])("accepts ClientOnly with a fallback or only overlays: %s", async (template) => {
  expect(await reported(template)).toEqual([]);
});

test("ignores .client components", async () => {
  expect(
    await reported("<ClientOnly><Chart /></ClientOnly>", "app/components/Chart.client.vue"),
  ).toEqual([]);
});

test("TechWatching/techwatching.dev app/app.vue:107 and Reaparr/Docs app/layouts/docs.vue:4 mount a search palette", async () => {
  const result = await runRuleFixture({
    rule: requireClientOnlyFallback,
    framework: "nuxt",
    dependencies: { "@nuxt/ui": "4.4.0" },
    files: {
      "nuxt.config.ts": "export default defineNuxtConfig({ modules: ['@nuxt/ui'] })",
      "app/app.vue": `<template>
  <ClientOnly><LazyUContentSearch :files="files" :navigation="navigation" shortcut="meta_k" /></ClientOnly>
  <ClientOnly><LazyUContentSearch /><Chart /></ClientOnly>
</template>`,
    },
  });
  expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([3]);
});

test("Rule-34/App app/layouts/default.vue:90 mounts a dialog manager with no in-flow root", async () => {
  const result = await runRuleFixture({
    rule: requireClientOnlyFallback,
    framework: "nuxt",
    dependencies: { "nuxt-headlessui": "^1.2.2" },
    files: {
      "nuxt.config.ts":
        "export default defineNuxtConfig({ components: [{ path: '~/components', pathPrefix: false }] })",
      "app/layouts/default.vue": `<template>
  <ClientOnly><LazyClientToaster v-if="shouldRenderToaster" /><LazyDialogManager /></ClientOnly>
</template>`,
      "app/components/layout/DialogManager.vue": `<template>
  <HeadlessTransitionRoot :show="dialog != undefined && isDialogReady" as="template">
    <HeadlessDialog as="div" @close="closeCurrentDialog" />
  </HeadlessTransitionRoot>
</template>`,
    },
  });
  expect(result.diagnostics).toEqual([]);
});

test("yeonjulee1005/dewdew_v5 app/app.vue:174 mounts renderless Vercel SDKs", async () => {
  const result = await runRuleFixture({
    rule: requireClientOnlyFallback,
    framework: "nuxt",
    files: {
      "app/app.vue": `<script setup>
import { Analytics } from '@vercel/analytics/vue'
import { SpeedInsights as Insights } from '@vercel/speed-insights/vue'
</script>
<template>
  <ClientOnly><Analytics :debug="!isVercelProduction" /><Insights :debug="!isVercelProduction" /></ClientOnly>
</template>`,
      "app/pages/index.vue": "<template><ClientOnly><Analytics /></ClientOnly></template>",
    },
  });
  expect(result.diagnostics.map(({ file }) => file.split("/").at(-1))).toEqual(["index.vue"]);
});

test("chaotic-art/app app/components/drop/GenerativeDrop.vue:131 is already inside ClientOnly", async () => {
  const panel = "app/components/drop/GenerativeDrop.vue";
  const result = await runRuleFixture({
    rule: requireClientOnlyFallback,
    framework: "nuxt",
    files: {
      "nuxt.config.ts":
        "export default defineNuxtConfig({ components: { dirs: [{ path: '~/components', pathPrefix: false }] } })",
      ".nuxt/doctor.manifest.json": registration({ GenerativeDrop: panel }),
      [panel]: "<template><ClientOnly><div><DropPreviewItem /></div></ClientOnly></template>",
      "app/pages/[chain]/drops/[slug].vue":
        "<template><ClientOnly><GenerativeDrop /></ClientOnly></template>",
    },
  });
  expect(result.diagnostics.map(({ file }) => file.split("/").at(-1))).toEqual(["[slug].vue"]);
});

test("wolfstar-project/wolfstar.rocks app/layouts/default.vue:29 renders a fixed prompt through a slot", async () => {
  const result = await runRuleFixture({
    rule: requireClientOnlyFallback,
    framework: "nuxt",
    files: {
      "app/components/DeferredMount.client.vue": '<template><slot v-if="ready" /></template>',
      "app/layouts/default.vue": `<template>
  <ClientOnly><DeferredMount><div style="position: fixed; bottom: 1rem; left: 1rem"><LazySkewPrompt /></div></DeferredMount></ClientOnly>
  <ClientOnly><div class="fixed md:static"><LazySkewPrompt /></div></ClientOnly>
</template>`,
    },
  });
  expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([3]);
});

test("accepts a full-size iframe in a parent with a definite inline height", async () => {
  expect(
    await reported(
      `<div style="height: 20rem">
    <ClientOnly><iframe :src="url" width="100%" height="100%" /></ClientOnly>
  </div>`,
      "app/pages/playground.vue",
    ),
  ).toEqual([]);
});

test.each(["disabled", ':disabled="isNarrow"', ':disabled="false"', ""])(
  "checks the content of a Teleport that can render inline (%s)",
  async (disabled) => {
    const result = await runRuleFixture({
      rule: requireClientOnlyFallback,
      framework: "nuxt",
      files: {
        "app/app.vue": `<template><ClientOnly><ResponsivePanel /></ClientOnly></template>`,
        "app/components/ResponsivePanel.vue": `<template><Teleport to="body" ${disabled}><div>Panel</div></Teleport></template>`,
      },
    });
    expect(result.diagnostics).toHaveLength(disabled && !disabled.includes("false") ? 1 : 0);
  },
);

test.each([
  '<ClientOnly><div class="fixed">Panel</div></ClientOnly>',
  '<ClientOnly style="position: static"><div class="fixed">Panel</div></ClientOnly>',
  '<ClientOnly style="position: static"><div style="position: fixed">Panel</div></ClientOnly>',
  '<div class="h-80"><ClientOnly><iframe width="100%" height="100%" /></ClientOnly></div>',
  '<div style="height: 0px"><ClientOnly><iframe width="100%" height="100%" /></ClientOnly></div>',
  '<div class="h-80" style="height: auto"><ClientOnly><iframe width="100%" height="100%" /></ClientOnly></div>',
  '<div style="height: 20rem; height: auto"><ClientOnly><iframe width="100%" height="100%" /></ClientOnly></div>',
])("keeps reporting when layout is unknown or overridden: %s", async (template) => {
  expect(await reported(template)).toHaveLength(1);
});

test("does not trust positioning overridden at a component call", async () => {
  const result = await runRuleFixture({
    rule: requireClientOnlyFallback,
    framework: "nuxt",
    files: {
      "app/app.vue": `<template>
  <ClientOnly><PositionedPanel /></ClientOnly>
  <ClientOnly><PositionedPanel style="position: static" /></ClientOnly>
</template>`,
      "app/components/PositionedPanel.vue":
        '<template><div style="position: fixed">Panel</div></template>',
    },
  });
  expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([3]);
});

test("resolves the Vercel SDK exemption through Vue's setup bindings", async () => {
  const result = await runRuleFixture({
    rule: requireClientOnlyFallback,
    framework: "nuxt",
    files: {
      "app/app.vue": `<script setup>
import { Analytics } from '@vercel/analytics/vue'
import { SpeedInsights as insights } from '@vercel/speed-insights/vue'
import RevenueChart from './components/RevenueChart.vue'
const analytics = RevenueChart
</script>
<template>
  <ClientOnly><analytics /></ClientOnly>
  <ClientOnly><Analytics /><insights /></ClientOnly>
</template>`,
      "app/components/RevenueChart.vue": "<template><div>Revenue</div></template>",
    },
  });
  expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([8]);
});

test.each([
  ["Report_Panel.vue", "ReportPanel", undefined],
  ["reports/index.vue", "Ui", "components: [{ path: '~/components/reports', prefix: 'Ui' }]"],
  ["ReportPanel.vue", "Dashboard", "modules: ['~/modules/dashboard']"],
])(
  "keeps the inner diagnostic for unresolved registration of %s as %s",
  async (file, tag, config) => {
    const panel = `app/components/${file}`;
    const result = await runRuleFixture({
      rule: requireClientOnlyFallback,
      framework: "nuxt",
      files: {
        [panel]: "<template><ClientOnly><div>Chart</div></ClientOnly></template>",
        "app/app.vue": `<script setup>
import ImportedPanel from './components/${file}'
</script>
<template>
  <${tag} />
  <ClientOnly><ImportedPanel /></ClientOnly>
</template>`,
        ...(config ? { "nuxt.config.ts": `export default defineNuxtConfig({ ${config} })` } : {}),
        ...(tag === "Dashboard"
          ? {
              "modules/dashboard.ts": `import { addComponent, defineNuxtModule } from '@nuxt/kit'
export default defineNuxtModule({ setup(_, nuxt) {
  addComponent({ name: 'Dashboard', filePath: nuxt.options.srcDir + '/components/ReportPanel.vue' })
} })`,
            }
          : {}),
      },
    });
    expect(result.diagnostics.some(({ file }) => file.endsWith(panel))).toBe(true);
  },
);

test.each([
  ["<NuxtPage />", "ReportPanel", false],
  ['<NuxtLink to="/">Home</NuxtLink>', "Link", false],
  ["<SiteHeader />", "ReportPanel", true],
])(
  "ignores unrelated SSR mounts with current registration: %s",
  async (sibling, name, autoScan) => {
    const panel = `app/components/${name}.vue`;
    const header = "app/components/SiteHeader.vue";
    const result = await runRuleFixture({
      rule: requireClientOnlyFallback,
      framework: "nuxt",
      files: {
        ".nuxt/doctor.manifest.json": registration(autoScan ? { SiteHeader: header } : {}),
        [panel]: "<template><ClientOnly><div>Chart</div></ClientOnly></template>",
        "app/app.vue": `<script setup>
import ImportedPanel from './components/${name}.vue'
</script>
<template>
  ${sibling}
  <ClientOnly><ImportedPanel /></ClientOnly>
</template>`,
        ...(autoScan
          ? { [header]: "<template><header>Home</header></template>" }
          : { "nuxt.config.ts": "export default defineNuxtConfig({ components: false })" }),
      },
    });
    expect(result.diagnostics.map(({ file }) => file)).toHaveLength(1);
    expect(result.diagnostics[0]?.file).toMatch(/app\/app\.vue$/);
  },
);

test.each(["current", "stale", "server-mount"])(
  "uses %s registration evidence for a module-registered alias",
  async (kind) => {
    const panel = "app/components/ReportPanel.vue";
    const result = await runRuleFixture({
      rule: requireClientOnlyFallback,
      framework: "nuxt",
      files: {
        [panel]: "<template><ClientOnly><div>Chart</div></ClientOnly></template>",
        ".nuxt/doctor.manifest.json": registration(
          { Dashboard: panel },
          kind === "stale" ? [panel, "app/components/Removed.vue"] : [panel],
        ),
        "app/app.vue": `<template>
  ${kind === "server-mount" ? "<Dashboard />" : "<NuxtPage />"}
  <ClientOnly><Dashboard /></ClientOnly>
</template>`,
      },
    });
    expect(result.diagnostics.some(({ file }) => file.endsWith(panel))).toBe(kind !== "current");
  },
);

test.each(["prefixed", "dynamic", "client-only-dynamic"])(
  "keeps the inner diagnostic only if the alternate %s mount may render on the server",
  async (kind) => {
    const panel = "app/components/ReportPanel.vue";
    const isPrefixed = kind === "prefixed";
    const alternate = '<component :is="resolvedPanel" />';
    const result = await runRuleFixture({
      rule: requireClientOnlyFallback,
      framework: "nuxt",
      files: {
        [panel]: "<template><ClientOnly><div>Chart</div></ClientOnly></template>",
        "app/app.vue": `<script setup>
import ReportPanel from './components/ReportPanel.vue'
${isPrefixed ? "" : "const resolvedPanel = resolveComponent('ReportPanel')"}
</script>
<template>
  <ClientOnly><ReportPanel /></ClientOnly>
  ${isPrefixed ? "<UiReportPanel />" : kind === "dynamic" ? alternate : `<ClientOnly>${alternate}</ClientOnly>`}
</template>`,
        ...(isPrefixed
          ? {
              "nuxt.config.ts":
                "export default { components: [{ path: '~/components', prefix: 'Ui' }] }",
            }
          : {
              ".nuxt/doctor.manifest.json": registration({ ReportPanel: panel }),
            }),
      },
    });
    expect(result.diagnostics.some(({ file }) => file.endsWith(panel))).toBe(
      kind !== "client-only-dynamic",
    );
  },
);
