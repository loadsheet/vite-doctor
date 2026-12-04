import { mkdir, symlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "pathe";
import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { runViteDoctor } from "../../../src/doctor.ts";
import { noUnknownClasses } from "../../../src/rule-packs/design-system/index.ts";
import { writeManifest } from "../../../src/rule-packs/nuxt/module.ts";
import { withFixture } from "../nuxt/nuxt-modern-rules-fixture.ts";

const theme = '@import "tailwindcss";\n@theme { --color-background: #fff; }';

const diagnose = (files: Record<string, string>, framework: "vite" | "nuxt" = "nuxt") =>
  runProjectFixture({
    framework,
    dependencies: { tailwindcss: "^4.0.0" },
    rules: [noUnknownClasses],
    files,
  });

test.each(["unused.css", "app.module.css"])(
  "does not count literal selectors in %s",
  async (file) => {
    const { diagnostics } = await diagnose(
      {
        "src/theme.css": theme,
        [`src/${file}`]: ".flex-cols { display: flex }",
        "src/main.ts": file.endsWith(".module.css") ? `import './${file}';` : "",
        "src/App.vue": '<template><div class="flex-cols" /></template>',
      },
      "vite",
    );
    expect(diagnostics.map(({ why }) => why)).toEqual([expect.stringContaining('"flex-cols"')]);
  },
);

test("only DOM receivers provide selector hook evidence", async () => {
  const { diagnostics } = await diagnose(
    {
      "src/theme.css": theme,
      "src/main.ts": `
const router = { matches: (path: string) => path === location.pathname };
router.matches('.flex-cols');
function shadow(document: typeof router) { document.matches('.local-hook'); }
window.document.querySelector('main')?.closest('.dom-hook');
`,
      "src/App.vue": '<template><div class="flex-cols local-hook dom-hook" /></template>',
    },
    "vite",
  );
  expect(diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining('"flex-cols"'),
    expect.stringContaining('"local-hook"'),
  ]);
});

test("reads selector hooks from plain JavaScript files that declare functions with parameters", async () => {
  const { diagnostics } = await diagnose(
    {
      "src/theme.css": theme,
      "src/hooks.mjs": `
function find(selector) { return window.document.querySelector(selector)?.closest('.js-hook'); }
find('main');
`,
      "src/App.vue": '<template><div class="js-hook" /></template>',
    },
    "vite",
  );
  expect(diagnostics).toEqual([]);
});

test.each([
  '"style-fixture/themes/dark.css"',
  "url(style-fixture/themes/dark.css)",
  'url("style-fixture/themes/dark.css")',
])("collects the Vite-selected package stylesheet from @import %s", async (source) => {
  const { diagnostics } = await diagnose(
    {
      "src/theme.css": theme,
      "src/main.ts": "import './styles.css';",
      "src/styles.css": `@import ${source};`,
      "src/App.vue": '<template><div class="selected-theme skipped-theme" /></template>',
      "node_modules/style-fixture/package.json": JSON.stringify({
        exports: { "./themes/*.css": [{ import: "./dist/*.css", style: "./alternate.css" }] },
      }),
      "node_modules/style-fixture/dist/dark.css": ".selected-theme { color: black; }",
      "node_modules/style-fixture/alternate.css": ".skipped-theme { color: white; }",
    },
    "vite",
  );
  expect(diagnostics.map(({ why }) => why)).toEqual([expect.stringContaining('"skipped-theme"')]);
});

test("linkcraftstudio/feedlog app/components/MarkdownEditorShell.vue:220", async () => {
  const { diagnostics } = await diagnose({
    "app/assets/css/tailwind.css": theme,
    "app/assets/css/markdown-editor.css":
      ".fdl-markdown-editor.md-editor.md-editor-dark { --md-bk-color: #000; }",
    "app/components/MarkdownEditorShell.vue": `
<script setup>
import '~/assets/css/markdown-editor.css'
</script>
<template>
  <div class="md-editor fdl-markdown-editor flex-cols" :class="{ 'md-editor-dark': theme === 'dark' }" />
</template>`,
  });
  expect(diagnostics.map(({ why }) => why)).toEqual([expect.stringContaining('"flex-cols"')]);
});

test("aksharahegde/ink app/pages/stories/[slug].vue:4", async () => {
  const { diagnostics } = await diagnose({
    "app/assets/css/main.css": theme,
    "app/assets/css/reading.css": ".book-focus-page { min-height: 100dvh; }",
    "nuxt.config.ts": `import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const currentDir = dirname(fileURLToPath(import.meta.url))
export default defineNuxtConfig({
  css: [join(currentDir, "app/assets/css/reading.css")],
})`,
    "app/pages/stories/[slug].vue": `<template>
  <div :class="isBookMode ? 'book-focus-page' : 'pb-20'" />
</template>`,
  });
  expect(diagnostics).toEqual([]);
});

test("resolves Nuxt stylesheet aliases against the configured source directory", async () => {
  const { diagnostics } = await diagnose({
    "nuxt.config.ts": `export default defineNuxtConfig({
  srcDir: 'frontend/',
  css: ['~/assets/classes.css'],
})`,
    "frontend/assets/theme.css": theme,
    "frontend/assets/classes.css": ".site-banner { display: block }",
    "frontend/assets/extra.css": ".site-footer { display: block }",
    "app/assets/classes.css": ".flex-cols { display: flex }",
    "frontend/app.vue": `<script setup>import '@/assets/extra.css'</script>
<template><div class="site-banner site-footer flex-cols" /></template>`,
  });
  expect(diagnostics.map(({ why }) => why)).toEqual([expect.stringContaining('"flex-cols"')]);
});

test("keeps root and relative Nuxt CSS evidence when the source directory is unknown", async () => {
  const { diagnostics } = await diagnose({
    "nuxt.config.ts": `export default defineNuxtConfig({
  srcDir: process.env.APP_SOURCE,
  css: ['~/assets/classes.css', '~~/assets/banner.css', './assets/footer.css'],
})`,
    "app/assets/theme.css": theme,
    "app/assets/classes.css": ".flex-cols { display: flex }",
    "app/assets/extra.css": ".items-middle { align-items: center }",
    "assets/banner.css": ".site-banner { display: block }",
    "assets/footer.css": ".site-footer { display: block }",
    "assets/header.css": ".site-header { display: block }",
    "app/app.vue": `<script setup>
import '@/assets/extra.css'
import '@@/assets/header.css'
</script>
<template><div class="flex-cols items-middle site-banner site-footer site-header" /></template>`,
  });
  expect(diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining('"flex-cols"'),
    expect.stringContaining('"items-middle"'),
  ]);
});

test("tranxuanthang/lrcget src/components/library/edit-lyrics-v2/SyncedInsertButton.vue:4", async () => {
  const { diagnostics } = await diagnose(
    {
      "src/tailwind.css": theme,
      "src/style.css": ".button-normal { color: inherit; }",
      "src/main.js": "import './style.css'",
      "src/components/library/edit-lyrics-v2/SyncedInsertButton.vue":
        '<template><button class="button-normal absolute left-1/2" /></template>',
    },
    "vite",
  );
  expect(diagnostics).toEqual([]);
});

test("heroheman/rssr components/sidebar/Category.vue:2", async () => {
  const { diagnostics } = await diagnose({
    "assets/css/main.css": theme,
    "docs/custom-css.md": `# Custom CSS - rssr

| Selector | Element |
| --- | --- |
| \`.rssr-sidebar-category\` | A single category block |
| \`.rssr-sidebar-category-header\` | A category's header/toggle row |
`,
    "components/sidebar/Category.vue": `<template>
  <div :class="['rssr-sidebar-category', compact ? 'mb-0' : 'mb-1']">
    <div class="rssr-sidebar-category-header flex items-center justify-between px-0" />
  </div>
</template>`,
  });
  expect(diagnostics).toEqual([]);
});

test("aksharahegde/ink app/components/HeroSection.vue:2", async () => {
  const { diagnostics } = await diagnose({
    "app/assets/css/main.css": theme,
    "nuxt.config.ts": `export default defineNuxtConfig({
  app: { pageTransition: {
    name: 'view-transition',
    onBeforeLeave() {
      const elements = document.querySelectorAll('.view-transition')
      elements.forEach(el => { el.style.viewTransitionName = 'story' })
    },
  } },
})`,
    "app/components/HeroSection.vue":
      '<template><section class="view-transition" aria-label="Masthead" /></template>',
  });
  expect(diagnostics).toEqual([]);
});

test("wolfstar-project/wolfstar.rocks app/components/mana/HeaderBar.vue:27", async () => {
  const { diagnostics } = await diagnose({
    "app/assets/css/main.css": theme,
    "app/assets/css/mana.css": '@import "discord-mana-ui/blocks/layered.css";',
    "app/layouts/dashboard.vue": '<script setup>import "~/assets/css/mana.css";</script>',
    "app/components/mana/HeaderBar.vue": `<template>
  <div v-if="$slots.trailing" class="mana-header-bar-trailing"><slot name="trailing" /></div>
</template>`,
    "node_modules/discord-mana-ui/package.json": JSON.stringify({
      exports: { "./blocks/layered.css": "./dist/css/layered/blocks.css" },
    }),
    "node_modules/discord-mana-ui/dist/css/layered/blocks.css":
      "@layer mana.blocks { .mana-header-bar-trailing { margin-inline-start: auto; } }",
  });
  expect(diagnostics).toEqual([]);
});

test("coollabsio/coolify-docs src/components/docs/cool-layout.tsx:52", async () => {
  const { diagnostics } = await diagnose(
    {
      "src/styles/app.css": `${theme}
.prose :where(h1, h2):not(:where([class~='not-prose'], [class~='not-prose'] *)) {
  margin-bottom: 0.45em;
}`,
      "src/routes/__root.tsx": 'import "../styles/app.css";',
      "src/components/docs/cool-layout.tsx":
        'export const Link = () => <a className="not-prose flex flex-col gap-2" />;',
    },
    "vite",
  );
  expect(diagnostics).toEqual([]);
});

test("directus/docs app/components/DocsBanner.vue:31", async () => {
  await withFixture(
    {
      "app/assets/css/main.css": theme,
      "app/components/DocsBanner.vue": `<template>
  <a class="flex-grow h-full flex items-center text-background no-underline text-xs leading-xs font-semibold group" />
</template>`,
    },
    { tailwindcss: "^4.0.0" },
    async (root) => {
      await symlink(
        dirname(fileURLToPath(import.meta.resolve("tailwindcss/package.json"))),
        join(root, "node_modules/tailwindcss"),
        "junction",
      );
      const { diagnostics } = await runViteDoctor({
        root,
        extends: "strict",
        rules: noUnknownClasses.meta.id,
        cache: false,
      });
      const leading = diagnostics.find(
        ({ code, why }) => code === "DS0006" && why.includes('"leading-xs"'),
      );
      expect(leading).toMatchObject({ fix: null });
      expect(leading?.suggestion).not.toContain("leading-0");
    },
  );
});

test("hslr-s/sun-panel src/views/home/components/AppIcon/index.vue:38", async () => {
  const { diagnostics } = await diagnose(
    {
      "src/tailwind.css": theme,
      "src/views/home/components/AppIcon/index.vue":
        '<template><div class="app-icon w-full" /></template>',
    },
    "vite",
  );
  expect(diagnostics).toEqual([
    expect.objectContaining({
      code: "DS0006",
      why: expect.stringContaining('Doctor could not resolve "app-icon"'),
      suggestion: expect.stringContaining("intentional hook"),
    }),
  ]);
});

test.each([
  "assets/site.css",
  "../app/assets/site.css",
  "./docs/docs.css",
  "~/assets/site",
  "~/assets/site.css",
])("reads module CSS %s and invalidates it when the module changes", async (entry) => {
  await withFixture(
    {
      "nuxt.config.ts": "export default defineNuxtConfig({ srcDir: 'app' })",
      "app/modules/site.ts": `export default (opts, nuxt) => nuxt.options.css.push(${JSON.stringify(entry)})`,
      ".nuxt/docs/docs.css": '@import "../../app/assets/site.css";',
      "app/assets/site.css": ".docs-content { max-width: 60ch }",
      "app/components/Hero.vue": '<template><div class="docs-content" /></template>',
    },
    { tailwindcss: "^4.0.0" },
    async (root) => {
      const diagnose = async () =>
        (
          await runViteDoctor({
            root,
            extends: "strict",
            rules: noUnknownClasses.meta.id,
            cache: false,
          })
        ).diagnostics;
      expect((await diagnose()).map(({ why }) => why)).toEqual([
        expect.stringContaining('"docs-content"'),
      ]);
      const srcDir = join(root, "app");
      const modulePath = join(srcDir, "modules/site.ts");
      await writeManifest({
        options: {
          rootDir: root,
          srcDir,
          dir: { assets: "assets" },
          alias: { "~": srcDir },
          vite: { resolve: { extensions: [".css"] } },
          css: [entry],
          _installedModules: [{ entryPath: modulePath }],
        },
      });
      expect(await diagnose()).toEqual([]);
      await writeFile(modulePath, "export default () => {}\n");
      expect((await diagnose()).map(({ why }) => why)).toEqual([
        expect.stringContaining('"docs-content"'),
      ]);
    },
  );
});

test.each([
  "slidev talks/keynote.md",
  "slidev --open talks/keynote.md",
  "pnpm exec slidev -o false talks/keynote.md --port=3031",
  "slidev build 'talks/keynote.md' --out dist",
  "slidev build talks/keynote.md -o dist",
  "slidev build talks/keynote.md --download",
  "slidev build -d talks/keynote.md --range 1,4-5,6",
  "slidev --remote=secret talks/keynote.md",
  "slidev export --theme seriph talks/keynote.md",
  'slidev build --out="dist folder" talks/keynote.md talks/workshop/intro.md',
  "slidev export talks/keynote.md talks/workshop/intro.md",
  "slidev export --range 1,4-5,6 talks/keynote.md talks/workshop/intro.md",
  "slidev export talks/keynote.md --range=1,4-5,6 talks/workshop/intro.md",
])("counts Slidev styles from the entrypoint in %s, not an imported chapter", async (script) => {
  const hasWorkshop = script.includes("talks/workshop/intro.md");
  const { diagnostics } = await diagnose(
    {
      "package.json": JSON.stringify({
        dependencies: { "@slidev/cli": "^53.0.0", tailwindcss: "^4.0.0", vite: "^8.0.0" },
        scripts: { slides: script },
      }),
      "slides.md": "# Unused default deck",
      "style.css": ".unused-default {}",
      "talks/keynote.md": "---\nsrc: ./chapters/slides.md\n---\n",
      "talks/styles.css": ".slide-title { font-size: 3rem }",
      "talks/workshop/intro.md": "# Workshop",
      "talks/workshop/style.css": ".workshop-title {}",
      "talks/chapters/slides.md": "# Hello",
      "talks/chapters/style.css": ".chapter-title { font-size: 3rem }",
      "talks/components/Title.vue": `<template><h1 class="slide-title chapter-title unused-default${hasWorkshop ? " workshop-title" : ""}" /></template>`,
    },
    "vite",
  );
  expect(diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining('"chapter-title"'),
    expect.stringContaining('"unused-default"'),
  ]);
});

test.each([
  undefined,
  "slidev format talks/keynote.md",
  "pnpm exec slidev format 'drafts/another deck.md'",
])("preserves build stylesheet evidence with a formatter script (%s)", async (format) => {
  const { diagnostics, project } = await diagnose(
    {
      "package.json": JSON.stringify({
        dependencies: { "@slidev/cli": "^53.0.0", tailwindcss: "^4.0.0", vite: "^8.0.0" },
        scripts: { build: "slidev build talks/keynote.md --download", "slides:format": format },
      }),
      "talks/keynote.md": "# Keynote",
      "talks/style.css": ".keynote-title {}",
      "drafts/another deck.md": "# Draft",
      "drafts/style.css": ".draft-title {}",
      "components/Title.vue":
        '<template><h1 class="keynote-title misspelled-title draft-title" /></template>',
    },
    "vite",
  );
  expect(diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining('"misspelled-title"'),
    expect.stringContaining('"draft-title"'),
  ]);
  expect(project.evidenceGaps ?? []).not.toContainEqual(
    expect.objectContaining({ message: expect.stringContaining("could not confirm the Slidev") }),
  );
});

test.each([undefined, "slidev --open", "slidev --port 3031 --open=false"])(
  "counts styles for Slidev's default entrypoint (%s)",
  async (script) => {
    const { diagnostics } = await diagnose(
      {
        "package.json": JSON.stringify({
          dependencies: { "@slidev/cli": "^53.0.0", tailwindcss: "^4.0.0", vite: "^8.0.0" },
          scripts: { slides: script },
        }),
        "slides.md": "# Hello",
        "styles/index.css": ".slide-title { font-size: 3rem }",
        "components/Title.vue": '<template><h1 class="slide-title" /></template>',
      },
      "vite",
    );
    expect(diagnostics).toEqual([]);
  },
);

test.each([
  "slidev --unknown talks/keynote.md",
  "slidev --open $DECK",
  "slidev talks/keynote.md && echo done",
  "slidev format talks/keynote.md && slidev build $DECK",
  "slidev\necho talks/keynote.md",
  "slidev talks/missing.md",
])("reports an evidence gap instead of unknown classes for %s", async (script) => {
  const { diagnostics, project } = await diagnose(
    {
      "package.json": JSON.stringify({
        dependencies: { "@slidev/cli": "^53.0.0", tailwindcss: "^4.0.0", vite: "^8.0.0" },
        scripts: { slides: script },
      }),
      "slides.md": "# Default",
      "style.css": ".default-title {}",
      "talks/keynote.md": "# Keynote",
      "talks/style.css": ".keynote-title {}",
      "components/Title.vue": '<template><h1 class="default-title keynote-title" /></template>',
    },
    "vite",
  );
  expect(diagnostics).toEqual([]);
  expect(project.evidenceGaps).toContainEqual(
    expect.objectContaining({
      message: expect.stringContaining("could not confirm the Slidev deck entrypoints"),
      files: ["components/Title.vue"],
    }),
  );
});

test("prefers a root-relative CSS import to a filesystem path, with an absolute fallback", async () => {
  await withFixture(
    {
      "app/assets/root.css": "",
      "app/assets/disk.css": ".filesystem-only {}",
      "app/assets/fallback.css": ".absolute-fallback {}",
      "app/components/Hero.vue":
        '<template><div class="project-only filesystem-only absolute-fallback" /></template>',
    },
    { tailwindcss: "^4.0.0" },
    async (root) => {
      const disk = join(root, "app/assets/disk.css");
      const project = join(root, `.${disk}`);
      await mkdir(dirname(project), { recursive: true });
      await writeFile(project, ".project-only {}");
      await writeFile(
        join(root, "app/assets/root.css"),
        `@import ${JSON.stringify(disk)};\n@import ${JSON.stringify(join(root, "app/assets/fallback.css"))};`,
      );
      await writeFile(
        join(root, "nuxt.config.ts"),
        `export default { css: ['~/assets/root.css'] }`,
      );
      const { diagnostics } = await runViteDoctor({
        root,
        extends: "strict",
        rules: noUnknownClasses.meta.id,
        cache: false,
      });
      expect(diagnostics.map(({ why }) => why)).toEqual([
        expect.stringContaining('"filesystem-only"'),
      ]);
    },
  );
});
