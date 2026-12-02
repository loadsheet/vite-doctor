import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "pathe";
import { expect, test } from "vite-plus/test";
import { defineDoctorExtension, runDoctor } from "../../../src/core/index.ts";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import {
  noAppCodeInServer,
  noAppTypesInServer,
} from "../../../src/rule-packs/nuxt/rules/nuxt/no-app-code-in-server.ts";
import { noServerUtilsInApp } from "../../../src/rule-packs/nuxt/rules/nuxt/no-server-utils-in-app.ts";
import nuxtRulePack from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

const appCode = {
  "app/utils/format.ts":
    "export const formatPrice = (cents: number) => `${useNuxtApp().$currency}${cents}`",
  "app/components/PriceTag.vue": "<template><span /></template>",
};

async function run(files: Record<string, string>, dependencies?: Record<string, string>) {
  const result = await runProjectFixture({
    framework: "nuxt",
    dependencies,
    files: { ...appCode, ...files },
    rules: [noAppCodeInServer, noAppTypesInServer],
    run: dependencies?.nuxt?.startsWith("3.")
      ? { runtimeTarget: { nuxt: dependencies.nuxt, nitro: "2.0.0", h3: "1.0.0", vue: "3.5.0" } }
      : undefined,
  });
  return result.diagnostics
    .filter(({ code }) => code === "NUXT0108" || code === "NUXT0109")
    .map((diagnostic) => ({
      code: diagnostic.code,
      file: fixturePath(diagnostic.file),
    }));
}

function fixturePath(file: string | undefined) {
  return file?.replace(/^.*\/(?:vue-doctor|vite-doctor-fixture)-[^/]+\//, "");
}

test.each([
  ["server/api/cart.get.ts", `import { formatPrice } from '~/utils/format'`],
  ["server/api/cart.get.ts", `import { formatPrice } from '@/utils/format'`],
  ["server/api/cart.get.ts", `import { formatPrice } from '~~/app/utils/format'`],
  ["server/api/cart.get.ts", `import { formatPrice } from '@@/app/utils/format'`],
  ["server/utils/cart.ts", `import { formatPrice } from '../../app/utils/format'`],
  ["server/utils/cart.ts", `export { formatPrice } from '~/utils/format'`],
  ["server/utils/cart.ts", `export * from '~/utils/format'`],
  ["server/routes/og.ts", `const { formatPrice } = await import('~/utils/format')`],
  ["server/utils/email.ts", `import PriceTag from '~/components/PriceTag.vue'`],
  ["server/plugins/init.ts", `import '~/utils/format'`],
  ["server/utils/cart.ts", `import { formatPrice, type Cents } from '~/utils/format'`],
])("reports app code imported into %s: %s", async (file, source) => {
  expect(await run({ [file]: source })).toEqual([{ code: "NUXT0108", file }]);
});

test.each([
  `import type { Cents } from '~/utils/format'`,
  `import { type Cents } from '~/utils/format'`,
  `export type { Cents } from '~/utils/format'`,
])("reports type-only app imports separately: %s", async (source) => {
  const diagnostics = await run({ "server/api/cart.get.ts": source });
  expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0109"]);
});

test("resolves ~/ against a Nuxt 3 root srcDir", async () => {
  const diagnostics = await run(
    {
      "utils/format.ts": "export const formatPrice = (cents: number) => useState('price').value",
      "server/api/cart.get.ts": `import { formatPrice } from '~/utils/format'`,
      "server/api/tax.get.ts": `import { tax } from '~/server/utils/tax'`,
      "server/utils/tax.ts": "export const tax = 0.2",
    },
    { nuxt: "3.17.7" },
  );
  expect(diagnostics).toEqual([{ code: "NUXT0108", file: "server/api/cart.get.ts" }]);
});

test("resolves ~/ into app/ with Nuxt 3 compatibility version 4", async () => {
  const diagnostics = await run(
    {
      "nuxt.config.ts": "export default defineNuxtConfig({ future: { compatibilityVersion: 4 } })",
      "app/lib/price.ts": "export type Price = number",
      "server/api/price.get.ts": "import type { Price } from '~/lib/price'",
    },
    { nuxt: "3.17.7" },
  );
  expect(diagnostics).toEqual([{ code: "NUXT0109", file: "server/api/price.get.ts" }]);
});

test("follows app runtime re-exports through a root utility outside app/", async () => {
  const diagnostics = await run({
    "server/api/price.get.ts":
      "import { price } from '~~/app/utils/price'\nexport default defineEventHandler(() => price())",
    "app/utils/price.ts": "export { price } from '~~/utils/helper'",
    "utils/helper.ts": "export { price } from '~~/app/composables/usePrice'",
    "app/composables/usePrice.ts": "export const price = () => window.innerWidth",
  });
  expect(diagnostics).toEqual([{ code: "NUXT0108", file: "server/api/price.get.ts" }]);
});

test.each([
  ["typeof window === 'undefined' ? 0 : window.innerWidth", false],
  ["'undefined' !== typeof window && window.innerWidth", false],
  ["typeof window === 'undefined' || window.innerWidth", false],
  ["{ if (typeof window !== 'undefined') return window.innerWidth; return 0 }", false],
  ["typeof window === 'undefined' ? window.innerWidth : 0", true],
  ["typeof document === 'undefined' ? 0 : window.innerWidth", true],
  ["typeof navigator === 'undefined' ? '' : navigator.userAgent", false],
  ["typeof navigator !== 'undefined' && navigator['userAgent']", false],
  ["typeof navigator === 'undefined' ? navigator.userAgent : ''", true],
  [
    "typeof navigator !== 'undefined' ? navigator.geolocation.getCurrentPosition(() => {}) : null",
    true,
  ],
  ["typeof localStorage !== 'undefined' && localStorage.getItem('theme')", true],
  ["{ const window = {}; return typeof window === 'undefined' ? 0 : document.title }", true],
])("checks browser guards in re-exported helpers: %s", async (body, reports) => {
  const file = "server/api/width.get.ts";
  const diagnostics = await run({
    [file]:
      "import { width } from '~~/app/utils/width'\nexport default defineEventHandler(() => width())",
    "app/utils/width.ts": "export { width } from '~~/lib/width'",
    "lib/width.ts": `export const width = () => ${body}`,
  });
  expect(diagnostics).toEqual(reports ? [{ code: "NUXT0108", file }] : []);
});

const workers = "preset: 'cloudflare_module', compatibilityDate: '2024-09-19'";

test.each([
  [workers, "navigator.languages.join(',')", true],
  [workers, "navigator.language.toLowerCase()", true],
  [workers, "navigator.userAgent", false],
  [workers, "navigator.hardwareConcurrency", false],
  [
    `${workers}, cloudflare: { wrangler: { compatibility_flags: ['enable_navigator_language'] } }`,
    "navigator.languages.join(',')",
    false,
  ],
  [
    `${workers}, cloudflare: { wrangler: { compatibility_date: '2025-05-19' } }`,
    "navigator.languages.join(',')",
    false,
  ],
  [
    "preset: 'cloudflare_module', compatibilityDate: '2025-05-19', cloudflare: { wrangler: { compatibility_flags: ['disable_navigator_language'] } }",
    "navigator.languages.join(',')",
    true,
  ],
  [
    `${workers}, cloudflare: { wrangler: { compatibility_flags: ['no_global_navigator'] } }`,
    "navigator.languages.join(',')",
    false,
  ],
  [
    `${workers}, cloudflare: { wrangler: { compatibility_flags: flags } }`,
    "navigator.languages.join(',')",
    false,
  ],
  ["preset: 'node-server'", "navigator.languages.join(',')", false],
  ["preset: 'node-server'", "navigator.language.toLowerCase()", false],
  ["preset: 'node-server'", "navigator.platform", false],
  ["preset: 'node-server'", "navigator.hardwareConcurrency", false],
  ["preset: 'node-server'", "navigator.geolocation.getCurrentPosition(() => {})", true],
  ["preset: process.env.DEPLOY_PRESET", "navigator.languages.join(',')", false],
])("checks guarded navigator members (%s): %s", async (nitro, access, reports) => {
  const file = "server/api/locale.get.ts";
  const diagnostics = await run({
    "nuxt.config.ts": `export default defineNuxtConfig({ nitro: { ${nitro} } })`,
    [file]:
      "import { locale } from '~~/app/utils/locale'\nexport default defineEventHandler(() => locale())",
    "app/utils/locale.ts": "export { locale } from '~~/lib/locale'",
    "lib/locale.ts": `export const locale = () => typeof navigator === 'undefined' ? '' : ${access}`,
  });
  expect(diagnostics).toEqual(reports ? [{ code: "NUXT0108", file }] : []);
});

const localeHandler = "server/api/locale.get.ts";
const guardedLocale = {
  [localeHandler]:
    "import { locale } from '~~/app/utils/locale'\nexport default defineEventHandler(() => locale())",
  "app/utils/locale.ts": "export { locale } from '~~/lib/locale'",
  "lib/locale.ts": `export const locale = () => typeof navigator === 'undefined' ? '' : navigator.languages.join(',')`,
};

test.each([
  [
    `nitro: { ${workers}, cloudflare: { deployConfig: true } }`,
    {
      "nitro.config.ts": `export default defineNitroConfig({ cloudflare: { wrangler: { compatibility_flags: ['enable_navigator_language'] } } })`,
    },
    false,
  ],
  [
    `compatibilityDate: { default: '2025-07-15', cloudflare: '2024-09-19' }, nitro: { preset: 'cloudflare_module', cloudflare: { deployConfig: true } }`,
    {},
    true,
  ],
  [
    `nitro: { preset: 'cloudflare_module', compatibilityDate: { default: '2025-07-15', cloudflare: '2024-09-19' } }`,
    {},
    true,
  ],
  [
    `nitro: { preset: 'cloudflare_module', compatibilityDate: { default: '2024-09-19', cloudflare: '2025-07-15' } }`,
    {},
    false,
  ],
  [
    `nitro: { preset: 'cloudflare_module', compatibilityDate: { default: '2025-07-15' } }`,
    { "nitro.config.ts": `export default { compatibilityDate: { cloudflare: '2024-09-19' } }` },
    true,
  ],
  [
    `nitro: { ${workers} }`,
    { "nitro.config.ts": `export default defineNitroConfig({ cloudflare: deploymentSettings })` },
    false,
  ],
] satisfies [string, Record<string, string>, boolean][])(
  "checks effective Workers compatibility settings: %s",
  async (config, extraFiles, reports) => {
    const diagnostics = await run({
      ...extraFiles,
      ...guardedLocale,
      "nuxt.config.ts": `export default defineNuxtConfig({ ${config} })`,
    });
    expect(diagnostics).toEqual(reports ? [{ code: "NUXT0108", file: localeHandler }] : []);
  },
);

test("keeps availability unknown when Wrangler configuration is in a parent directory", async () => {
  const parent = await mkdtemp(join(tmpdir(), "doctor-wrangler-"));
  const root = join(parent, "app");
  try {
    const files = {
      ...guardedLocale,
      "package.json": JSON.stringify({ dependencies: { nuxt: "^4.0.0", vue: "^3.5.0" } }),
      "nuxt.config.ts": `export default defineNuxtConfig({ nitro: { ${workers} } })`,
    };
    for (const [file, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text);
    }
    const diagnose = async () => {
      const result = await runDoctor({
        root,
        framework: "nuxt",
        runtimeTarget: { nuxt: "4.0.0", nitro: "2.14.0", h3: "1.0.0", vue: "3.5.0" },
        cache: false,
        extensions: [defineDoctorExtension({ name: "fixture", rulePacks: [nuxtRulePack] })],
      });
      return result.diagnostics.filter(({ code }) => code === "NUXT0108");
    };
    expect(await diagnose()).toHaveLength(1);
    await writeFile(
      join(parent, "wrangler.toml"),
      `compatibility_flags = ["enable_navigator_language"]`,
    );
    expect(await diagnose()).toEqual([]);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("reports app code imported into a layer's server directory", async () => {
  const diagnostics = await run({
    "layers/billing/app/utils/tax.ts": "export const tax = () => useRoute().query.tax",
    "layers/billing/server/api/tax.get.ts": `import { tax } from '../../app/utils/tax'`,
  });
  expect(diagnostics).toEqual([{ code: "NUXT0108", file: "layers/billing/server/api/tax.get.ts" }]);
});

test("treats app/server as ordinary app code on Nuxt 4", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    files: {
      ...appCode,
      "app/server/price.ts": `import '~/utils/format'`,
      "app/utils/price.ts": `import '~/server/price'`,
    },
    rules: [noAppCodeInServer, noServerUtilsInApp],
  });
  expect(result.diagnostics).toEqual([]);
});

test("uses literal srcDir and serverDir without a manifest", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    files: {
      "nuxt.config.ts": `export default defineNuxtConfig({ srcDir: 'frontend', serverDir: 'backend' })`,
      "frontend/lib/format.ts": `import '#server/utils/price'\nexport const locale = navigator.language`,
      "app/utils/task.ts": `import '#server/utils/price'\nexport type Task = string`,
      "backend/utils/price.ts": `import '~/lib/format'`,
      "backend/utils/task.ts": `import type { Task } from '~~/app/utils/task'`,
    },
    rules: [noAppCodeInServer, noAppTypesInServer, noServerUtilsInApp],
  });
  expect(result.diagnostics.map(({ code }) => code).sort()).toEqual(["NUXT0075", "NUXT0108"]);
});

test("uses each runtime's alias map for the same specifiers", async () => {
  const manifest = {
    nuxtVersion: "4.6.4",
    appDir: "app",
    layers: [{ root: ".", srcDir: "app", serverDir: "server", priority: 0 }],
    aliases: { "#backend": "app/utils", "#frontend": "server/utils", "#app-only": "app/utils" },
    nitroAliases: { "#backend": "server/utils", "#frontend": "app/utils" },
  };
  const result = await runProjectFixture({
    framework: "nuxt",
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify(manifest),
      "app/utils/price.ts": `import '#backend/price'\nimport '#frontend/price'\nexport const width = () => window.innerWidth`,
      "server/utils/price.ts": `import '#backend/price'\nimport '#frontend/price'\nimport '#app-only/price'`,
      "server/utils/types.ts": `import type { Price } from '#frontend/price'`,
    },
    rules: [noAppCodeInServer, noAppTypesInServer, noServerUtilsInApp],
  });
  expect(
    result.diagnostics
      .map(({ code, range }) => `${code}:${range?.line}`)
      .sort((left, right) => left.localeCompare(right)),
  ).toEqual(["NUXT0075:2", "NUXT0108:2", "NUXT0109:1"]);
});

test.each([
  ["server/api/cart.get.ts", `import { formatPrice } from '~~/shared/utils/format'`],
  ["server/api/cart.get.ts", `import { formatPrice } from '#shared/utils/format'`],
  ["server/api/cart.get.ts", `import { tax } from '../utils/tax'`],
  ["server/api/cart.get.ts", `import { tax } from '#server/utils/tax'`],
  ["server/api/cart.get.ts", `import { useNuxtApp } from '#app'`],
  ["server/api/cart.get.ts", `import { routes } from '#build/routes'`],
  ["server/api/cart.get.ts", `import { ref } from 'vue'`],
  ["server/api/cart.get.ts", `import countries from '~/assets/countries.json'`],
  ["server/api/cart.get.spec.ts", `import { formatPrice } from '~/utils/format'`],
  [
    "app/pages/index.vue",
    `<script setup lang="ts">\nimport { formatPrice } from '~/utils/format'\n</script>`,
  ],
  ["shared/utils/price.ts", `import { formatPrice } from '~/utils/format'`],
  ["nuxt.config.ts", `import { formatPrice } from './app/utils/format'`],
])("ignores %s: %s", async (file, source) => {
  expect(await run({ "server/utils/tax.ts": "export const tax = 0.2", [file]: source })).toEqual(
    [],
  );
});

test("puts runtime imports in recommended and type-only imports in strict", () => {
  expect(nuxtRulePack.presets.recommended).toContain(noAppCodeInServer.meta.id);
  expect(nuxtRulePack.presets.recommended).not.toContain(noAppTypesInServer.meta.id);
  expect(nuxtRulePack.presets.strict).toEqual(
    expect.arrayContaining([noAppCodeInServer.meta.id, noAppTypesInServer.meta.id]),
  );
});

async function why(files: Record<string, string>) {
  const result = await runProjectFixture({
    framework: "nuxt",
    files,
    rules: [noAppCodeInServer],
  });
  return result.diagnostics.map((diagnostic) => diagnostic.why);
}

test.each([
  [
    "import { useState as state } from '#imports'; export const price = () => state('price')",
    "useState",
  ],
  [
    "export const price = () => useState('price'); export const apply = (useState: () => number) => useState()",
    "useState",
  ],
  [
    "export const price = () => window.innerWidth; export const apply = (window: number) => window",
    "window",
  ],
])("finds app evidence in %s", async (source, evidence) => {
  expect(
    await why({
      "app/utils/price.ts": source,
      "server/api/price.ts": "import { price } from '~/utils/price'",
    }),
  ).toEqual([expect.stringContaining(evidence)]);
});

test.each([
  "import { ref } from 'vue'; export const price = () => ref(2).value",
  "import { useRuntimeConfig } from '#imports'; export const price = () => useRuntimeConfig()",
])("allows Nitro-safe explicit imports in %s", async (source) => {
  expect(
    await why({
      "app/utils/price.ts": source,
      "server/api/price.ts": "import { price } from '~/utils/price'",
    }),
  ).toEqual([]);
});

test.each([
  [
    "a zod schema",
    `import { z } from 'zod'\nimport { httpUrlSchema } from './validation'\nexport const adminUsersQuerySchema = z.object({ search: z.string().max(100).default(''), url: httpUrlSchema })`,
  ],
  [
    "constants and a pure function",
    `export const ASSETS_BUCKET = 'assets'\nexport function mediaMeta(file: { size: number }) {\n  return { kb: Math.round(file.size / 1024) }\n}`,
  ],
  [
    "names that only look like browser globals",
    `export function frame(window: number[], location = 'eu') {\n  const document = { window, location }\n  return { ...document, size: window.length }\n}\nexport const isServer = typeof window === 'undefined'`,
  ],
  [
    "type-only Vue imports and runtime config",
    `import type { Ref } from 'vue'\nexport type Price = Ref<number>\nexport const currency = () => useRuntimeConfig().public.currency`,
  ],
])("ignores server imports of pure app modules: %s", async (_name, source) => {
  expect(
    await why({
      "utils/validation.ts":
        "import { z } from 'zod'\nexport const httpUrlSchema = z.string().url()",
      "utils/admin-validation.ts": source,
      "server/api/admin/users.ts": `import { adminUsersQuerySchema } from '~/utils/admin-validation'`,
      "nuxt.config.ts": "export default defineNuxtConfig({ ssr: true })",
      "app.vue": "<template><NuxtPage /></template>",
    }),
  ).toEqual([]);
});

test.each([
  [
    "imports vue (inject)",
    `import { inject } from 'vue'\nexport const count = () => inject('count')`,
  ],
  ["imports #app", `import { useNuxtApp } from '#app'\nexport const app = () => useNuxtApp()`],
  [
    "imports pinia",
    `import { defineStore } from 'pinia'\nexport const useCart = defineStore('cart', {})`,
  ],
  ["calls useState()", `export const useCart = () => useState('cart', () => [])`],
  ["calls computed()", `export const total = (items: number[]) => computed(() => items.length)`],
  [
    "reads the browser global localStorage",
    `export const token = () => localStorage.getItem('token')`,
  ],
])("reports a server import of an app module that %s", async (reason, source) => {
  expect(
    await why({
      "app/utils/cart.ts": source,
      "server/api/cart.get.ts": `import { useCart } from '~/utils/cart'`,
    }),
  ).toEqual([
    expect.stringContaining(`~/utils/cart resolves to app/utils/cart.ts, which ${reason}.`),
  ]);
});

test("names the app module that uses an app-only API through pure-looking imports", async () => {
  expect(
    await why({
      "app/utils/tune-signals.ts": `import { sum } from './math'\nexport const summarize = (frames: number[]) => sum(frames)`,
      "app/utils/math.ts": `import { usePrefs } from '~/composables/prefs'\nexport const sum = (values: number[]) => values.reduce((a, b) => a + b, usePrefs().offset)`,
      "app/composables/prefs.ts": `export const usePrefs = () => useState('prefs', () => ({ offset: 0 }))`,
      "server/api/tune-data.get.ts": `import { summarize } from '~~/app/utils/tune-signals'`,
    }),
  ).toEqual([
    expect.stringContaining(
      "~~/app/utils/tune-signals resolves to app/utils/tune-signals.ts, which imports app/utils/math.ts -> app/composables/prefs.ts, which calls useState().",
    ),
  ]);
});

test("Ojansen/co-driver server/api/tune-data.get.ts:5 imports an app type next to a pure app value", async () => {
  const diagnostics = await run({
    "app/utils/tune-signals.ts": `export interface FrameAggregates { laps: number }\nexport function summarizeFrames(frames: unknown[]): FrameAggregates { return { laps: frames.length } }\n`,
    "app/utils/histogram-core.ts": `export type BinnedValues = number[]\n`,
    "server/api/tune-data.get.ts": `import { summarizeFrames, type FrameAggregates } from '~~/app/utils/tune-signals'\nimport type { BinnedValues } from '~~/app/utils/histogram-core'\nexport default defineEventHandler(() => ({ signals: summarizeFrames([]) as FrameAggregates, bins: [] as BinnedValues }))\n`,
  });
  expect(diagnostics).toEqual([
    { code: "NUXT0109", file: "server/api/tune-data.get.ts" },
    { code: "NUXT0109", file: "server/api/tune-data.get.ts" },
  ]);
});

test("nuxt/hackernews server/api/hn/feeds.get.ts:2 imports a root utils/ module when app/ is the source directory", async () => {
  const diagnostics = await run(
    {
      "app/app.vue": "<template><NuxtPage /></template>",
      "utils/api.ts": `// Shared between app & server\nexport const feedsInfo = { news: { title: 'News', pages: 10 } }\nexport const validFeeds = Object.keys(feedsInfo)\n`,
      "server/api/hn/feeds.get.ts": `import type { feedsInfo } from '~~/utils/api'\nimport { validFeeds } from '~~/utils/api'\nexport default defineEventHandler(() => validFeeds as Array<keyof typeof feedsInfo>)\n`,
      "server/api/cart.get.ts": `import type { Cents } from '~/utils/format'\n`,
    },
    { nuxt: "^4.7.0" },
  );
  expect(diagnostics).toEqual([{ code: "NUXT0109", file: "server/api/cart.get.ts" }]);
});

test("keeps root utils/ as app code in a Nuxt 3 app with an app/ directory", async () => {
  const diagnostics = await run(
    {
      "app/router.options.ts": "export default {}",
      "utils/format.ts":
        "export const formatPrice = (cents: number) => `${useNuxtApp().$currency}${cents}`",
      "server/api/cart.get.ts": `import type { Cents } from '~~/utils/format'\n`,
    },
    { nuxt: "3.17.7" },
  );
  expect(diagnostics).toEqual([{ code: "NUXT0109", file: "server/api/cart.get.ts" }]);
});
