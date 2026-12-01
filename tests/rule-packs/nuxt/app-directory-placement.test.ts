import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { preferAppDirectoryPlacement } from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

const app = "<template><NuxtPage /></template>";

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
