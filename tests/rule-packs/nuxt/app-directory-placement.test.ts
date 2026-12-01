import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { preferAppDirectoryPlacement } from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

const app = "<template><NuxtPage /></template>";
const rootPage = { "pages/index.vue": "<template><div /></template>" };

function manifest(extra: object = {}) {
  return JSON.stringify({
    generatedAt: "2100-01-01T00:00:00.000Z",
    appDir: "app",
    srcDir: "app",
    ...extra,
  });
}

async function diagnose(files: Record<string, string>) {
  const { diagnostics } = await runRuleFixture({
    rule: preferAppDirectoryPlacement,
    framework: "nuxt",
    dependencies: { nuxt: "4.5.2" },
    files,
  });
  return diagnostics;
}

test("debs-obrien/debbie.codes components/AppIntro.vue:1 belongs to the explicit root srcDir", async () => {
  expect(
    await diagnose({
      "nuxt.config.ts": "export default defineNuxtConfig({ srcDir: '.' })",
      "components/AppIntro.vue": "<template><p><slot /></p></template>",
      "app/app.vue": app,
    }),
  ).toEqual([]);
});

test("heroheman/rssr plugins/settings.client.ts:1 remains a root app plugin", async () => {
  expect(
    await diagnose({
      "nuxt.config.ts": "export default defineNuxtConfig({ srcDir: '.' })",
      "plugins/settings.client.ts": `export default defineNuxtPlugin(async (nuxtApp) => {
  const settingsStore = useSettingsStore()
  settingsStore.loadFromStorage()
})`,
    }),
  ).toEqual([]);
});

test("noracast/podcastfreaks.com components/a-blank.vue:1 belongs to the configured root", async () => {
  expect(
    await diagnose({
      "nuxt.config.js": "export default defineNuxtConfig({ srcDir: '.' })",
      "components/a-blank.vue":
        '<template><a target="_blank" rel="noopener"><slot /></a></template>',
    }),
  ).toEqual([]);
});

test("matijaoe/website composables/projects.ts:1 cannot move independently of the root app", async () => {
  expect(
    await diagnose({
      "app.vue": app,
      "app/router.options.ts":
        "export default { scrollBehavior: (to, from, savedPosition) => savedPosition }",
      "composables/projects.ts": `import type { CategorySlug, Project } from '~/models'
import { Category } from '~/models'
const categories: Record<CategorySlug, string> = { [Category.projects]: 'Projects' }
const projects: Project[] = []
export const useProjects = () => ({ categories, projects })`,
      "pages/projects/index.vue": `<script setup lang="ts">const { uniqueCategories, getProjectsByCategory } = useProjects()</script><template><div /></template>`,
    }),
  ).toEqual([]);
});

test("the prepared Nuxt source directory takes precedence over the app folder", async () => {
  expect(
    await diagnose({
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2100-01-01T00:00:00.000Z",
        appDir: ".",
        srcDir: ".",
      }),
      "app/app.vue": app,
      "pages/index.vue": "<template><div /></template>",
    }),
  ).toEqual([]);
});

test("reports a root page when app is already the source directory", async () => {
  const diagnostics = await diagnose({
    "app/app.vue": app,
    "pages/index.vue": "<template><div /></template>",
  });
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toMatchObject({
    code: "NUXT0044",
    file: expect.stringMatching(/\/pages\/index\.vue$/),
  });
});

test.each([
  ["extends", "extends: ['./base']", "base"],
  ["theme", "theme: './base'", "base"],
  ["an auto-registered layer", "", "layers/base"],
])("does not infer app/ when %s can supply srcDir", async (_label, option, layer) => {
  expect(
    await diagnose({
      "nuxt.config.ts": `export default defineNuxtConfig({ ${option} })`,
      [`${layer}/nuxt.config.ts`]: "export default defineNuxtConfig({ srcDir: '.' })",
      "app/app.vue": app,
      ...rootPage,
    }),
  ).toEqual([]);
});

test.each([false, true])("skips a custom pages directory (prepared: %s)", async (prepared) => {
  expect(
    await diagnose({
      "nuxt.config.ts":
        "export default defineNuxtConfig({ srcDir: 'app', dir: { pages: '../pages' } })",
      "app/app.vue": app,
      ...rootPage,
      ...(prepared && {
        ".nuxt/doctor.manifest.json": manifest({ pages: [{ file: "pages/index.vue", path: "/" }] }),
      }),
    }),
  ).toEqual([]);
});

test("skips a root page registered by prepared Nuxt", async () => {
  const diagnostics = await diagnose({
    ".nuxt/doctor.manifest.json": manifest({ pages: [{ file: "pages/index.vue", path: "/" }] }),
    "app/app.vue": app,
    ...rootPage,
    "pages/about.vue": rootPage["pages/index.vue"],
  });
  expect(diagnostics.map(({ file }) => file)).toEqual([
    expect.stringMatching(/\/pages\/about\.vue$/),
  ]);
});

test("does not trust an inferred prepared app/ after app.vue is removed", async () => {
  expect(
    await diagnose({
      ".nuxt/doctor.manifest.json": manifest(),
      "app/router.options.ts": "export default {}",
      ...rootPage,
    }),
  ).toEqual([]);
});

test.each<Record<string, string>>([
  { "nuxt.config.ts": "const key = 'srcDir'; export default defineNuxtConfig({ [key]: '.' })" },
  { "nuxt.config.json": '{ "srcDir": "." }' },
  {
    "nuxt.config.js": "export default defineNuxtConfig({ srcDir: '.' })",
    "nuxt.config.ts": "export default defineNuxtConfig({ srcDir: 'app' })",
  },
])("does not assume defaults with ambiguous config %j", async (config) => {
  expect(await diagnose({ ...config, "app/app.vue": app, ...rootPage })).toEqual([]);
});

test("reports a root page with explicit conventional srcDir even without app.vue", async () => {
  const diagnostics = await diagnose({
    "nuxt.config.ts": "export default defineNuxtConfig({ srcDir: 'app' })",
    ".nuxt/doctor.manifest.json": manifest(),
    "app/router.options.ts": "export default {}",
    ...rootPage,
  });
  expect(diagnostics).toHaveLength(1);
});

const modules = "modules: ['@nuxt/content', '@pinia/nuxt', '@nuxtjs/i18n']";

function files(diagnostics: Array<{ file: string }>) {
  return diagnostics.map(({ file }) => file.replace(/^.*?\/(?=(?:components|pages|utils)\/)/, ""));
}

test("reports a root page in an app/ project that lists modules", async () => {
  const diagnostics = await diagnose({
    "nuxt.config.ts": `export default defineNuxtConfig({
  ${modules},
  hooks: { 'nitro:config': (config) => { config.srcDir = 'server' } },
})`,
    ".nuxtrc": 'setups.@nuxt/test-utils="4.1.0"',
    ".nuxtignore": "pages/drafts/**",
    "app/app.vue": app,
    ...rootPage,
  });
  expect(files(diagnostics)).toEqual(["pages/index.vue"]);
});

test.each([
  ["debs-obrien/debbie.codes components/AppIntro.vue:1", "srcDir: '.'", "app/app.vue"],
  ["heroheman/rssr components/Feed.vue:1", "srcDir: '.'", "app.vue"],
])("%s stays silent when the config also lists modules", async (_name, option, appFile) => {
  expect(
    await diagnose({
      "nuxt.config.ts": `export default defineNuxtConfig({ ${option}, ${modules} })`,
      [appFile]: app,
      "components/AppIntro.vue": "<template><p><slot /></p></template>",
    }),
  ).toEqual([]);
});

test("matijaoe/website composables/projects.ts:1 stays silent when the config also lists modules", async () => {
  expect(
    await diagnose({
      "nuxt.config.ts": `export default defineNuxtConfig({ ${modules}, imports: { dirs: ['models'] } })`,
      "app.vue": app,
      "app/router.options.ts": "export default {}",
      "composables/projects.ts": "export const useProjects = () => ({})",
      ...rootPage,
    }),
  ).toEqual([]);
});

test("skips only the directories that config or a local module registers", async () => {
  const diagnostics = await diagnose({
    "nuxt.config.ts": `export default defineNuxtConfig({
  ${modules},
  components: { dirs: ['~~/components'] },
})`,
    "modules/legacy-utils.ts": `import { addImportsDir, createResolver, defineNuxtModule } from '@nuxt/kit'
export default defineNuxtModule({ setup() { addImportsDir(createResolver(import.meta.url).resolve('../utils')) } })`,
    "app/app.vue": app,
    "components/AppHeader.vue": "<template><header /></template>",
    "utils/format.ts": "export const format = (value: number) => value.toFixed(2)",
    ...rootPage,
  });
  expect(files(diagnostics)).toEqual(["pages/index.vue"]);
});

test("reads a local layer and reports when it leaves srcDir alone", async () => {
  const diagnostics = await diagnose({
    "nuxt.config.ts": `export default defineNuxtConfig({ extends: ['./layers/base'], ${modules} })`,
    "layers/base/nuxt.config.ts":
      "export default defineNuxtConfig({ $meta: { name: 'base' }, modules: ['@comark/vue'] })",
    "app/app.vue": app,
    ...rootPage,
  });
  expect(files(diagnostics)).toEqual(["pages/index.vue"]);
});

test("does not assume a remote layer leaves srcDir alone", async () => {
  expect(
    await diagnose({
      "nuxt.config.ts": "export default defineNuxtConfig({ extends: ['github:acme/base'] })",
      "app/app.vue": app,
      ...rootPage,
    }),
  ).toEqual([]);
});

test("nuxt/hackernews utils/api.ts:1 is shared with server routes, so it stays at the root", async () => {
  const diagnostics = await diagnose({
    "nuxt.config.ts": `export default defineNuxtConfig({ ${modules} })`,
    "app/app.vue": app,
    "app/pages/index.vue":
      "<script setup lang=\"ts\">import { validFeeds } from '~~/utils/api'</script><template><p>{{ validFeeds }}</p></template>",
    "server/api/hn/feeds.get.ts":
      "import { validFeeds } from '../../../utils/api'\nexport default defineEventHandler(() => validFeeds)",
    "utils/api.ts": "// Shared between app & server\nexport const validFeeds = ['news', 'newest']",
    "utils/format.ts": "export const format = (value: number) => value.toFixed(2)",
  });
  expect(files(diagnostics)).toEqual(["utils/format.ts"]);
});

test("reads environment overrides instead of giving up on them", async () => {
  const config = (override: string) => ({
    "nuxt.config.ts": `export default defineNuxtConfig({
  ${modules},
  $development: { site: { url: 'http://localhost:3000' } },
  $production: { ${override} },
})`,
    "app/app.vue": app,
    ...rootPage,
  });
  expect(files(await diagnose(config("image: { ipx: { baseURL: '/ipx' } }")))).toEqual([
    "pages/index.vue",
  ]);
  expect(await diagnose(config("srcDir: '.'"))).toEqual([]);
  expect(await diagnose(config("pages: false"))).toEqual([]);
});
