import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import {
  noServerTypesInApp,
  noServerUtilsInApp,
} from "../../../src/rule-packs/nuxt/rules/nuxt/no-server-utils-in-app.ts";
import nuxtRulePack from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

const serverUtils = {
  "server/utils/pricing.ts": "export const formatPrice = (cents: number) => String(cents)",
};

async function run(files: Record<string, string>, dependencies?: Record<string, string>) {
  const result = await runProjectFixture({
    framework: "nuxt",
    dependencies,
    files: { ...serverUtils, ...files },
    rules: [noServerUtilsInApp, noServerTypesInApp],
  });
  return result.diagnostics.map((diagnostic) => ({
    code: diagnostic.code,
    file: fixturePath(diagnostic.file),
    line: diagnostic.range?.line,
  }));
}

function fixturePath(file: string | undefined) {
  return file?.replace(/^.*\/(?:vue-doctor|vite-doctor-fixture)-[^/]+\//, "");
}

test("terminates recursive types and still finds a server dependency on another branch", async () => {
  const diagnostics = await run({
    "server/types.ts": `
      const value = { id: 1 }
      type Value = typeof value
      export type Folder = { children: Folder[] }
      export interface Plain { child: PlainChild }
      type PlainChild = { parent: Plain }
      interface Derived { child: DerivedChild; value: Value }
      type DerivedChild = { parent: Derived }
      export type { Derived, DerivedChild }
    `,
    "app/types.ts": `import type { Folder } from '../server/types'
import type { Plain } from '../server/types'
import type { Derived, DerivedChild } from '../server/types'`,
  });
  expect(diagnostics).toEqual([
    { code: "NUXT0076", file: "app/types.ts", line: 1 },
    { code: "NUXT0076", file: "app/types.ts", line: 2 },
  ]);
});

test("requires a proven server value for typeof queries", async () => {
  const diagnostics = await run({
    "shared/defaults.ts": "export const defaults = { id: 1 }",
    "server/defaults.ts": "export const defaults = { id: 2 }",
    "server/types.ts": `
      import { defaults as shared } from '../shared/defaults'
      import { defaults as server } from './defaults'
      import * as ns from './defaults'
      export type Shared = typeof shared
      export type SharedInline = typeof import('../shared/defaults').defaults
      export type RuntimeGlobal = typeof Math
      export type Shadowed = (server: number) => typeof server
      export type Server = typeof server
      export type ServerInline = typeof import('./defaults').defaults
      export type ServerNamespace = typeof ns.defaults.id
    `,
    "app/types.ts": `import type { Shared } from '../server/types'
import type { SharedInline } from '../server/types'
import type { RuntimeGlobal } from '../server/types'
import type { Shadowed } from '../server/types'
import type { Server, ServerInline, ServerNamespace } from '../server/types'`,
  });
  expect(diagnostics).toEqual(
    [1, 2, 3, 4].map((line) => ({ code: "NUXT0076", file: "app/types.ts", line })),
  );
});

test("resolves same-named types and values in the namespace of the reference", async () => {
  const diagnostics = await run({
    "server/local.ts": `
      type router = { elsewhere: boolean }
      const router = { id: 1 }
      const Context = { id: 1 }
      type Context = { port: number }
      export type Router = typeof router
      export type Portable = Context
    `,
    "server/exported.ts": `
      type router = { elsewhere: boolean }
      export const router = { id: 1 }
      const Context = { id: 1 }
      export interface Context { port: number }
      export const Merged = { id: 1 }
      export interface Merged { port: number }
    `,
    "server/barrel.ts": `export { router as endpoint, type Context, Merged } from './exported'`,
    "server/imported.ts": `
      import type { endpoint, Context, Merged } from './barrel'
      export type Router = typeof endpoint
      export type Portable = Context
      export type MergedValue = typeof Merged
      export type MergedType = Merged
      export type Inline = typeof import('./barrel').Merged
    `,
    "app/types.ts": `import type { Router } from '../server/local'
import type { Portable } from '../server/local'
import type { Router as ImportedRouter, MergedValue, Inline } from '../server/imported'
import type { Portable as ImportedPortable } from '../server/imported'
import type { MergedType } from '../server/imported'
import type { router } from '../server/exported'
import type { Context } from '../server/exported'
export type DirectValue = typeof router`,
  });
  expect(diagnostics).toEqual(
    [2, 4, 5, 7].map((line) => ({ code: "NUXT0076", file: "app/types.ts", line })),
  );
});

test("reuses completed origin lookups for repeated type references", async () => {
  const shapes = Array.from(
    { length: 8 },
    (_, index) => `type Shape${index + 1} = { left: Shape${index}; right: Shape${index} }`,
  ).join("\n");
  const diagnostics = await run({
    "server/types.ts": `
      const router = { id: 1 }
      type Server = typeof router
      type Shape0 = string
      ${shapes}
      export type Portable = { input: Shape8 }
      export type Derived = { input: Shape8; output: Server }
    `,
    "app/types.ts": `import type { Derived } from '../server/types'
import type { Portable } from '../server/types'`,
  });
  expect(diagnostics).toEqual([{ code: "NUXT0076", file: "app/types.ts", line: 2 }]);
});

test("continues past star exports that do not supply the requested name", async () => {
  const diagnostics = await run({
    "shared/types.ts": "export interface Shared { id: number }",
    "server/cycle.ts": "export * from './index'",
    "server/index.ts": `export * from '../shared/types'\nexport * from './cycle'\nexport * from './router'`,
    "server/router.ts": "const router = { id: 1 }; export type Router = typeof router",
    "app/types.ts": `import type { Router } from '../server/index'
import type { Shared } from '../server/index'`,
  });
  expect(diagnostics).toEqual([{ code: "NUXT0076", file: "app/types.ts", line: 2 }]);
});

test("prefers explicit exports over same-named star exports", async () => {
  const diagnostics = await run({
    "shared/contracts.ts": `
      export interface Router { port: number }
      export interface Merged { fallback: boolean }
    `,
    "server/index.ts": `
      export * from '../shared/contracts'
      export const Router = { id: 1 }
      export const Merged = { id: 1 }
      export interface Merged { port: number }
    `,
    "server/barrel.ts": "export * from './index'",
    "app/types.ts": `import type { Router } from '../server/index'
import type { Router as ThroughStar } from '../server/barrel'
import type { Merged } from '../server/index'
export type Direct = typeof Router
export type Indirect = typeof ThroughStar
export type Portable = Merged`,
  });
  expect(diagnostics).toEqual([{ code: "NUXT0076", file: "app/types.ts", line: 3 }]);
});

test("resolves JavaScript specifiers to TypeScript sources for server types", async () => {
  const diagnostics = await run({
    "server/router.ts": "const router = { id: 1 }; export type Router = typeof router",
    "server/defaults.mts": "export const defaults = { id: 2 }",
    "server/types.ts": "export type Defaults = typeof import('./defaults.mjs').defaults",
    "app/types.ts": `import type { Router } from '../server/router.js'
import type { Defaults } from '../server/types'`,
  });
  expect(diagnostics).toEqual([]);
});

test("recognizes default server value expressions, but not default interfaces", async () => {
  const diagnostics = await run({
    "server/router.ts": "export default { id: 1 }",
    "server/types.ts": `import router from './router'; export type Router = typeof router`,
    "server/shape.ts": "export default interface Shape { id: number }",
    "app/types.ts": `import type router from '../server/router'
import type { Router } from '../server/types'
import type Shape from '../server/shape'`,
  });
  expect(diagnostics).toEqual([{ code: "NUXT0076", file: "app/types.ts", line: 3 }]);
});

test.each([
  [
    "app/components/PriceTag.vue",
    `<script setup lang="ts">\nimport { formatPrice } from '~~/server/utils/pricing'\n</script>`,
  ],
  [
    "app/components/PriceTag.vue",
    `<script setup lang="ts">\nimport { formatPrice } from '@@/server/utils/pricing'\n</script>`,
  ],
  ["app/composables/usePrice.ts", `import { formatPrice } from '../../server/utils/pricing'`],
  [
    "app/pages/index.vue",
    `<script setup lang="ts">\nconst { formatPrice } = await import('~~/server/utils/pricing')\n</script>`,
  ],
  ["app/utils/price.ts", `export { formatPrice } from '~~/server/utils/pricing'`],
  ["app/utils/price.ts", `export * from '~~/server/utils/pricing'`],
  ["app/plugins/db.ts", `import '~~/server/utils/pricing'`],
  ["app/utils/price.ts", `import { formatPrice, type Price } from '~~/server/utils/pricing'`],
  ["shared/utils/price.ts", `import { formatPrice } from '../../server/utils/pricing'`],
  ["app/utils/db.ts", `import { db } from '~~/server/database/client'`],
])("reports runtime server imports in %s: %s", async (file, source) => {
  const diagnostics = await run({ [file]: source });
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toMatchObject({ code: "NUXT0075", file });
});

test("points at the import source inside a Vue SFC", async () => {
  const diagnostics = await run({
    "app/components/PriceTag.vue": `<template><span /></template>\n<script setup lang="ts">\nconst props = defineProps<{ cents: number }>()\nimport { formatPrice } from '~~/server/utils/pricing'\n</script>`,
  });
  expect(diagnostics).toEqual([{ code: "NUXT0075", file: "app/components/PriceTag.vue", line: 4 }]);
});

test.each([
  `import type { Price } from '~~/server/utils/pricing'`,
  `import { type Price, type Currency } from '~~/server/utils/pricing'`,
  `export type { Price } from '~~/server/utils/pricing'`,
])("reports type-only server imports separately: %s", async (source) => {
  const diagnostics = await run({ "app/utils/price.ts": source });
  expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0076"]);
});

test("resolves ~/server against a Nuxt 3 root srcDir", async () => {
  const diagnostics = await run(
    {
      "components/PriceTag.vue": `<script setup lang="ts">\nimport { formatPrice } from '~/server/utils/pricing'\n</script>`,
    },
    { nuxt: "^3.17.0" },
  );
  expect(diagnostics).toMatchObject([{ code: "NUXT0075", file: "components/PriceTag.vue" }]);
});

test("keeps root pages as app code when app/ only contains router options", async () => {
  const diagnostics = await run(
    {
      "app/router.options.ts": "export default {}",
      "pages/index.vue": `<script setup lang="ts">\nimport { formatPrice } from '../server/utils/pricing'\n</script>`,
    },
    { nuxt: "4.7.0" },
  );
  expect(diagnostics).toEqual([{ code: "NUXT0075", file: "pages/index.vue", line: 2 }]);
});

test("reports server utils from an auto-registered layer", async () => {
  const diagnostics = await run({
    "layers/billing/server/utils/tax.ts": "export const tax = 0.2",
    "layers/billing/app/components/Tax.vue": `<script setup lang="ts">\nimport { tax } from '~~/server/utils/tax'\n</script>`,
    "app/pages/index.vue": `<script setup lang="ts">\nimport { tax } from '../../layers/billing/server/utils/tax'\n</script>`,
  });
  expect(diagnostics).toMatchObject([
    { code: "NUXT0075", file: "app/pages/index.vue" },
    { code: "NUXT0075", file: "layers/billing/app/components/Tax.vue" },
  ]);
});

test.each([
  ["server/api/price.get.ts", `import { formatPrice } from '../utils/pricing'`],
  ["server/routes/feed.ts", `import { formatPrice } from '~~/server/utils/pricing'`],
  ["layers/billing/server/api/tax.ts", `import { tax } from '../utils/tax'`],
  [
    "app/components/PriceTag.vue",
    `<script setup lang="ts">\nimport { formatPrice } from '~~/shared/utils/format-price'\n</script>`,
  ],
  [
    "app/components/PriceTag.vue",
    `<script setup lang="ts">\nimport { formatPrice } from '#shared/utils/format-price'\n</script>`,
  ],
  ["app/utils/price.ts", `import { useServer } from '~/composables/server/useServer'`],
  ["app/utils/price.ts", `import { createServer } from 'node:http'`],
  ["app/utils/price.ts", `import { formatPrice } from 'server/utils/pricing'`],
  ["app/components/PriceTag.spec.ts", `import { formatPrice } from '~~/server/utils/pricing'`],
  ["tests/pricing.test.ts", `import { formatPrice } from '~~/server/utils/pricing'`],
  ["nuxt.config.ts", `import { formatPrice } from './server/utils/pricing'`],
  ["modules/pricing.ts", `import { formatPrice } from '../server/utils/pricing'`],
])("ignores %s: %s", async (file, source) => {
  expect(await run({ [file]: source })).toEqual([]);
});

test.each([
  `import type { Handler } from '~~/server/api/price.get'`,
  `import { type Handler } from '~~/server/routes/feed'`,
  `export type { Handler } from '~~/server/plugins/db'`,
])("reports type-only imports from Nuxt-protected directories: %s", async (source) => {
  const diagnostics = await run({ "app/utils/price.ts": source });
  expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0076"]);
});

test.each([
  `import { handler } from '~~/server/api/price.get'`,
  `import { route } from '../../server/routes/feed'`,
  `import { auth } from '~~/server/middleware/auth'`,
  `import plugin from '~~/server/plugins/db'`,
  `import { handler } from '#server/api/price.get'`,
])("leaves imports Nuxt 4.4 import protection already blocks to Nuxt: %s", async (source) => {
  expect(await run({ "app/utils/price.ts": source }, { nuxt: "4.4.0" })).toEqual([]);
});

test("resolves custom serverDir and aliases from the Nuxt manifest", async () => {
  const manifest = {
    nuxtVersion: "4.0.0",
    vueVersion: "3.5.0",
    rootDir: "/fixture",
    srcDir: "app",
    appDir: "app",
    buildDir: ".nuxt",
    autoImports: [],
    components: [],
    modules: [],
    layers: [
      { root: ".", srcDir: "app", serverDir: "backend", priority: 0 },
      {
        root: "layers/billing",
        srcDir: "layers/billing/app",
        serverDir: "layers/billing/server",
        aliases: { "~": "../.." },
        priority: 1,
      },
    ],
    aliases: { "#db": "backend/database" },
    routeRules: {},
    serverHandlers: [],
  };
  const result = await runProjectFixture({
    framework: "nuxt",
    dependencies: { nuxt: "4.4.0" },
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify(manifest),
      "app/utils/a.ts": `import { db } from '#db/client'`,
      "app/utils/b.ts": `import { price } from '~~/backend/utils/pricing'`,
      "app/utils/c.ts": `import { price } from '~~/server/utils/pricing'`,
      "app/utils/d.ts": `import { handler } from '~~/backend/api/price'`,
      "layers/billing/app/utils/e.ts": `import { price } from "~/server/utils/pricing"`,
      "layers/billing/server/utils/pricing.ts": "export const price = 1",
      "backend/utils/e.ts": `import { db } from '#db/client'`,
    },
    rules: [noServerUtilsInApp],
  });
  const files = result.diagnostics.map((diagnostic) => fixturePath(diagnostic.file));
  expect(files).toHaveLength(3);
  expect(files).toEqual(
    expect.arrayContaining(["app/utils/a.ts", "app/utils/b.ts", "layers/billing/app/utils/e.ts"]),
  );
});

test("puts runtime imports in recommended and type-only imports in strict", () => {
  expect(nuxtRulePack.presets.recommended).toContain(noServerUtilsInApp.meta.id);
  expect(nuxtRulePack.presets.recommended).not.toContain(noServerTypesInApp.meta.id);
  expect(nuxtRulePack.presets.strict).toEqual(
    expect.arrayContaining([noServerUtilsInApp.meta.id, noServerTypesInApp.meta.id]),
  );
});

test.each(["~", "@", "~~", "@@"])(
  "resolves relative %s layer overrides from the importer and preserves absolute overrides",
  async (alias) => {
    const manifest = {
      nuxtVersion: "4.0.0",
      rootDir: "/fixture",
      srcDir: "app",
      appDir: "app",
      buildDir: ".nuxt",
      autoImports: [],
      components: [],
      modules: [],
      routeRules: {},
      serverHandlers: [],
      aliases: { "~": "app", "@": "app", "~~": ".", "@@": "." },
      layers: [
        { root: ".", srcDir: "app", serverDir: "server", priority: 0 },
        {
          root: "layers/billing",
          srcDir: "layers/billing/app",
          serverDir: "layers/billing/server",
          aliases: { [alias]: "." },
          priority: 1,
        },
        {
          root: "layers/absolute",
          srcDir: "layers/absolute/app",
          aliases: { [alias]: "/external" },
          priority: 2,
        },
        { root: "/external", serverDir: "/external/server", priority: 3 },
      ],
    };
    const result = await runProjectFixture({
      framework: "nuxt",
      files: {
        ".nuxt/doctor.manifest.json": JSON.stringify(manifest),
        "layers/billing/app/utils/a.ts": `import { price } from '${alias}/server/utils/pricing'`,
        "layers/billing/app/utils/e.ts": `import { price } from '${alias}/../../server/utils/pricing'`,
        "layers/absolute/app/utils/b.ts": `import { price } from '${alias}/server/utils/pricing'`,
        "layers/billing/shared/utils/c.ts": `import { price } from '~/server/utils/pricing'`,
        "layers/billing/shared/utils/d.ts": `import { price } from '~~/server/utils/pricing'`,
      },
      rules: [noServerUtilsInApp],
    });
    expect(result.diagnostics.map((d) => [fixturePath(d.file), d.message])).toEqual([
      ["layers/absolute/app/utils/b.ts", expect.stringContaining("/external/server/utils/pricing")],
      [
        "layers/billing/app/utils/e.ts",
        expect.stringContaining("resolves to layers/billing/server/utils/pricing,"),
      ],
      [
        "layers/billing/shared/utils/d.ts",
        expect.stringContaining("resolves to server/utils/pricing,"),
      ],
    ]);
  },
);

test.each([
  ["app/composables/usePrice.ts", `import { formatPrice } from '#server/utils/pricing'`],
  [
    "app/pages/index.vue",
    `<script setup lang="ts">\nconst m = await import('#server/utils/pricing')\n</script>`,
  ],
  ["shared/utils/price.ts", `export { formatPrice } from '#server/utils/pricing'`],
])("reports #server imports, which resolve before Nuxt checks them: %s", async (file, source) => {
  const diagnostics = await run({ [file]: source });
  expect(diagnostics).toMatchObject([{ code: "NUXT0075", file }]);
});

test.each([
  ["app/plugins/audit.server.ts", `import { formatPrice } from '#server/utils/pricing'`],
  ["app/plugins/audit.server.ts", `import type { Price } from '#server/utils/pricing'`],
  [
    "layers/base/app/plugins/audit.server.ts",
    `import { formatPrice } from '~~/server/utils/pricing'`,
  ],
])(
  "leaves server-only app files alone, which Nuxt builds only for the server: %s",
  async (file, source) => {
    expect(await run({ [file]: source })).toEqual([]);
  },
);

test("reports server imports in .server.vue components imported by path", async () => {
  const file = "app/components/Report.server.vue";
  const diagnostics = await run({
    "app/app.vue": `<script setup>
import Report from './components/Report.server.vue'
</script>
<template><Report /></template>`,
    [file]: `<script setup>
import { formatPrice } from '../../server/utils/pricing'
</script>
<template>{{ formatPrice(123) }}</template>`,
  });
  expect(diagnostics).toEqual([{ code: "NUXT0075", file, line: 2 }]);
});

test("leaves a .server.vue component resolved by Nuxt alone", async () => {
  expect(
    await run({
      "app/app.vue": `<template><AdminReport /></template>`,
      "app/components/admin/Report.server.vue": `<script setup>
import { formatPrice } from '#server/utils/pricing'
</script>
<template>{{ formatPrice(123) }}</template>`,
    }),
  ).toEqual([]);
});

test("reports server imports in server plugins also imported by path", async () => {
  const file = "app/plugins/audit.server.ts";
  const diagnostics = await run({
    "app/app.vue": `<script setup>
import { price } from './plugins/audit.server'
</script>
<template>{{ price }}</template>`,
    [file]: `import { formatPrice } from '#server/utils/pricing'
export const price = formatPrice(123)
export default defineNuxtPlugin(() => {})`,
  });
  expect(diagnostics).toEqual([{ code: "NUXT0075", file, line: 1 }]);
});

test.each([
  ["no client importer", {}],
  [
    "a type-only client importer",
    {
      "app/app.vue": `<script setup lang="ts">
import type { Audit } from './plugins/audit.server'
</script>`,
    },
  ],
  [
    "a direct client importer",
    {
      "app/app.vue": `<script setup>
import { audit } from './plugins/audit.server'
audit()
</script>`,
    },
  ],
  [
    "a transitive client importer",
    {
      "app/app.vue": `<script setup>
import { consume } from './plugins/consumer.server'
consume()
</script>`,
    },
  ],
] as const)("checks a server plugin chain with %s", async (scenario, clientFiles) => {
  const file = "app/plugins/audit.server.ts";
  const diagnostics = await run({
    "server/utils/pricing.ts": `${serverUtils["server/utils/pricing.ts"]}\nexport type Price = number`,
    [file]: `import { formatPrice } from '#server/utils/pricing'
import type { Price } from '#server/utils/pricing'
export type Audit = Price
export const audit = () => formatPrice(100)
export default defineNuxtPlugin(() => { audit() })`,
    "app/plugins/consumer.server.ts": `import { audit } from './audit.server'
export const consume = () => audit()
export default defineNuxtPlugin(consume)`,
    ...clientFiles,
  });
  expect(diagnostics).toEqual(
    scenario === "a direct client importer" || scenario === "a transitive client importer"
      ? [
          { code: "NUXT0075", file, line: 1 },
          { code: "NUXT0076", file, line: 2 },
        ]
      : [],
  );
});

test("terminates a cycle of server-only app entries", async () => {
  const diagnostics = await run({
    "app/plugins/audit.server.ts": `import { consume } from './consumer.server'
import { formatPrice } from '#server/utils/pricing'
export const audit = () => formatPrice(100)
export default defineNuxtPlugin(consume)`,
    "app/plugins/consumer.server.ts": `import { audit } from './audit.server'
export const consume = () => audit()
export default defineNuxtPlugin(() => {})`,
  });
  expect(diagnostics).toEqual([]);
});

test.each([
  ["explicit client mode", "config", "client", true],
  ["explicit all mode", "config", "all", true],
  ["explicit server mode", "config", "server", false],
  ["duplicate modes with server first", "duplicates", "server", false],
  ["duplicate modes with client first", "duplicates", "client", true],
  ["a dynamic mode", "config", "dynamic", true],
  ["an auto-registered layer's client mode", "layer", "client", true],
  ["a resolved client mode", "manifest", "client", true],
  ["a resolved server mode", "manifest", "server", false],
] as const)("checks a server plugin chain with %s", async (_scenario, source, mode, reports) => {
  const root = source === "layer" ? "layers/audit/" : "";
  const audit = `${root}app/plugins/audit.server.ts`;
  const consumer = `${root}app/plugins/consumer.server.ts`;
  const configMode = source === "manifest" ? (mode === "server" ? "client" : "server") : mode;
  const config = `export default defineNuxtConfig({
    plugins: [{ src: '~/plugins/consumer.server.ts', mode: ${
      configMode === "dynamic" ? "process.env.PLUGIN_MODE" : JSON.stringify(configMode)
    } }${
      source === "duplicates"
        ? `, { src: '~~/app/plugins/consumer.server.ts', mode: '${mode === "server" ? "client" : "server"}' }`
        : ""
    }]
  })`;
  const manifest = {
    generatedAt: new Date(Date.now() + 10_000).toISOString(),
    appDir: "app",
    appRegistrationIgnore: { patterns: [], layerRoots: ["."], fileHash: null },
    appRegistration: { plugins: { directories: [], files: [audit, consumer] } },
    resolvedPlugins: [
      { file: audit, mode: "server" },
      { file: consumer, mode },
    ],
  };
  const diagnostics = await run({
    [`${root}nuxt.config.ts`]: config,
    ...(source === "manifest" ? { ".nuxt/doctor.manifest.json": JSON.stringify(manifest) } : {}),
    [`${root}server/utils/pricing.ts`]: serverUtils["server/utils/pricing.ts"],
    [audit]: `import { formatPrice } from '#server/utils/pricing'
export const audit = () => formatPrice(100)
export default defineNuxtPlugin(() => { audit() })`,
    [consumer]: `import { audit } from './audit.server'
import { formatPrice } from '#server/utils/pricing'
export default defineNuxtPlugin(() => { audit(); formatPrice(200) })`,
  });
  expect(diagnostics).toEqual(
    reports
      ? [
          { code: "NUXT0075", file: audit, line: 1 },
          { code: "NUXT0075", file: consumer, line: 2 },
        ]
      : [],
  );
});

test.each([
  "app/plugins/audit.client.ts",
  "app/plugins/nested/index.server.ts",
  "app/utils/audit.server.ts",
])("still reports %s, which the client build can include", async (file) => {
  const source = `import { formatPrice } from '#server/utils/pricing'`;
  expect(await run({ [file]: source })).toMatchObject([{ code: "NUXT0075", file }]);
});

test.each([
  `if (import.meta.server) {\n  const { formatPrice } = await import('#server/utils/pricing')\n}`,
  `if (!import.meta.client) {\n  await import('#server/utils/pricing')\n}`,
  `if (process.server) {\n  await import('#server/utils/pricing')\n}`,
  `if (import.meta.client) {\n  console.log('client')\n} else {\n  await import('#server/utils/pricing')\n}`,
  `const m = import.meta.server ? await import('#server/utils/pricing') : undefined`,
  `async function load() {\n  if (import.meta.client) return\n  await import('#server/utils/pricing')\n}`,
])("leaves import() behind build-time server guards alone: %s", async (code) => {
  const diagnostics = await run({
    "app/pages/index.vue": `<script setup lang="ts">\n${code}\n</script>`,
  });
  expect(diagnostics).toEqual([]);
});

test.each([
  `if (import.meta.client) {\n  await import('#server/utils/pricing')\n}`,
  `if (typeof window === 'undefined') {\n  await import('../../server/utils/pricing')\n}`,
  `if (typeof document !== 'undefined') {\n  console.log('client')\n} else {\n  await import('#server/utils/pricing')\n}`,
  `import { formatPrice } from '#server/utils/pricing'\nif (import.meta.server) formatPrice(1)`,
])("still reports server imports the client build can reach: %s", async (code) => {
  const diagnostics = await run({
    "app/pages/index.vue": `<script setup lang="ts">\n${code}\n</script>`,
  });
  expect(diagnostics).toMatchObject([{ code: "NUXT0075", file: "app/pages/index.vue" }]);
});

test("reports type-only #server imports separately", async () => {
  const diagnostics = await run({
    "app/utils/price.ts": `import type { Price } from '#server/utils/pricing'`,
  });
  expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0076"]);
});

test("resolves #server through the manifest alias", async () => {
  const manifest = {
    nuxtVersion: "4.5.0",
    rootDir: "/fixture",
    srcDir: "app",
    appDir: "app",
    buildDir: ".nuxt",
    autoImports: [],
    components: [],
    modules: [],
    routeRules: {},
    serverHandlers: [],
    aliases: { "#server": "backend" },
    layers: [{ root: ".", srcDir: "app", serverDir: "backend", priority: 0 }],
  };
  const result = await runProjectFixture({
    framework: "nuxt",
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify(manifest),
      "backend/utils/pricing.ts": "export const price = 1",
      "app/utils/a.ts": `import { price } from '#server/utils/pricing'`,
    },
    rules: [noServerUtilsInApp],
  });
  expect(result.diagnostics.map((d) => [fixturePath(d.file), d.message])).toEqual([
    ["app/utils/a.ts", expect.stringContaining("resolves to backend/utils/pricing,")],
  ]);
});

async function runWithNuxt(version: string, files: Record<string, string>) {
  const result = await runProjectFixture({
    framework: "nuxt",
    dependencies: { nuxt: version },
    files: { ...serverUtils, ...files },
    rules: [noServerUtilsInApp, noServerTypesInApp],
  });
  return result.diagnostics.map((diagnostic) => ({
    code: diagnostic.code,
    file: fixturePath(diagnostic.file),
  }));
}

const protectedImport = {
  "server/api/price.get.ts": "export const handler = () => 1",
  "app/utils/price.ts": `import { handler } from '~~/server/api/price.get'`,
};

test("reports protected server directories on Nuxt before 4.4 with an app/ srcDir", async () => {
  expect(await runWithNuxt("4.3.1", protectedImport)).toEqual([
    { code: "NUXT0075", file: "app/utils/price.ts" },
  ]);
});

test.each(["4.4.0", "4.6.4"])("leaves protected server directories to Nuxt %s", async (version) => {
  expect(await runWithNuxt(version, protectedImport)).toEqual([]);
});

test("leaves protected server directories to Nuxt 3 with a root srcDir", async () => {
  expect(
    await runWithNuxt("3.21.2", {
      "server/api/price.get.ts": "export const handler = () => 1",
      "utils/price.ts": `import { handler } from '~/server/api/price.get'`,
    }),
  ).toEqual([]);
});

test("NationalGenomicsInfrastructure/ngi-firn app/plugins/trpc.ts:2 types the client from typeof the router", async () => {
  const diagnostics = await run({
    "server/trpc/routers/index.ts": `import { router } from '../init'\nexport const firnRouter = router({})\n\n// export type definition of API\nexport type FirnRouter = typeof firnRouter\n`,
    "app/plugins/trpc.ts": `import { createTRPCNuxtClient } from 'trpc-nuxt/client'\nimport type { FirnRouter } from '~~/server/trpc/routers'\nexport default defineNuxtPlugin(() => ({ provide: { trpc: createTRPCNuxtClient<FirnRouter>({ links: [] }) } }))\n`,
  });
  expect(diagnostics).toEqual([]);
});

test("linkcraftstudio/feedlog app/lib/auth-client.ts:8 imports the type of a Better Auth instance", async () => {
  const diagnostics = await run({
    "server/utils/better-auth.ts": `type AuthInstance = ReturnType<typeof betterAuth>\nexport const auth = new Proxy({} as AuthInstance, {})\n`,
    "app/lib/auth-client.ts": `import { customSessionClient } from 'better-auth/client/plugins'\nimport type { auth } from '~~/server/utils/better-auth'\nexport const plugins = [customSessionClient<typeof auth>()]\n`,
  });
  expect(diagnostics).toEqual([]);
});

test("wolfstar-project/wolfstar.rocks app/composables/useGuildSettings.ts:1 imports a type derived from database columns", async () => {
  const diagnostics = await run({
    "server/database/index.ts": `export * from "#server/database/prisma";\nexport * from "#server/database/settings";\n`,
    "server/database/prisma.ts": `export interface UniqueRoleSet { name: string; roles: string[] }\n`,
    "server/database/settings/index.ts": `export * from "#server/database/settings/columns";\nexport * from "#server/database/settings/types";\n`,
    "server/database/settings/columns.ts": `const columns = { prefix: "", language: "" };\ntype ColumnsMap = typeof columns;\ntype StoredKey = keyof ColumnsMap;\nexport type StoredGuildData = {\n  -readonly [Key in StoredKey]: ColumnsMap[Key] extends infer Value ? Value : never;\n};\n`,
    "server/database/settings/types.ts": `import type { StoredGuildData } from "#server/database/settings/columns";\nexport interface GuildData extends Omit<StoredGuildData, "commandsRestrictions"> {\n  commandsRestrictions: string[];\n}\nexport type GuildDataKey = keyof GuildData;\n`,
    "app/composables/useGuildSettings.ts": `import type { GuildData } from "#server/database";\nexport const useGuildSettings = () => useState<GuildData | null>("guild", () => null);\n`,
    "shared/utils/guild-settings-map.ts": `import type { GuildData, GuildDataKey } from "#server/database";\nexport const keys: GuildDataKey[] = [];\nexport type Settings = GuildData;\n`,
    "shared/types/prisma.ts": `import type { UniqueRoleSet } from "#server/database";\nexport type RoleSets = UniqueRoleSet[];\n`,
    "app/utils/roles.ts": `import type { UniqueRoleSet, GuildData } from "#server/database";\nexport type Both = [UniqueRoleSet, GuildData];\n`,
  });
  expect(diagnostics).toEqual([
    { code: "NUXT0076", file: "app/utils/roles.ts", line: 1 },
    { code: "NUXT0076", file: "shared/types/prisma.ts", line: 1 },
  ]);
});

test("nuxt/nuxt.com utils/factory.ts:11 is a root build helper, not app code, when app/ is the source directory", async () => {
  const diagnostics = await run(
    {
      "app/app.vue": "<template><NuxtPage /></template>",
      "server/utils/content/plugins.ts": "export const comarkPlugins = []",
      "utils/factory.ts": `import { comarkPlugins } from '../server/utils/content/plugins'\nexport const createContent = () => comarkPlugins\n`,
      "app/utils/content.ts": `import { comarkPlugins } from '../../server/utils/content/plugins'\n`,
    },
    { nuxt: "^4.7.0" },
  );
  expect(diagnostics).toMatchObject([{ code: "NUXT0075", file: "app/utils/content.ts" }]);
});
