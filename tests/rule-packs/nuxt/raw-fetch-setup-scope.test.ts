import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { runNuxtAppRuleFixture } from "../../rule-fixtures.ts";
import { noRawFetchInSetup } from "../../../src/rule-packs/nuxt/rules/nuxt/no-raw-fetch-in-setup.ts";

const rule = "nuxt/fetch/no-raw-fetch-in-setup";

test.each([
  ["script setup", `<script setup lang="ts">\nconst user = await $fetch('/api/user')\n</script>`],
  [
    "script setup write",
    `<script setup lang="ts">\nawait $fetch('/api/visit', { method: 'POST' })\n</script>`,
  ],
  [
    "setup() method",
    `<script lang="ts">\nexport default defineNuxtComponent({\n  async setup() {\n    const user = await $fetch('/api/user')\n    return { user }\n  },\n})\n</script>`,
  ],
  [
    "setup property",
    `<script lang="ts">\nexport default defineComponent({\n  setup: async () => {\n    const user = await fetch('/api/user')\n    return { user }\n  },\n})\n</script>`,
  ],
  [
    "aliased defineComponent",
    `<script lang="ts">\nimport { defineComponent as component } from 'vue'\nexport default component({\n  async setup() {\n    const user = await $fetch('/api/user')\n    return { user }\n  },\n})\n</script>`,
  ],
  [
    "namespace-qualified defineComponent",
    `<script lang="ts">\nimport * as Vue from 'vue'\nexport default Vue.defineComponent({\n  async setup() {\n    const user = await $fetch('/api/user')\n    return { user }\n  },\n})\n</script>`,
  ],
  [
    "default-exported options object",
    `<script lang="ts">\nexport default {\n  async setup() {\n    const user = await $fetch('/api/user')\n    return { user }\n  },\n}\n</script>`,
  ],
  [
    "setup block inside if",
    `<script setup lang="ts">\nif (true) {\n  const user = await $fetch('/api/user')\n}\n</script>`,
  ],
])("reports raw fetches awaited directly in setup: %s", async (_, source) => {
  const result = await runNuxtAppRuleFixture(noRawFetchInSetup, source);
  expect(result.diagnostics.map((diagnostic) => diagnostic.ruleId)).toEqual([rule]);
});

test.each([
  ["normal script top level", `<script lang="ts">const user = await $fetch('/api/user')</script>`],
  [
    "normal script beside script setup",
    `<script lang="ts">\nconst user = await $fetch('/api/user')\n</script>\n<script setup lang="ts">\nconst title = 'Profile'\n</script>`,
  ],
  [
    "setup property on a non-component object",
    `<script setup lang="ts">\nconst service = {\n  setup: async () => await $fetch('/api/user'),\n}\n</script>`,
  ],
  [
    "setup method under component methods",
    `<script lang="ts">\nexport default defineComponent({\n  methods: {\n    async setup() {\n      await $fetch('/api/user')\n    },\n  },\n})\n</script>`,
  ],
  [
    "named handler",
    `<script setup lang="ts">\nasync function save() {\n  await $fetch('/api/user', { method: 'PATCH' })\n}\n</script>\n<template><button type="button" @click="save">Save</button></template>`,
  ],
  [
    "arrow handler",
    `<script setup lang="ts">\nconst remove = async () => {\n  await $fetch('/api/user', { method: 'DELETE' })\n}\n</script>`,
  ],
  [
    "grid datasource callback",
    `<script setup lang="ts">\nconst datasource = {\n  getRows: async (params) => {\n    params.success(await $fetch('/api/rows'))\n  },\n}\n</script>`,
  ],
  [
    "async data handler",
    `<script setup lang="ts">\nconst { data } = await useAsyncData('user', async () => await $fetch('/api/user'))\n</script>`,
  ],
  [
    "object method",
    `<script setup lang="ts">\nconst actions = {\n  async refresh() {\n    await $fetch('/api/user')\n  },\n}\n</script>`,
  ],
  [
    "method beside setup()",
    `<script lang="ts">\nexport default defineComponent({\n  methods: {\n    async save() {\n      await $fetch('/api/user', { method: 'POST' })\n    },\n  },\n})\n</script>`,
  ],
  [
    "nested function inside setup()",
    `<script lang="ts">\nexport default defineComponent({\n  setup() {\n    const save = async () => await $fetch('/api/user', { method: 'POST' })\n    return { save }\n  },\n})\n</script>`,
  ],
])("ignores raw fetches inside nested functions: %s", async (_, source) => {
  const result = await runNuxtAppRuleFixture(noRawFetchInSetup, source);
  expect(result.diagnostics).toEqual([]);
});

const ogImageTemplate = `<script lang="ts" setup>
import type { NuxterProfile } from '#shared/types'

const props = defineProps<{
  username: string
  period?: string
}>()

const profile = await $fetch<NuxterProfile>(\`/api/nuxters/\${props.username}\`)
</script>

<template>
  <div>{{ profile.name }}</div>
</template>
`;

test("nuxt/nuxt.com app/components/OgImage/Nuxter.takumi.vue:13 renders once to an image with nuxt-og-image", async () => {
  const result = await runRuleFixture({
    rule: noRawFetchInSetup,
    framework: "nuxt",
    dependencies: { "nuxt-og-image": "^6.0.0" },
    files: {
      "nuxt.config.ts": `export default defineNuxtConfig({ modules: ["nuxt-og-image"] })\n`,
      "app/components/OgImage/Nuxter.takumi.vue": ogImageTemplate,
    },
  });
  expect(result.diagnostics).toEqual([]);
});

test("reports an OgImage directory when nuxt-og-image is not installed", async () => {
  const result = await runRuleFixture({
    rule: noRawFetchInSetup,
    framework: "nuxt",
    files: { "app/components/OgImage/Nuxter.takumi.vue": ogImageTemplate },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.ruleId)).toEqual([rule]);
});

test.each([
  ["OgImageTemplate", "nuxt-og-image"],
  ["OgImageCommunity", "nuxt-og-image"],
  ["og-image", "nuxt-og-image"],
  ["OgImage", "@nuxtjs/seo"],
])("skips a template in %s with %s registered", async (directory, module) => {
  const result = await runRuleFixture({
    rule: noRawFetchInSetup,
    framework: "nuxt",
    dependencies: { [module]: "*" },
    files: {
      "nuxt.config.ts": `export default defineNuxtConfig({ modules: ['${module}'] })`,
      [`app/components/${directory}/Example.vue`]: ogImageTemplate,
    },
  });
  expect(result.diagnostics).toEqual([]);
});

const importingPage = `<script setup lang="ts">
import Example from '../components/OgImage/Example.vue'
</script>
<template><Example username="example" /></template>`;

test.each<[string, string[]]>([
  ["satori", []],
  ["browser", []],
  ["takumi", []],
  ["chromium", [rule]],
])("checks the .%s.vue renderer suffix without a manifest", async (suffix, expected) => {
  const result = await runRuleFixture({
    rule: noRawFetchInSetup,
    framework: "nuxt",
    dependencies: { "nuxt-og-image": "6.0.0" },
    files: {
      "nuxt.config.ts": `export default defineNuxtConfig({
        modules: ['nuxt-og-image'], experimental: { componentIslands: false }
      })`,
      [`app/components/OgImage/Example.${suffix}.vue`]: ogImageTemplate,
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.ruleId)).toEqual(expected);
});

test.each<[string, Record<string, string>, string[]]>([
  [
    "with islands disabled in the resolved manifest",
    {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: new Date(Date.now() + 10_000).toISOString(),
        appDir: "app",
        componentIslands: false,
        resolvedComponents: [
          {
            name: "OgImageExample",
            file: "app/components/OgImage/Example.takumi.vue",
            mode: "server",
          },
        ],
      }),
    },
    [rule],
  ],
  [
    "with a direct client import",
    { "app/pages/index.vue": importingPage.replace("Example.vue", "Example.takumi.vue") },
    [rule],
  ],
])("uses effective OG Image island registration %s", async (_, files, expected) => {
  const result = await runRuleFixture({
    rule: noRawFetchInSetup,
    framework: "nuxt",
    dependencies: { "nuxt-og-image": "6.0.0" },
    files: {
      "nuxt.config.ts": `export default defineNuxtConfig({
        modules: ['nuxt-og-image'], experimental: { componentIslands: false }
      })`,
      "app/components/OgImage/Example.takumi.vue": ogImageTemplate,
      ...files,
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.ruleId)).toEqual(expected);
});

test.each([
  ["disabled", `{ modules: ['nuxt-og-image'], ogImage: { enabled: false } }`, importingPage],
  [
    "disabled without an explicit import",
    `{ modules: ['nuxt-og-image'], ogImage: { enabled: false } }`,
  ],
  ["not registered", `{}`],
  ["registered but directly imported", `{ modules: ['nuxt-og-image'] }`, importingPage],
  [
    "with replaced default directories",
    `{ modules: ['nuxt-og-image'], ogImage: { componentDirs: ['Other'] } }`,
  ],
  [
    "with islands disabled",
    `{ modules: ['nuxt-og-image'], experimental: { componentIslands: false } }`,
  ],
  ["with SSR disabled", `{ modules: ['nuxt-og-image'], ssr: false }`],
])("reports an ordinary component with OG Image %s", async (_, config, page = "") => {
  const result = await runRuleFixture({
    rule: noRawFetchInSetup,
    framework: "nuxt",
    dependencies: { "nuxt-og-image": "^6.0.0" },
    files: {
      "nuxt.config.ts": `export default defineNuxtConfig(${config})`,
      "app/components/OgImage/Example.vue": ogImageTemplate,
      ...(page ? { "app/pages/index.vue": page } : {}),
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.ruleId)).toEqual([rule]);
});
