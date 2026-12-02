import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { runViteDoctor } from "../../../src/doctor.ts";
import { noServerUtilsInApp } from "../../../src/rule-packs/nuxt/rules/nuxt/no-server-utils-in-app.ts";
import { noVueOrNitroContextInShared } from "../../../src/rule-packs/nuxt/rules/nuxt/no-vue-or-nitro-context-in-shared.ts";

async function run(files: Record<string, string>) {
  const result = await runProjectFixture({
    framework: "nuxt",
    files: { "app/utils/format.ts": "export const format = () => useRoute().path", ...files },
    rules: [noVueOrNitroContextInShared],
  });
  return result.diagnostics.map((diagnostic) => ({
    code: diagnostic.code,
    file: diagnostic.file?.replace(/^.*\/(?:vue-doctor|vite-doctor-fixture)-[^/]+\//, ""),
  }));
}

test.each([
  `import { ref } from 'vue'`,
  `export { ref } from 'vue'`,
  `export * from 'vue'`,
  `const { ref } = await import('vue')`,
  `import { useNuxtApp } from '#app'`,
  `import { useNuxtApp } from '#app/nuxt'`,
  `import { useRoute } from '#imports'`,
  `import { useToast } from '#ui/composables/useToast'`,
  `import { getQuery } from 'h3'`,
  `import { useStorage } from 'nitropack/runtime'`,
  `import { useStorage } from 'nitro/storage'`,
  `import { readFile } from 'node:fs/promises'`,
  `import { readFileSync } from 'fs'`,
  `import { createHash } from 'node:crypto'`,
  `import { format } from '~/utils/format'`,
  `import { format } from '@/utils/format'`,
  `import { format } from '../../app/utils/format'`,
  `export const prefix = process.env.SLUG_PREFIX`,
  `export const prefix = process.env['SLUG_PREFIX']`,
  `export const prefix = process['env'].SLUG_PREFIX`,
  `export const mode = process.env['NODE_ENV']`,
  `export const mode = process['env'].NODE_ENV`,
  `export const mode = process['env']['NODE_ENV']`,
  `process.env.COUNT += '1'`,
  `export function currentPath() { return useRoute().path }`,
])("reports shared code that needs one runtime: %s", async (source) => {
  expect(await run({ "shared/utils/slug.ts": source })).toEqual([
    { code: "NUXT0059", file: "shared/utils/slug.ts" },
  ]);
});

test("reports layer shared directories", async () => {
  expect(
    await run({ "layers/billing/shared/utils/tax.ts": `import { computed } from 'vue'` }),
  ).toEqual([{ code: "NUXT0059", file: "layers/billing/shared/utils/tax.ts" }]);
});

test("uses the configured shared directory instead of the default in each layer", async () => {
  const manifest = {
    nuxtVersion: "4.6.4",
    appDir: "app",
    layers: [
      { root: ".", srcDir: "app", sharedDir: "common", priority: 0 },
      { root: "layers/billing", sharedDir: "layers/billing/common", priority: 1 },
    ],
  };
  const result = await runProjectFixture({
    framework: "nuxt",
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify(manifest),
      "common/utils/prefix.ts": `import 'vue'\nimport '#server/utils/price'`,
      "shared/utils/prefix.ts": `import 'vue'\nimport '#server/utils/price'`,
      "layers/billing/common/utils/prefix.ts": `import 'vue'`,
      "layers/billing/shared/utils/prefix.ts": `import 'vue'`,
    },
    rules: [noVueOrNitroContextInShared, noServerUtilsInApp],
  });
  expect(
    result.diagnostics
      .map(({ code, file }) => `${code}:${file?.replace(`${result.project.root}/`, "")}`)
      .sort((left, right) => left.localeCompare(right)),
  ).toEqual([
    "NUXT0059:common/utils/prefix.ts",
    "NUXT0059:layers/billing/common/utils/prefix.ts",
    "NUXT0075:common/utils/prefix.ts",
  ]);
});

test("uses literal dir.shared without a manifest", async () => {
  expect(
    await run({
      "nuxt.config.ts": `export default defineNuxtConfig({ dir: { shared: 'common' } })`,
      "common/utils/prefix.ts": `import 'vue'`,
      "shared/utils/prefix.ts": `import 'vue'`,
    }),
  ).toEqual([{ code: "NUXT0059", file: "common/utils/prefix.ts" }]);
});

test("invalidates cached boundary results after changing only dir.shared", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-shared-boundary-"));
  const config = join(root, "nuxt.config.ts");
  const options = { root, rules: noVueOrNitroContextInShared.meta.id };
  const diagnostics = async (cache: boolean) =>
    (await runViteDoctor({ ...options, cache })).diagnostics
      .filter((item) => item.code === "NUXT0059")
      .map((item) => item.file);
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { nuxt: "4.6.4" } }));
    for (const dir of ["common", "shared"]) {
      mkdirSync(join(root, dir));
      writeFileSync(join(root, dir, "value.ts"), `import { ref } from 'vue'`);
    }
    writeFileSync(config, `export default defineNuxtConfig({ dir: { shared: 'common' } })`);
    expect(await diagnostics(true)).toEqual([join(root, "common/value.ts")]);

    writeFileSync(config, `export default defineNuxtConfig({ dir: { shared: 'shared' } })`);
    const uncached = await diagnostics(false);
    expect(uncached).toEqual([join(root, "shared/value.ts")]);
    expect(await diagnostics(true)).toEqual(uncached);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  `import type { Ref } from 'vue'`,
  `import { type Ref } from 'vue'`,
  `export type { H3Event } from 'h3'`,
  `import type { ButtonProps } from '#ui/types'`,
  `import { z } from 'zod'`,
  `import { EventEmitter } from 'events'`,
  `import { createHash } from 'crypto'`,
  `import { slugify } from './slugify'`,
  `import { slugify } from '#shared/utils/slugify'`,
  `export const dev = process.env.NODE_ENV !== 'production'`,
  `export function prefix(process: { env: { PREFIX: string } }) { return process.env.PREFIX }`,
  `process.env.VALUE = 'test'`,
  `delete process.env.VALUE`,
  `export const slug = (text: string) => text.toLowerCase()`,
])("allows runtime-neutral shared code: %s", async (source) => {
  expect(await run({ "shared/utils/slug.ts": source })).toEqual([]);
});

test("ignores the same code outside shared/ and in shared tests", async () => {
  const source = `import { ref } from 'vue'\nimport { readFile } from 'node:fs/promises'`;
  expect(
    await run({
      "app/composables/useSlug.ts": source,
      "server/utils/slug.ts": source,
      "shared/utils/slug.test.ts": source,
    }),
  ).toEqual([]);
});

test("incubrain/foundry layer/shared/utils/meta.ts:1 warns once without an app caller", async () => {
  const files = {
    "shared/utils/meta.ts": `import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

export function inferSiteURL() {
  return process.env.NUXT_PUBLIC_SITE_URL || process.env.URL
}

export function getPackageJsonMetadata(dir: string) {
  return readFile(resolve(dir, 'package.json'), 'utf-8')
}`,
    "modules/config.ts": "import { getPackageJsonMetadata } from '../shared/utils/meta'",
    "server/mcp/tools/get-page.ts": "import { inferSiteURL } from '../../../shared/utils/meta'",
  };
  const diagnose = async (sources: Record<string, string>) =>
    (
      await runProjectFixture({
        framework: "nuxt",
        files: sources,
        rules: [noVueOrNitroContextInShared],
      })
    ).diagnostics;

  const server = await diagnose(files);
  expect(server.map(({ severity, why }) => [severity, why])).toEqual([
    ["warn", expect.stringContaining("no app importer")],
  ]);
  const browser = await diagnose({
    ...files,
    "shared/public.ts": "export { inferSiteURL } from './utils/meta'",
    "app/app.vue": `<script setup>
import { inferSiteURL } from '../shared/public'
const url = inferSiteURL()
</script><template>{{ url }}</template>`,
  });
  expect(browser.map(({ severity }) => severity)).toEqual(["error", "error", "error", "error"]);
  const autoImports = [{ name: "inferSiteURL", from: "~~/shared/utils/meta" }];
  const autoImported = await diagnose({
    ...files,
    ".nuxt/doctor.manifest.json": JSON.stringify({
      generatedAt: "2999-01-01T00:00:00.000Z",
      nuxtVersion: "4.6.2",
      rootDir: "/fixture",
      srcDir: "app",
      appDir: "app",
      buildDir: ".nuxt",
      autoImportEnabled: true,
      autoImports,
      runtimeAutoImports: autoImports,
      components: [],
      modules: [],
      aliases: {},
      routeRules: {},
      serverHandlers: [],
    }),
    "app/app.vue": `<script setup>
const url = inferSiteURL()
</script><template>{{ url }}</template>`,
  });
  expect(autoImported.map(({ severity }) => severity)).toEqual([
    "error",
    "error",
    "error",
    "error",
  ]);
});

test("harlan-zw/requestindexing.com layers/pro-gsc/shared/public.ts:31 allows the SDK period re-export", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    files: {
      "layers/pro-gsc/shared/public.ts": `export type { CalendarPeriod } from '../app/composables/useGscPeriod'
export { compareRange, periodToDays } from '../app/composables/useGscPeriod'
export { COMPARE_OPTIONS } from '../app/composables/useProGscFilters'`,
      "layers/pro-gsc/app/composables/useGscPeriod.ts": `export type { CalendarPeriod } from '@gscdump/sdk/period'
export { compareRange, periodToDays } from '@gscdump/sdk/period'`,
      "layers/pro-gsc/app/composables/useProGscFilters.ts": `import { navigateTo, useRoute, useState } from 'nuxt/app'
import { computed, ref, watch } from 'vue'
export { COMPARE_OPTIONS } from '@gscdump/sdk/period-presets'`,
    },
    rules: [noVueOrNitroContextInShared],
  });
  expect(result.diagnostics.map(({ range, why }) => [range?.line, why])).toEqual([
    [3, expect.stringContaining("useProGscFilters")],
  ]);
});

test.each([
  ["#shared alias", { "app/app.vue": `<script setup>import '#shared/label'</script>` }, "error"],
  ["unreferenced app utility", { "app/utils/read.ts": `import '../../shared/label'` }, "warn"],
  [
    "universal plugin chain",
    {
      "app/plugins/read.ts": `import '../utils/read'`,
      "app/utils/read.ts": `import '../../shared/label'`,
    },
    "error",
  ],
  [
    "server plugin chain",
    {
      "app/plugins/read.server.ts": `import '../utils/read'`,
      "app/utils/read.ts": `import '../../shared/label'`,
    },
    "warn",
  ],
  [
    "guarded dynamic import",
    {
      "app/app.vue": `<script setup>if (import.meta.server) await import('../shared/label')</script>`,
    },
    "warn",
  ],
  [
    "unguarded dynamic import",
    {
      "app/app.vue": `<script setup>await import('../shared/label')</script>`,
    },
    "error",
  ],
] as const)("uses browser entry evidence: %s", async (_name, files, severity) => {
  const result = await runProjectFixture({
    framework: "nuxt",
    files: { "shared/label.ts": `import 'node:path'`, ...files },
    rules: [noVueOrNitroContextInShared],
  });
  expect(result.diagnostics.map((item) => item.severity)).toEqual([severity]);
});

test.each([
  ["auto-imported", "", "<BrowserLabel />", "all", "error"],
  [
    "explicitly imported",
    `<script setup>import BrowserLabel from './components/BrowserLabel.vue'</script>`,
    "<BrowserLabel />",
    "all",
    "error",
  ],
  ["unused", "", "<div />", "all", "warn"],
  ["server-only registration", "", "<BrowserLabel />", "server", "warn"],
  ["excluded template", "", "<BrowserLabel />", "all", "warn", true],
  [
    "setup binding shadows a non-global component",
    `<script setup>const BrowserLabel = () => 'local'</script>`,
    "<browser-label />",
    "all",
    "warn",
  ],
  [
    "setup binding shadows the tag but not global registration",
    `<script setup>const BrowserLabel = () => 'local'</script>`,
    "<browser-label />",
    "all",
    "error",
    false,
    true,
  ],
  [
    "explicit #components import in an excluded template",
    `<script setup>import { BrowserLabel as Label } from '#components'</script>`,
    "<Label />",
    "all",
    "error",
    true,
  ],
  ["global in an excluded template", "", "<BrowserLabel />", "all", "error", true, true],
  ["unused global with client and server variants", "", "<div />", "client", "error", false, true],
  ["unused server-only global", "", "<div />", "server", "warn", false, true],
] as const)(
  "uses component evidence: %s",
  async (...[_name, script, template, mode, severity, excluded, global]) => {
    const component = {
      name: "BrowserLabel",
      file: "app/components/BrowserLabel.vue",
      mode,
      global,
    };
    const pairedServerFile = "app/components/BrowserLabel.server.vue";
    const result = await runProjectFixture({
      framework: "nuxt",
      files: {
        ".nuxt/doctor.manifest.json": JSON.stringify({
          generatedAt: "2999-01-01T00:00:00.000Z",
          componentTransformExclude: excluded ? [{ source: "/app/app\\.vue$", flags: "" }] : [],
          ...(mode === "client"
            ? {
                appRegistrationIgnore: { patterns: [], layerRoots: ["."], fileHash: null },
                appRegistration: {
                  components: { directories: [], files: [component.file, pairedServerFile] },
                },
                resolvedComponents: [
                  { ...component, global: undefined },
                  { ...component, file: pairedServerFile, mode: "server" },
                ],
              }
            : { components: [component] }),
        }),
        ...(mode === "client" && { [pairedServerFile]: "<template><div /></template>" }),
        "app/app.vue": `${script}<template>${template}</template>`,
        "app/components/BrowserLabel.vue": `<script setup>
import { label } from '#shared/label'
</script><template>{{ label }}</template>`,
        "shared/label.ts": `export const label = process.env.LABEL`,
      },
      rules: [noVueOrNitroContextInShared],
    });
    expect(result.diagnostics.map((item) => item.severity)).toEqual([severity]);
  },
);

test.each(["<div />", "<BrowserLabel />"])(
  "rejects stale global component evidence with template %s",
  async (template) => {
    const root = mkdtempSync(join(tmpdir(), "doctor-shared-component-"));
    const primaryDir = join(root, "app/components/primary");
    const fallbackDir = join(root, "app/components/fallback");
    const globalFile = join(fallbackDir, "BrowserLabel.global.vue");
    const options = { root, rules: noVueOrNitroContextInShared.meta.id, cache: false };
    const severities = async () =>
      (await runViteDoctor(options)).diagnostics
        .filter((item) => item.code === "NUXT0059")
        .map((item) => item.severity);

    try {
      for (const dir of [primaryDir, fallbackDir, join(root, "shared"), join(root, ".nuxt")])
        mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ dependencies: { nuxt: "4.6.4" } }),
      );
      writeFileSync(
        join(root, "nuxt.config.ts"),
        `export default defineNuxtConfig({ components: [
          { path: '~/components/primary', priority: 1 },
          { path: '~/components/fallback' },
        ] })`,
      );
      writeFileSync(join(root, "app/app.vue"), `<template>${template}</template>`);
      writeFileSync(join(root, "shared/label.ts"), `export const label = process.env.LABEL`);
      writeFileSync(
        globalFile,
        `<script setup>import { label } from '#shared/label'</script><template>{{ label }}</template>`,
      );
      writeFileSync(
        join(root, ".nuxt/doctor.manifest.json"),
        JSON.stringify({
          generatedAt: "2999-01-01T00:00:00.000Z",
          appRegistrationIgnore: { patterns: [], layerRoots: [root], fileHash: null },
          appRegistration: {
            components: {
              files: [globalFile],
              directories: [
                { path: primaryDir, patterns: ["**/*.vue"], entries: [] },
                { path: fallbackDir, patterns: ["**/*.vue"], entries: ["BrowserLabel.global.vue"] },
              ],
            },
          },
          resolvedComponents: [
            { name: "BrowserLabel", file: globalFile, mode: "all", global: true },
          ],
        }),
      );
      expect(await severities()).toEqual(["error"]);

      writeFileSync(join(primaryDir, "BrowserLabel.vue"), "<template><div /></template>");
      expect(await severities()).toEqual(["warn"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("follows a manifest alias through app code", async () => {
  expect(
    await run({
      ".nuxt/doctor.manifest.json": JSON.stringify({
        nuxtVersion: "4.6.4",
        appDir: "app",
        aliases: { "#utils": "app/utils" },
      }),
      "shared/public.ts": `export { label } from '#utils/label'`,
      "app/utils/label.ts": `import { useNuxtApp } from 'nuxt/app'; export const label = useNuxtApp`,
    }),
  ).toEqual([{ code: "NUXT0059", file: "shared/public.ts" }]);
});

test.each([
  ["Vue preset", "", "", true],
  ["local binding", "const ref = (n: number) => n;", "", false],
  [
    "disabled transform",
    "",
    "export default defineNuxtConfig({ imports: { autoImport: false } })",
    false,
  ],
] as const)(
  "detects implicit runtime dependencies: %s",
  async (_name, prelude, config, reports) => {
    expect(
      await run({
        "nuxt.config.ts": config,
        "shared/public.ts": `export { label } from '../app/utils/label'`,
        "app/utils/label.ts": `${prelude} export const label = () => ref(0)`,
        "server/api/label.ts": `import { label } from '../../shared/public'; export default () => label()`,
      }),
    ).toEqual(reports ? [{ code: "NUXT0059", file: "shared/public.ts" }] : []);
  },
);

test.each([
  ["resolved Vue alias", "vue", false, true],
  ["resolved SDK alias", "pure-sdk", false, false],
  ["excluded resolved Vue alias", "vue", true, false],
] as const)("honors the app auto-import registry: %s", async (_name, from, excluded, reports) => {
  const entries = [{ name: "ref", as: "makeLabel", from }];
  expect(
    await run({
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2999-01-01T00:00:00.000Z",
        nuxtVersion: "4.6.4",
        appDir: "app",
        autoImportEnabled: true,
        autoImports: entries,
        runtimeAutoImports: entries,
        autoImportTransform: {
          include: [],
          exclude: excluded ? [{ source: "/app/utils/label\\.ts$", flags: "" }] : [],
        },
      }),
      "shared/public.ts": `export { label } from '../app/utils/label'`,
      "app/utils/label.ts": `export const label = () => makeLabel(0)`,
    }),
  ).toEqual(reports ? [{ code: "NUXT0059", file: "shared/public.ts" }] : []);
});
