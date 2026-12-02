import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { noAutoImportCollision } from "../../../src/rule-packs/nuxt/rules/nuxt/no-auto-import-collision.ts";
import { vueUseRulePack } from "../../../src/rule-packs/nuxt/rules/vueuse.ts";

test("directus/docs modules/assistant/runtime/composables/useAssistantHistory.ts:2 uses an explicit binding", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    dependencies: { "@vueuse/core": "14.4.0", "@vueuse/nuxt": "14.4.0" },
    rules: [noAutoImportCollision],
    extensions: [{ name: "fixture/vueuse", rulePacks: [vueUseRulePack] }],
    files: {
      "nuxt.config.ts":
        "export default defineNuxtConfig({ modules: ['@vueuse/nuxt', '~~/modules/assistant'] })",
      "modules/assistant/index.ts": `import { addImports, createResolver, defineNuxtModule } from '@nuxt/kit'
export default defineNuxtModule({
  meta: { name: 'assistant' },
  setup() {
    const { resolve } = createResolver(import.meta.url)
    addImports([{ name: 'useAssistantHistory', from: resolve('./runtime/composables/useAssistantHistory') }])
  },
})`,
      "modules/assistant/runtime/composables/useAssistantHistory.ts": `import { useStorage } from '@vueuse/core'
export const useAssistantHistory = () => useStorage('assistant-history', [])`,
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2100-01-01T00:00:00.000Z",
        nuxtVersion: "4.5.1",
        vueVersion: "3.5.0",
        rootDir: "/project",
        srcDir: "app",
        appDir: "app",
        buildDir: ".nuxt",
        components: [],
        layers: [],
        aliases: {},
        routeRules: {},
        autoImportEnabled: true,
        autoImports: [
          { name: "useFetch", from: "#app/composables/fetch", kind: "nuxt" },
          { name: "useFetch", from: "@vueuse/core", kind: "module" },
        ],
      }),
    },
  });
  expect(diagnostics.filter(({ code }) => code === "NUXT0064")).toEqual([]);
  expect(diagnostics.filter(({ code }) => code === "NUXT0034")).toHaveLength(1);
});
