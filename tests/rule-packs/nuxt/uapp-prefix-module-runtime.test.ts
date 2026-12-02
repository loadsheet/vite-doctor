import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { requireUAppRoot } from "../../../src/rule-packs/nuxt/rules/nuxt-ui.ts";

const contactForm = `<script setup lang="ts">
const toast = useToast()
</script>
<template><form /></template>`;

async function diagnostics(files: Record<string, string>) {
  const result = await runRuleFixture({ rule: requireUAppRoot, framework: "nuxt", files });
  return result.diagnostics;
}

async function codes(files: Record<string, string>) {
  return (await diagnostics(files)).map((d) => d.code);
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

test("uses the workspace app's prefix, not the Doctor Run root's prefix", async () => {
  expect(
    await codes({
      "pnpm-workspace.yaml": "packages: ['apps/*']",
      "nuxt.config.ts": "export default defineNuxtConfig({ ui: { prefix: 'Root' } })",
      "apps/shop/package.json": JSON.stringify({ dependencies: { nuxt: "^4.0.0" } }),
      "apps/shop/nuxt.config.ts": "export default defineNuxtConfig({ ui: { prefix: 'U' } })",
      "apps/shop/app/app.vue": "<template><UApp><NuxtPage /></UApp></template>",
      "apps/shop/app/components/ContactForm.vue": contactForm,
    }),
  ).toEqual([]);
});

test.each([
  ["a layer", "extends: './base', ui: { fonts: false }", "DdApp"],
  ["inline options", "ui: { prefix: 'U' }, modules: [['@nuxt/ui', { prefix: 'Dd' }]]", "DdApp"],
  ["an unresolved layer", "extends: 'uninstalled-theme', ui: { prefix: 'U' }", "DdApp"],
  ["a dynamic module list", "modules: getModules()", "DdApp"],
  ["an environment override", "$production: { ui: { prefix: 'Dd' } }", "DdApp"],
  ["a hyphenated prefix", "ui: { prefix: 'my-brand' }", "MyBrandApp"],
  ["an acronym prefix", "ui: { prefix: 'DDKit' }", "dd-kit-app"],
  ["an empty prefix", "ui: { prefix: '' }", "App"],
  ["a prefix that repeats the component name", "ui: { prefix: 'MyApp' }", "MyApp"],
])("accepts the provider from %s", async (_name, config, tag) => {
  expect(
    await codes({
      "nuxt.config.ts": `export default defineNuxtConfig({ ${config} })`,
      "base/nuxt.config.ts": "export default defineNuxtConfig({ ui: { prefix: 'Dd' } })",
      "app/app.vue": `<template><${tag}><NuxtPage /></${tag}></template>`,
      "app/components/ContactForm.vue": contactForm,
    }),
  ).toEqual([]);
});

test("suggests the registered provider when the app has the wrong one", async () => {
  expect(
    await diagnostics({
      "nuxt.config.ts": "export default defineNuxtConfig({ ui: { prefix: 'my-brand' } })",
      "app/app.vue": "<template><UApp><NuxtPage /></UApp></template>",
      "app/components/ContactForm.vue": contactForm,
    }),
  ).toMatchObject([{ code: "NUXT0015", suggestion: expect.stringContaining("<MyBrandApp>") }]);
});

test("reports a missing provider without suggesting a tag when the prefix is unknown", async () => {
  const result = await diagnostics({
    "nuxt.config.ts": "export default defineNuxtConfig({ ui: getUiOptions() })",
    "app/app.vue": "<template><NuxtPage /></template>",
    "app/components/ContactForm.vue": contactForm,
  });
  expect(result.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0015"]);
  expect(result[0]?.suggestion).toContain("using the configured prefix");
});

test("reports when a component registered by an app-local module needs a provider", async () => {
  expect(
    await codes({
      "app/app.vue": "<template><NuxtPage /></template>",
      "app/pages/index.vue": "<template><ContactForm /></template>",
      "modules/feature/index.ts": `import { addComponent, createResolver, defineNuxtModule } from '@nuxt/kit'
export default defineNuxtModule({
  setup() {
    addComponent({ name: 'ContactForm', filePath: createResolver(import.meta.url).resolve('./runtime/ContactForm.vue') })
  },
})`,
      "modules/feature/runtime/ContactForm.vue": contactForm,
    }),
  ).toEqual(["NUXT0015"]);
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
