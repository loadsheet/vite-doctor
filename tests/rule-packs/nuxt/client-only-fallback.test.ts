import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, test, vi } from "vite-plus/test";
import { nuxtAppInputSignature } from "../../../src/core/internal/nuxt-app-inputs.ts";
import { captureClientOnlyRouteInputs } from "../../../src/core/internal/nuxt-route-inputs.ts";
import { sha256 } from "../../../src/core/internal/utils.ts";
import { runViteDoctor } from "../../../src/doctor.ts";
import { withFixture, writeFileManifest } from "./nuxt-modern-rules-fixture.ts";
import {
  createProjectFixture,
  runProjectFixture,
  runRuleFixture,
} from "../../../src/core/testkit.ts";
import nuxtRulePack, {
  requireClientOnlyFallback,
} from "../../../src/rule-packs/nuxt/rules/nuxt/index.ts";
import { noUnpassedProps } from "../../../src/rule-packs/vue/rules/vue/no-unpassed-props.ts";
import { getRuleDocuments, rulesCollectionSource } from "../../../docs/rules/source.ts";

const ruleId = "nuxt/hydration/require-clientonly-fallback";
const project = createProjectFixture({ framework: "nuxt", files: { "app/.gitkeep": "" } });
afterAll(() => project.dispose());

const moduleInputs = {
  directories: ["modules", "app/modules"].map((directory) => ({ directory, patterns: ["**/*"] })),
  files: [],
  ignore: { patterns: [], roots: [] },
};

function registration(
  components: Record<string, string>,
  mode = "all",
  root?: string,
  global = false,
) {
  return {
    generatedAt: new Date(Date.now() + 10_000).toISOString(),
    appDir: "app",
    appRegistrationIgnore: { patterns: [], layerRoots: ["."], fileHash: null },
    appRegistration: {
      components: {
        directories: [],
        files: Object.values(components),
        moduleInputs: {
          ...moduleInputs,
          signature: root ? nuxtAppInputSignature(root, moduleInputs) : sha256("[]"),
        },
      },
    },
    resolvedComponents: Object.entries(components).map(([name, file]) => ({
      name,
      file,
      mode,
      global,
    })),
  };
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

async function generativeDrop(files: Record<string, string>) {
  const panel = "app/components/drop/GenerativeDrop.vue";
  const result = await runRuleFixture({
    rule: requireClientOnlyFallback,
    framework: "nuxt",
    files: {
      "nuxt.config.ts":
        "export default defineNuxtConfig({ components: { dirs: [{ path: '~/components', pathPrefix: false }] } })",
      ".nuxt/doctor.manifest.json": JSON.stringify({
        ...registration({ GenerativeDrop: panel }),
        resolvedComponents: [
          { name: "GenerativeDrop", file: panel, mode: "all" },
          { name: "DropShell", file: "app/components/drop/DropShell.client.vue", mode: "client" },
        ],
      }),
      [panel]: "<template><ClientOnly><div><DropPreviewItem /></div></ClientOnly></template>",
      "app/pages/[chain]/drops/[slug].vue":
        "<template><ClientOnly><GenerativeDrop /></ClientOnly></template>",
      ...files,
    },
  });
  return result.diagnostics
    .map(({ file }) => file.split("/").at(-1)!)
    .sort((left, right) => left.localeCompare(right));
}

test("chaotic-art/app app/components/drop/GenerativeDrop.vue:131 only renders inside ClientOnly", async () => {
  expect(await generativeDrop({})).toEqual(["[slug].vue"]);
});

test("skips ClientOnly in a component that only a .client component mounts", async () => {
  expect(
    await generativeDrop({
      "app/components/drop/DropShell.client.vue": "<template><GenerativeDrop /></template>",
      "app/pages/drops.vue": "<template><DropShell /></template>",
    }),
  ).toEqual(["[slug].vue"]);
});

test.each([
  [
    "a mount outside ClientOnly",
    { "app/pages/index.vue": "<template><GenerativeDrop /></template>" },
  ],
  [
    "an import Doctor cannot follow to a mount",
    {
      "app/utils/drops.ts":
        "import GenerativeDrop from '../components/drop/GenerativeDrop.vue'\nexport const drops = { GenerativeDrop }",
    },
  ],
  ["no known mount", { "app/pages/[chain]/drops/[slug].vue": "<template><div /></template>" }],
  ["no current component registry", { ".nuxt/doctor.manifest.json": "{}" }],
])("keeps the inner ClientOnly diagnostic with %s", async (_, files) => {
  expect(await generativeDrop(files)).toContain("GenerativeDrop.vue");
});

test("only skips nested wrappers in the same template's client-only slot", async () => {
  const diagnostics = await reported(`<ClientOnly>
    <ClientOnly><div>Client chart</div></ClientOnly>
    <template #fallback>
      <ClientOnly><div>Fallback chart</div></ClientOnly>
    </template>
  </ClientOnly>`);
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([5]);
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
  ["prefixed", true],
  ["dynamic", true],
  ["client-only-dynamic", false],
])(
  "the alternate %s mount decides whether the inner diagnostic stays",
  async (kind, reportsPanel) => {
    const panel = "app/components/ReportPanel.vue";
    const isPrefixed = kind === "prefixed";
    const alternate = '<component :is="ReportPanel" />';
    const result = await runRuleFixture({
      rule: requireClientOnlyFallback,
      framework: "nuxt",
      files: {
        [panel]: "<template><ClientOnly><div>Chart</div></ClientOnly></template>",
        "app/app.vue": `<script setup>
import ReportPanel from './components/ReportPanel.vue'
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
              ".nuxt/doctor.manifest.json": JSON.stringify(registration({ ReportPanel: panel })),
            }),
      },
    });
    expect(result.diagnostics.some(({ file }) => file.endsWith(panel))).toBe(reportsPanel);
    expect(result.diagnostics.some(({ file }) => file.endsWith("app/app.vue"))).toBe(true);
  },
);

test.each([
  ["registry import", "import { ReportPanel as Panel } from '#components'", "Panel", false],
  [
    "global lookup",
    "import { resolveComponent as lookup } from 'vue'",
    "lookup('ReportPanel')",
    true,
  ],
  [
    "Nuxt lookup",
    "import { resolveComponent } from 'vue'",
    "resolveComponent('ReportPanel')",
    false,
  ],
])("keeps the inner diagnostic for a script-side %s", async (_, imports, component, global) => {
  const panel = "app/components/ReportPanel.vue";
  const manifest = registration({ ReportPanel: panel }, "all", undefined, global);
  const result = await runRuleFixture({
    rule: requireClientOnlyFallback,
    framework: "nuxt",
    files: {
      [panel]: "<template><ClientOnly><div>Chart</div></ClientOnly></template>",
      ".nuxt/doctor.manifest.json": JSON.stringify(manifest),
      "app/app.vue": "<template><ClientOnly><ReportPanel /></ClientOnly><NuxtPage /></template>",
      "app/pages/index.vue": `<script>
import { h } from 'vue'
${imports}
export default { render() { return h(${component}) } }
</script>`,
    },
  });
  expect(result.diagnostics.some(({ file }) => file.endsWith(panel))).toBe(true);
});

test("still suppresses the inner diagnostic for a template-only registry import", async () => {
  const panel = "app/components/ReportPanel.vue";
  const result = await runRuleFixture({
    rule: requireClientOnlyFallback,
    framework: "nuxt",
    files: {
      [panel]: "<template><ClientOnly><div>Chart</div></ClientOnly></template>",
      ".nuxt/doctor.manifest.json": JSON.stringify(registration({ ReportPanel: panel })),
      "app/app.vue": `<script setup>
import { ReportPanel as Panel } from '#components'
</script>
<template><ClientOnly><Panel /></ClientOnly></template>`,
    },
  });
  expect(result.diagnostics.some(({ file }) => file.endsWith(panel))).toBe(false);
  expect(result.diagnostics.some(({ file }) => file.endsWith("app/app.vue"))).toBe(true);
});

test.each([false, true])(
  "keeps browser callers separate from server placeholders (lookup: %s)",
  async (lookup) => {
    const panel = "app/components/ReportPanel.vue";
    const manifest = registration({ ReportPanel: panel }, "client");
    manifest.resolvedComponents.push({
      name: "ReportPanel",
      file: "node_modules/nuxt/dist/app/components/server-placeholder.js",
      mode: "all",
      global: false,
    });
    const result = await runProjectFixture({
      rules: [requireClientOnlyFallback, noUnpassedProps],
      framework: "nuxt",
      files: {
        [panel]: `<script setup lang="ts">defineProps<{ label?: string }>()</script>
<template><ClientOnly><div>{{ label }}</div></ClientOnly></template>`,
        ".nuxt/doctor.manifest.json": JSON.stringify(manifest),
        "app/app.vue": "<template><ClientOnly><ReportPanel /></ClientOnly><NuxtPage /></template>",
        ...(lookup && {
          "app/pages/index.vue": `<script>
import { h, resolveComponent } from 'vue'
export default { render() { return h(resolveComponent('ReportPanel'), { label: 'live' }) } }
</script>`,
        }),
      },
    });
    expect(
      result.diagnostics
        .filter(({ code }) => code === "NUXT0086")
        .map(({ file }) => file.split("/").at(-1)),
    ).toEqual(["app.vue"]);
    expect(result.diagnostics.filter(({ code }) => code === "VUE0039")).toHaveLength(
      lookup ? 0 : 1,
    );
  },
);

test.each([
  ["export { Other as Panel, type Clock } from '#components'", false, true],
  ["export type { Clock, Other } from '#components'", false, false],
  ["export * from '#components'", true, true],
  ["export * as registry from '#components'", true, true],
])("tracks only possible runtime component references in %s", async (barrel, clock, other) => {
  const components = { Clock: "app/components/Clock.vue", Other: "app/components/Other.vue" };
  const wrapper = "<template><ClientOnly><div>Chart</div></ClientOnly></template>";
  const result = await runRuleFixture({
    rule: requireClientOnlyFallback,
    framework: "nuxt",
    files: {
      [components.Clock]: wrapper,
      [components.Other]: wrapper,
      ".nuxt/doctor.manifest.json": JSON.stringify(registration(components)),
      "app/app.vue": "<template><ClientOnly><Clock /><Other /></ClientOnly></template>",
      "app/utils/component-barrel.ts": barrel,
    },
  });
  expect(result.diagnostics.some(({ file }) => file.endsWith(components.Clock))).toBe(clock);
  expect(result.diagnostics.some(({ file }) => file.endsWith(components.Other))).toBe(other);
});

test("keeps the inner diagnostic when a prepared client registration becomes stale", async () => {
  const panel = "app/components/ReportPanel.vue";
  const module = "modules/dashboard.ts";
  const registrationCode = (mode: string) => `import { addComponent } from '@nuxt/kit'
export default defineNuxtModule({ setup() {
  addComponent({ name: 'Dashboard', filePath: '~/components/ReportPanel.vue', mode: '${mode}' })
} })`;
  await withFixture(
    {
      [panel]: "<template><ClientOnly><div>Chart</div></ClientOnly></template>",
      [module]: registrationCode("client"),
      "app/app.vue": `<script setup>
import ImportedPanel from './components/ReportPanel.vue'
</script>
<template><Dashboard /><ClientOnly><ImportedPanel /></ClientOnly></template>`,
    },
    {},
    async (root) => {
      const prepare = (mode: string) =>
        writeFileManifest(root, [], registration({ Dashboard: panel }, mode, root));
      const reportsPanel = async () => {
        const { diagnostics } = await runViteDoctor({
          root,
          framework: "nuxt",
          cache: false,
          extends: ["auto", "nuxt/strict"],
          rules: ruleId,
        });
        expect(diagnostics.some(({ file }) => file.endsWith("app/app.vue"))).toBe(true);
        return diagnostics.some(({ file }) => file.endsWith(panel));
      };
      await prepare("client");
      expect(await reportsPanel()).toBe(false);
      writeFileSync(join(root, module), registrationCode("all"));
      expect(await reportsPanel()).toBe(true);
      await prepare("all");
      expect(await reportsPanel()).toBe(true);
    },
  );
});

afterEach(() => vi.unstubAllEnvs());

test.each([
  ["an ssr: false route rule", true],
  ["a page that still renders on the server", false],
])("a component mounted only on %s", async (_, pageIsClientOnly) => {
  const panel = "app/components/ReportPanel.vue";
  const page = "app/pages/admin.vue";
  // A user-level .nuxtrc makes Doctor distrust the route-rule evidence, so hide the real one.
  const home = mkdtempSync(join(tmpdir(), "doctor-home-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  const routeRules = pageIsClientOnly ? { "/admin": { ssr: false } } : {};
  await withFixture(
    {
      "nuxt.config.ts": `export default defineNuxtConfig({ routeRules: ${JSON.stringify(routeRules)} })`,
      [panel]: "<template><ClientOnly><div>Chart</div></ClientOnly></template>",
      [page]: "<template><ReportPanel /></template>",
      "app/app.vue": "<template><NuxtPage /></template>",
    },
    {},
    async (root) => {
      const pages = {
        directories: [{ directory: "app/pages", patterns: ["**/*.vue"] }],
        files: [],
        ignore: { patterns: [], roots: ["."] },
      };
      await writeFileManifest(root, [], {
        ...registration({ ReportPanel: panel }, "all", root),
        pages: [{ path: "/admin", fullPath: "/admin", file: page, parentFile: null }],
        routeRules,
        resolvedRouteRules: routeRules,
        routeRulePageMtimes: {},
        resolvedApp: {
          pagesResolved: true,
          inputs: { pages: { ...pages, signature: nuxtAppInputSignature(root, pages) } },
        },
        clientOnlyRoutePages: pageIsClientOnly ? [page] : [],
        clientOnlyRouteInputs: captureClientOnlyRouteInputs(root, "modules", [".ts"]),
      });
      const result = await runViteDoctor({
        root,
        framework: "nuxt",
        cache: false,
        extends: ["auto", "nuxt/strict"],
        rules: ruleId,
      });
      expect(result.diagnostics.some(({ file }) => file.endsWith(panel))).toBe(!pageIsClientOnly);
    },
  );
});
