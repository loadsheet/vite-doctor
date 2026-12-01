import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture, runRuleFixture } from "../../../src/core/testkit.ts";
import nuxtRulePack, {
  requireClientOnlyFallback,
} from "../../../src/rule-packs/nuxt/rules/nuxt/index.ts";
import { getRuleDocuments, rulesCollectionSource } from "../../../docs/rules/source.ts";

const ruleId = "nuxt/hydration/require-clientonly-fallback";
const project = createProjectFixture({ framework: "nuxt", files: { "app/.gitkeep": "" } });
afterAll(() => project.dispose());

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
  const result = await runRuleFixture({
    rule: requireClientOnlyFallback,
    framework: "nuxt",
    files: {
      "nuxt.config.ts":
        "export default defineNuxtConfig({ components: { dirs: [{ path: '~/components', pathPrefix: false }] } })",
      "app/components/drop/GenerativeDrop.vue":
        "<template><ClientOnly><div><DropPreviewItem /></div></ClientOnly></template>",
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
  <ClientOnly><DeferredMount><div class="fixed bottom-4 left-4"><LazySkewPrompt /></div></DeferredMount></ClientOnly>
  <ClientOnly><div class="fixed md:static"><LazySkewPrompt /></div></ClientOnly>
</template>`,
    },
  });
  expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([3]);
});

test("Mokkapps/nuxt-email-renderer docs/app/pages/playground.vue:19 gives the iframe server-rendered space", async () => {
  expect(
    await reported(
      `<div class="h-[calc(100vh-var(--ui-header-height))]">
    <ClientOnly><iframe :src="url" width="100%" height="100%" /></ClientOnly>
  </div>`,
      "app/pages/playground.vue",
    ),
  ).toEqual([]);
});
