import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { buildNuxt, loadNuxt } from "nuxt/kit";
import { dirname, join } from "pathe";
import { expect, test } from "vite-plus/test";
import { defineDoctorExtension, defineRulePack, runDoctor } from "../../../src/core/index.ts";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import nuxtDoctorModule from "../../../src/rule-packs/nuxt/module.ts";
import { nuxtRulePacks } from "../../../src/rule-packs/nuxt/rules/index.ts";
import {
  noBrowserGlobalInUniversalCode,
  noBrowserSideEffectsInSetup,
  noTimeDependentRenderWithoutNuxtTimeOrClientOnly,
  preferUseCookieForInitialClientState,
  requireClientOnlyFallback,
} from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

const rules = [
  noBrowserGlobalInUniversalCode,
  noBrowserSideEffectsInSetup,
  noTimeDependentRenderWithoutNuxtTimeOrClientOnly,
  preferUseCookieForInitialClientState,
];

// One finding for each hydration rule, in the shapes the benchmark apps use.
const hydrationFindings = {
  "app/utils/ground.ts": "export const saved = localStorage.getItem('ground')",
  "app/components/Scene.vue": `<script setup lang="ts">
const width = window.innerWidth
localStorage.setItem('opened', '1')
const date = new Date().toDateString()
</script>
<template><div>{{ width }} {{ date }}</div></template>`,
};

async function codes(files: Record<string, string>) {
  const result = await runProjectFixture({ framework: "nuxt", files, rules });
  return [...new Set(result.diagnostics.map((diagnostic) => diagnostic.code))].sort();
}

function manifest(
  pages: Array<{ path: string; file: string; alias?: string; parentFiles?: string[] }>,
  routeRules: object,
) {
  return JSON.stringify({
    generatedAt: "2100-01-01T00:00:00.000Z",
    appDir: "app",
    pages,
    routes: pages.map((page) => ({ parentFiles: [], ...page })),
    routeRules,
    resolvedRouteRules: routeRules,
    routeRulePageMtimes: {},
  });
}

test("hydration rules report in an SSR app", async () => {
  expect(await codes(hydrationFindings)).toEqual(["NUXT0029", "NUXT0030", "NUXT0032", "NUXT0033"]);
});

test("hydration rules skip an app with ssr: false", async () => {
  expect(
    await codes({
      ...hydrationFindings,
      "nuxt.config.ts":
        "export default defineNuxtConfig({ ssr: false, devtools: { enabled: true } })",
    }),
  ).toEqual([]);
});

test("hydration rules stay enabled when an environment can turn SSR back on", async () => {
  expect(
    await codes({
      ...hydrationFindings,
      "nuxt.config.ts":
        "export default defineNuxtConfig({ ssr: false, $production: { ssr: true } })",
    }),
  ).toEqual(["NUXT0029", "NUXT0030", "NUXT0032", "NUXT0033"]);
});

test.each(
  [
    [{ path: "/admin", file: "app/pages/admin.vue", alias: "/public" }],
    [
      { path: "/admin", file: "app/pages/admin.vue" },
      {
        path: "/admin/settings",
        file: "app/pages/admin/settings.vue",
        parentFiles: ["app/pages/admin.vue"],
      },
    ],
  ].map((pages) => [pages] as const),
)("checks SSR outside the canonical page path", async (pages) => {
  expect(
    await browserGlobals({
      "app/pages/admin.vue": `<script setup>const width = window.innerWidth</script><template><div>{{ width }}</div></template>`,
      "app/pages/admin/settings.vue": `<template><div /></template>`,
      ".nuxt/doctor.manifest.json": manifest(pages, { "/admin": { ssr: false } }),
    }),
  ).toEqual([1]);
});

test("hydration rules do not infer server exclusion from route rules alone", async () => {
  const page = `<script setup lang="ts">
const width = window.innerWidth
</script>
<template><div>{{ width }}</div></template>`;
  const files = (rule: object) => ({
    "app/pages/admin.vue": page,
    "app/pages/index.vue": page,
    ".nuxt/doctor.manifest.json": manifest(
      [
        { path: "/admin", file: "app/pages/admin.vue" },
        { path: "/", file: "app/pages/index.vue" },
      ],
      rule,
    ),
  });
  const result = await runProjectFixture({
    framework: "nuxt",
    files: files({ "/admin/**": { ssr: false }, "/admin": { ssr: false } }),
    rules: [noBrowserGlobalInUniversalCode],
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.file?.split("/").pop())).toEqual([
    "admin.vue",
    "index.vue",
  ]);
});

async function browserGlobals(files: Record<string, string>) {
  const result = await runProjectFixture({
    framework: "nuxt",
    files,
    rules: [noBrowserGlobalInUniversalCode],
  });
  return result.diagnostics.map((diagnostic) => diagnostic.range?.line);
}

test.each([
  "plain",
  "nested-helper",
  "custom-router",
  "edited-module",
  "added-module",
  "added-index-module",
  "changed-module-directory",
  "unrelated-module",
  "edited-nitro-config",
  "added-nitro-config",
  "nuxtrc",
  "edited-nuxtrc",
  "created-update-check-nuxtrc",
  "changed-workspace",
])("uses prepared SSR coverage only when it is reliable (%s)", async (scenario) => {
  const fixture = mkdtempSync(join(tmpdir(), "doctor-hydration-"));
  const root = scenario === "changed-workspace" ? join(fixture, "project") : fixture;
  const cwd = process.cwd();
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const externalAdminRule = ["edited-module", "edited-nitro-config", "changed-workspace"].includes(
    scenario,
  );
  const config = `export default { routeRules: { ${externalAdminRule ? "" : "'/admin': { ssr: false },"} '/aliased': { ssr: false }, '/parent': { ssr: false }, '/widget/embed': { ssr: false }, '/*/widget/embed': { ssr: false } } }`;
  const nitroConfig = "export default { routeRules: { '/admin': { ssr: false } } }";
  const moduleFile = "modules/rendering.ts";
  const moduleSource = `import { extendRouteRules } from 'nuxt/kit'
export default () => extendRouteRules('/admin', { ssr: false })`;
  const page =
    "<script setup>const width = window.innerWidth</script><template>{{ width }}</template>";
  const withClientOnly = page.replace(
    "{{ width }}",
    '<ClientOnly v-if="width > 0"><DashboardDirectMessageThread /></ClientOnly>{{ width }}',
  );
  const widget = `<script setup>
function postedAt(d) {
  return Date.now() - new Date(d).getTime() < 86400000 ? timeAgo(d) : formatDate(d)
}
</script><template>{{ postedAt(item.createdAt) }}</template>`;
  const files = {
    ...(scenario === "plain"
      ? {
          "app/components/WidgetEmbed/WidgetEmbedFeedbackList.vue": widget,
          "app/components/WidgetEmbed/WidgetEmbedSsrList.vue": widget,
          "app/pages/widget/embed.vue": "<template><WidgetEmbedFeedbackList /></template>",
          "app/pages/widget/list.vue": "<template><WidgetEmbedSsrList /></template>",
        }
      : {}),
    "nuxt.config.ts": config,
    "app/pages/admin.vue": scenario === "plain" ? withClientOnly : page,
    "app/pages/aliased.vue": page.replace(
      "const width",
      "definePageMeta({ alias: '/public' }); const width",
    ),
    "app/pages/index.vue": scenario === "plain" ? withClientOnly : page,
    "app/pages/parent.vue": page.replace("{{ width }}", "<div>{{ width }}<NuxtPage /></div>"),
    "app/pages/parent/settings.vue": "<template><div /></template>",
    ...(scenario === "custom-router"
      ? { "app/router.options.ts": "export default { routes: routes => routes }" }
      : {}),
    ...(scenario === "edited-module" ? { [moduleFile]: moduleSource } : {}),
    ...(scenario === "edited-nitro-config" ? { "nitro.config.ts": nitroConfig } : {}),
    ...(scenario === "nested-helper"
      ? { "modules/helpers/format.ts": "export const format = (n: number) => String(n)" }
      : {}),
    ...(scenario === "unrelated-module"
      ? { "modules/unrelated.ts": "export default () => {}" }
      : {}),
    ...(["nuxtrc", "edited-nuxtrc"].includes(scenario)
      ? { ".nuxtrc": "telemetry.enabled=false\nupdateCheck.checkedAt=1\n" }
      : {}),
  };
  let nuxt: Awaited<ReturnType<typeof loadNuxt>> | undefined;
  try {
    if (scenario === "changed-workspace") {
      mkdirSync(root);
      writeFileSync(join(fixture, "package.json"), "{}");
      writeFileSync(join(fixture, ".nuxtrc"), "routeRules./admin.ssr=false\n");
    }
    if (scenario === "created-update-check-nuxtrc") {
      const configHome = join(fixture, "user-config");
      mkdirSync(configHome);
      process.env.XDG_CONFIG_HOME = configHome;
    }
    symlinkSync(
      fileURLToPath(new URL("../../../node_modules", import.meta.url)),
      join(root, "node_modules"),
      "junction",
    );
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ type: "module", dependencies: { nuxt: "^4.0.0" } }),
    );
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    process.chdir(root);
    nuxt = await loadNuxt({
      cwd: root,
      overrides: {
        _prepare: true,
        modules: [nuxtDoctorModule],
        ...(scenario === "plain" ? {} : { telemetry: false }),
      },
    });
    await buildNuxt(nuxt);
    await nuxt.close();
    nuxt = undefined;
    const manifest = JSON.parse(readFileSync(join(root, ".nuxt/doctor.manifest.json"), "utf8"));
    expect(manifest.routerOptionsFiles).toContainEqual(
      expect.stringMatching(/nuxt\/dist\/pages\/runtime\/router\.options\./),
    );
    expect(manifest.clientOnlyRoutePages).toEqual(
      scenario === "custom-router"
        ? undefined
        : [
            ...(scenario === "plain" ? [join(root, "app/pages/widget/embed.vue")] : []),
            join(root, "app/pages/admin.vue"),
          ],
    );
    if (["edited-nitro-config", "added-nitro-config"].includes(scenario))
      writeFileSync(join(root, "nitro.config.ts"), nitroConfig.replace("ssr: false", "ssr: true"));
    if (scenario === "nuxtrc")
      writeFileSync(join(root, ".nuxtrc"), "telemetry.enabled=false\nupdateCheck.checkedAt=2\n");
    if (scenario === "edited-nuxtrc")
      writeFileSync(join(root, ".nuxtrc"), "telemetry.enabled=false\nroutes.admin.ssr=true\n");
    if (scenario === "created-update-check-nuxtrc")
      writeFileSync(join(fixture, "user-config", ".nuxtrc"), "updateCheck.checkedAt=1\n");
    if (scenario === "changed-workspace") {
      expect(manifest.clientOnlyRouteInputs).toBeDefined();
      writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
    }
    if (scenario === "edited-module" || scenario === "added-module") {
      mkdirSync(dirname(join(root, moduleFile)), { recursive: true });
      writeFileSync(join(root, moduleFile), moduleSource.replace("ssr: false", "ssr: true"));
    }
    if (scenario === "added-index-module" || scenario === "changed-module-directory") {
      const directory =
        scenario === "added-index-module" ? "modules/rendering" : "alternate-modules";
      mkdirSync(join(root, directory), { recursive: true });
      writeFileSync(
        join(root, directory, "index.ts"),
        moduleSource.replace("ssr: false", "ssr: true"),
      );
      if (scenario === "changed-module-directory")
        writeFileSync(join(root, ".nuxtrc"), "dir.modules=alternate-modules\n");
    }
    const result = await runDoctor({
      root,
      framework: "nuxt",
      cache: false,
      extensions: [
        defineDoctorExtension({
          name: "fixture",
          rulePacks: [
            defineRulePack({
              name: "fixture",
              version: "0.0.0",
              rules: [
                noBrowserGlobalInUniversalCode,
                noTimeDependentRenderWithoutNuxtTimeOrClientOnly,
                requireClientOnlyFallback,
              ],
              presets: {
                recommended: [
                  noBrowserGlobalInUniversalCode.meta.id,
                  noTimeDependentRenderWithoutNuxtTimeOrClientOnly.meta.id,
                  requireClientOnlyFallback.meta.id,
                ],
              },
            }),
          ],
        }),
      ],
    });
    expect(
      result.diagnostics
        .filter(({ code }) => code === "NUXT0029")
        .map(({ file }) => file?.split("/").pop()),
    ).toEqual([
      ...(["plain", "nested-helper", "nuxtrc", "created-update-check-nuxtrc"].includes(scenario)
        ? []
        : ["admin.vue"]),
      "aliased.vue",
      "index.vue",
      "parent.vue",
    ]);
    if (scenario === "plain") {
      expect(
        result.diagnostics
          .filter(({ code }) => code === "NUXT0086")
          .map(({ file }) => file?.split("/").pop()),
        "wolfstar-project/wolfstar.rocks app/pages/app.vue:42",
      ).toEqual(["index.vue"]);
      expect(
        result.diagnostics
          .filter(({ code }) => code === "NUXT0032")
          .map(({ file }) => file?.split("/").pop()),
        "linkcraftstudio/feedlog app/components/WidgetEmbed/WidgetEmbedFeedbackList.vue:20",
      ).toEqual(["WidgetEmbedSsrList.vue"]);
    }
  } finally {
    await nuxt?.close();
    process.chdir(cwd);
    if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("an import.meta.browser ternary guards the browser global", async () => {
  expect(
    await browserGlobals({
      "app/utils/environment.ts": `export const isMobileDevice = import.meta.browser
  ? /Android|iPhone/i.test(navigator.userAgent)
  : false
export const isTouch = import.meta.client ? navigator.maxTouchPoints > 0 : false
export const language = navigator.language`,
    }),
  ).toEqual([5]);
});

test("a browser flag must actually exclude the expression from SSR", async () => {
  expect(
    await browserGlobals({
      "app/utils/environment.ts": `export const width = !import.meta.browser ? window.innerWidth : 0
export const other = (import.meta.browser || Math.random() > 0) ? window.innerWidth : 0
export const browser = import.meta.browser
export const language = navigator.language`,
    }),
  ).toEqual([1, 2, 4]);
});

test("a ref with a DOM type can already be populated on the server", async () => {
  expect(
    await browserGlobals({
      "app/components/Portal.vue": `<script setup lang="ts">
const target = ref<HTMLElement | string | null>(null)
target.value = '#portal'
watchEffect(() => {
  if (!target.value) return
  window.scrollTo(0, 0)
})
</script>`,
    }),
  ).toEqual([6]);
});

test("a watchEffect that returns while its template refs are empty does not run on the server", async () => {
  expect(
    await browserGlobals({
      "app/components/barcode/ZxingReader.vue": `<script setup lang="ts">
const video = useTemplateRef<HTMLVideoElement>('video')
const overlay = useTemplateRef<HTMLCanvasElement>('overlay')
const panel = useTemplateRef('panel')
const count = ref<number | null>(null)
watchEffect(() => {
  const vid = video.value, cvs = overlay.value
  if (!vid || !cvs) return
  const ro = new ResizeObserver(() => {
    cvs.width = vid.videoWidth
  })
  ro.observe(vid)
})
watchEffect(() => {
  if (!panel.value) return
  window.scrollTo(0, panel.value.offsetTop)
})
watchEffect(() => {
  if (!count.value) return
  document.title = String(count.value)
})
</script>
<template><div ref="panel"><video ref="video" /><canvas ref="overlay" /></div></template>`,
    }),
  ).toEqual([20]);
});

test.each([
  "",
  "import { defineShortcuts } from '@nuxt/ui/composables'",
  "import { defineShortcuts as shortcuts } from '@nuxt/ui/runtime/composables/defineShortcuts.js'",
  "import { defineShortcuts } from '#imports'",
])("callbacks passed to Nuxt UI defineShortcuts run on keydown (%s)", async (importLine) => {
  expect(
    await codes({
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2100-01-01T00:00:00.000Z",
        autoImportEnabled: true,
        autoImports: [
          {
            name: "defineShortcuts",
            from: "node_modules/@nuxt/ui/dist/runtime/composables/defineShortcuts",
            kind: "module",
          },
        ],
      }),
      "app/pages/[...slug].vue": `<script setup lang="ts">
${importLine}
const slug = ref('note')
${importLine.includes(" as shortcuts") ? "shortcuts" : "defineShortcuts"}({
  o: () => {
    window.open('https://example.com', '_blank')
  },
  shift_l: {
    usingInput: true,
    handler() {
      void navigator.clipboard.writeText(slug.value)
      localStorage.setItem('shortcut', 'on')
      void localStorage.getItem('shortcut')
    },
  },
})
</script>
<template><div /></template>`,
    }),
  ).toEqual([]);
});

test("a local defineShortcuts can call callbacks during setup", async () => {
  expect(
    await codes({
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2100-01-01T00:00:00.000Z",
        autoImportEnabled: true,
        autoImports: [
          {
            name: "defineShortcuts",
            from: "node_modules/@nuxt/ui/dist/runtime/composables/defineShortcuts",
            kind: "module",
          },
        ],
      }),
      "app/pages/index.vue": `<script setup>
function defineShortcuts(map) { return map.k() }
const width = defineShortcuts({ k: () => {
  localStorage.setItem('shortcut', 'on')
  void localStorage.getItem('shortcut')
  return window.innerWidth
} })
</script>`,
    }),
  ).toEqual(["NUXT0029", "NUXT0030", "NUXT0033"]);
});

test.each([
  "app/__test-utils__/setup-browser.ts",
  "app/__tests__/helpers.ts",
  "app/components/Scene.test.ts",
  "app/vitest.setup.ts",
])("skips test support file %s", async (file) => {
  expect(
    await browserGlobals({
      [file]: "const style = document.createElement('style')\ndocument.head.append(style)",
    }),
  ).toEqual([]);
});

// Vue compiles template globals to `_ctx.window` and so on, and rejects `import.meta` in a template,
// so a template condition cannot branch on the server or client.
test("Nuxt rule packs report nothing for names in a template that only look like client checks", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    extensions: [defineDoctorExtension({ name: "fixture/nuxt", rulePacks: nuxtRulePacks() })],
    files: {
      "app/components/Tabs.vue": `<script setup lang="ts">
const tab = ref('window')
const form = reactive({ window: 'weekly', document: '' })
</script>
<template>
  <section>
    <div v-if="tab === 'document'">Document</div>
    <div v-if="form.window">{{ form.window }}</div>
    <div v-show="form.document">{{ form.document }}</div>
  </section>
</template>`,
    },
  });
  expect(result.diagnostics.filter(({ code }) => code === "NUXT0031")).toEqual([]);
});
