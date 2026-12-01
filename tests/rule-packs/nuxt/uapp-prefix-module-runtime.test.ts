import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { requireUAppRoot } from "../../../src/rule-packs/nuxt/rules/nuxt-ui.ts";

const contactForm = `<script setup lang="ts">
const toast = useToast()
</script>
<template><form /></template>`;

async function codes(files: Record<string, string>) {
  const result = await runRuleFixture({ rule: requireUAppRoot, framework: "nuxt", files });
  return result.diagnostics.map((d) => d.code);
}

test("yeonjulee1005/dewdew_v5 app/components/dynamic/card/ContactForm.client.vue:8 accepts the prefixed DdApp root", async () => {
  expect(
    await codes({
      "nuxt.config.ts": "export default defineNuxtConfig({ ui: { fonts: false, prefix: 'Dd' } })",
      "app/app.vue": `<template><DdApp :toaster="appConfig.toaster"><NuxtPage /></DdApp></template>`,
      "app/components/dynamic/card/ContactForm.client.vue": contactForm,
    }),
  ).toEqual([]);
});

test.each([
  ["no prefix", "export default defineNuxtConfig({})", "DdApp"],
  ["the default prefix", "export default defineNuxtConfig({ ui: { prefix: 'Dd' } })", "UApp"],
])("still reports a shell with %s", async (_name, config, tag) => {
  expect(
    await codes({
      "nuxt.config.ts": config,
      "app/app.vue": `<template><${tag}><NuxtPage /></${tag}></template>`,
      "app/components/ContactForm.vue": contactForm,
    }),
  ).toEqual(["NUXT0015"]);
});

test("accepts the kebab-case prefixed root", async () => {
  expect(
    await codes({
      "nuxt.config.ts": "export default defineNuxtConfig({ ui: { prefix: 'Dd' } })",
      "app/app.vue": "<template><dd-app><NuxtPage /></dd-app></template>",
      "app/components/ContactForm.vue": contactForm,
    }),
  ).toEqual([]);
});

test("sfxcode/nuxt-ui-formkit src/runtime/composables/useFormKitOverlay.ts:44 skips a module's runtime composable", async () => {
  expect(
    await codes({
      "package.json": JSON.stringify({
        name: "nuxt-ui-formkit",
        type: "module",
        exports: { ".": { import: "./dist/module.mjs" } },
        dependencies: { "@nuxt/kit": "^4.0.0" },
      }),
      "src/module.ts": `import { defineNuxtModule, addImportsDir, createResolver } from '@nuxt/kit'
export default defineNuxtModule({
  setup() {
    const resolver = createResolver(import.meta.url)
    addImportsDir(resolver.resolve('./runtime/composables'))
  },
})`,
      "src/runtime/composables/useFormKitOverlay.ts": `export function useFormKitOverlay() {
  const overlay = useOverlay()
  return overlay
}`,
    }),
  ).toEqual([]);
});
