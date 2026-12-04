import { expect, test } from "vite-plus/test";
import type { NuxtDoctorManifest } from "../../../src/core/primitives.ts";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noGlobalRefreshWithoutJustification } from "../../../src/rule-packs/nuxt/rules/nuxt/no-global-refresh-without-justification.ts";

async function severities(file: string, source: string) {
  return fixtureSeverities({ [file]: source });
}

async function fixtureSeverities(files: Record<string, string>) {
  const result = await runRuleFixture({
    rule: noGlobalRefreshWithoutJustification,
    framework: "nuxt",
    files,
  });
  return result.diagnostics.map((diagnostic) => diagnostic.severity);
}

function manifest(evidence: Partial<NuxtDoctorManifest>) {
  return JSON.stringify({
    generatedAt: new Date(Date.now() + 10_000).toISOString(),
    appDir: "app",
    appRegistrationIgnore: { patterns: [], layerRoots: ["."], fileHash: null },
    appRegistration: { plugins: { directories: [], files: [] } },
    ...evidence,
  });
}

test("uses the resolved plugin list instead of the default plugins directory", async () => {
  expect(
    await fixtureSeverities({
      "nuxt.config.ts": "export default defineNuxtConfig({ dir: { plugins: 'startup' } })",
      ".nuxt/doctor.manifest.json": manifest({
        resolvedPlugins: [{ file: "app/startup/main.ts", mode: "all" }],
      }),
      "app/startup/main.ts": `import resync from '../plugins/resync'
export default defineNuxtPlugin(() => {
  refreshNuxtData()
  onSyncComplete(resync)
})`,
      "app/plugins/resync.ts": `export default function resync() { return refreshNuxtData() }`,
    }),
  ).toEqual(["warn", "error"]);
});

test("uses an empty middleware list without disabling plugin path inference", async () => {
  expect(
    await fixtureSeverities({
      "nuxt.config.ts": "export default defineNuxtConfig({ dir: { middleware: 'guards' } })",
      ".nuxt/doctor.manifest.json": manifest({
        resolvedMiddleware: [],
        appRegistration: {
          middleware: {
            directories: [{ path: "app/guards", patterns: ["*.ts"], entries: [] }],
            files: [],
          },
        },
      }),
      "app/middleware/resync.ts": `export default () => refreshNuxtData()`,
      "app/plugins/main.ts": `export default defineNuxtPlugin(() => refreshNuxtData())`,
    }),
  ).toEqual(["warn", "error"]);
});

test("falls back to middleware discovery for files added after prepare", async () => {
  expect(
    await fixtureSeverities({
      ".nuxt/doctor.manifest.json": manifest({
        resolvedMiddleware: [],
        appRegistration: {
          middleware: {
            directories: [{ path: "app/middleware", patterns: ["*.ts"], entries: [] }],
            files: [],
          },
        },
      }),
      "app/middleware/refresh.global.ts": `export default defineNuxtRouteMiddleware(() => refreshNuxtData())`,
    }),
  ).toEqual(["error"]);
});

test("recognizes directory-index plugins in detected layers", async () => {
  expect(
    await fixtureSeverities({
      "nuxt.config.ts": "export default defineNuxtConfig({})",
      "layers/realtime/nuxt.config.ts": "export default defineNuxtConfig({})",
      "layers/realtime/app/plugins/socket/index.ts": `export default defineNuxtPlugin(() => refreshNuxtData())`,
    }),
  ).toEqual(["error"]);
});

test("warns for a global refresh a plugin passes as an event callback (harlan-zw/requestindexing.com layers/pro-gsc/app/plugins/gscdump-realtime.client.ts:157)", async () => {
  expect(
    await severities(
      "app/plugins/gscdump-realtime.client.ts",
      `export default defineNuxtPlugin((nuxtApp) => {
  watch(status, (connected) => {
    if (!connected) return
    const client = createRealtimeClient({
      applyEvent: async event => invalidateAffectedSites(event),
      resync: async () => refreshNuxtData(),
    })
    void client.start()
  }, { immediate: true })
})`,
    ),
  ).toEqual(["warn"]);
});

test("warns for a global refresh in a route middleware's nested callback", async () => {
  expect(
    await severities(
      "app/middleware/sync.global.ts",
      `export default defineNuxtRouteMiddleware(() => {
  onSyncComplete(() => refreshNuxtData())
})`,
    ),
  ).toEqual(["warn"]);
});

test.each([
  [
    "a nested plugin helper that is not auto-registered",
    "app/plugins/realtime/resync.ts",
    `export default function resync() { return refreshNuxtData() }`,
  ],
  [
    "a helper in a plugins directory outside a Nuxt scan root",
    "app/utils/plugins/resync.ts",
    `export default function resync() { return refreshNuxtData() }`,
  ],
  [
    "middleware defined but only used as a deferred callback",
    "app/plugins/realtime/index.ts",
    `const resync = defineNuxtRouteMiddleware(() => refreshNuxtData())
export default defineNuxtPlugin(() => onSyncComplete(resync))`,
  ],
  [
    "a plugin defined but only used as a deferred callback",
    "app/plugins/realtime/index.ts",
    `const resync = defineNuxtPlugin(() => refreshNuxtData())
export default defineNuxtPlugin(() => onSyncComplete(resync))`,
  ],
  [
    "a plugin setup superseded by a spread",
    "app/plugins/realtime/index.ts",
    `const resync = () => refreshNuxtData()
const overrides = { setup: () => onSyncComplete(resync) }
export default defineNuxtPlugin({ setup: resync, ...overrides })`,
  ],
  [
    "a plugin setup superseded by a literal spread",
    "app/plugins/refresh.ts",
    `export default defineNuxtPlugin({ setup: () => refreshNuxtData(), ...{ setup: () => {} } })`,
  ],
  [
    "a plugin setup potentially superseded by a computed key in a spread",
    "app/plugins/refresh.ts",
    `export default defineNuxtPlugin({ setup: () => refreshNuxtData(), ...{ [key]: replacement } })`,
  ],
])("warns for a global refresh in %s", async (_, file, source) => {
  expect(await severities(file, source)).toEqual(["warn"]);
});

test.each([
  [
    "a plugin auto-registered through its directory index",
    "app/plugins/socket/index.ts",
    `const plugin = defineNuxtPlugin(() => refreshNuxtData())
export { plugin as default }`,
  ],
  [
    "an explicit setup after a spread",
    "app/plugins/realtime/index.ts",
    `export default defineNuxtPlugin({ ...overrides, setup: () => refreshNuxtData() })`,
  ],
  [
    "a setup followed by a literal spread that does not overwrite it",
    "app/plugins/refresh.ts",
    `export default defineNuxtPlugin({ setup() { refreshNuxtData() }, ...{ name: 'refresh' } })`,
  ],
  [
    "a setup supplied by a nested literal spread",
    "app/plugins/refresh.ts",
    `export default defineNuxtPlugin({ ...{ ...{ setup: () => refreshNuxtData() } } })`,
  ],
  [
    "a wrapped handler registered at runtime",
    "app/plugins/realtime/index.ts",
    `const handler = defineNuxtRouteMiddleware(() => refreshNuxtData())
export default defineNuxtPlugin(() => addRouteMiddleware('refresh', handler))`,
  ],
  [
    "a function plugin's setup",
    "app/plugins/refresh.ts",
    `export default defineNuxtPlugin(() => refreshNuxtData())`,
  ],
  [
    "an object plugin's setup",
    "app/plugins/refresh.ts",
    `export default defineNuxtPlugin({
  async setup() {
    await refreshNuxtData()
  },
})`,
  ],
  [
    "an object plugin's setup followed by an unrelated numeric key",
    "app/plugins/refresh.ts",
    `export default defineNuxtPlugin({ setup() { refreshNuxtData() }, 0: true })`,
  ],
  [
    "a route middleware body",
    "app/middleware/refresh.global.ts",
    `export default defineNuxtRouteMiddleware(async () => {
  await refreshNuxtData()
})`,
  ],
  [
    "a bare middleware default export",
    "app/middleware/refresh.global.ts",
    `export default async function () { await refreshNuxtData() }`,
  ],
  [
    "a local function exported as middleware",
    "app/middleware/refresh.global.ts",
    `const handler = () => refreshNuxtData()
export { handler as default }`,
  ],
  [
    "a local function passed to defineNuxtRouteMiddleware",
    "app/middleware/refresh.global.ts",
    `export default defineNuxtRouteMiddleware(handler)
function handler() { return refreshNuxtData() }`,
  ],
  [
    "a local function passed to defineNuxtPlugin",
    "app/plugins/refresh.ts",
    `const setup = () => refreshNuxtData()
export default defineNuxtPlugin(setup)`,
  ],
  [
    "a local function used as an object plugin's setup",
    "app/plugins/refresh.ts",
    `const setup = () => refreshNuxtData()
export default defineNuxtPlugin({ setup })`,
  ],
  [
    "named middleware registered at runtime",
    "app/plugins/refresh.ts",
    `export default defineNuxtPlugin(() => {
  addRouteMiddleware('refresh', async () => { await refreshNuxtData() }, { global: true })
})`,
  ],
  [
    "a local function registered as global middleware at runtime",
    "app/plugins/refresh.ts",
    `export default defineNuxtPlugin(() => {
  const handler = () => refreshNuxtData()
  addRouteMiddleware(handler)
})`,
  ],
  [
    "middleware registered through an aliased Nuxt import outside the middleware directory",
    "app/composables/register-refresh.ts",
    `import { addRouteMiddleware as register } from '#app'
export function registerRefresh() {
  register('refresh', () => refreshNuxtData())
}`,
  ],
  [
    "the top level of a plugin file",
    "app/plugins/refresh.ts",
    `refreshNuxtData()
export default defineNuxtPlugin(() => {})`,
  ],
  [
    "a router navigation hook",
    "app/plugins/router.ts",
    `export default defineNuxtPlugin(() => {
  useRouter().afterEach(() => refreshNuxtData())
})`,
  ],
  [
    "a router navigation hook in a page",
    "app/pages/index.vue",
    `<script setup lang="ts">
useRouter().afterEach(() => refreshNuxtData())
</script>`,
  ],
])("reports an error for a global refresh in %s", async (_, file, source) => {
  expect(await severities(file, source)).toEqual(["error"]);
});

test("warns for a callback that shares a name with a different registered handler", async () => {
  expect(
    await severities(
      "app/plugins/refresh.ts",
      `const handler = () => refreshNuxtData()
export default defineNuxtPlugin(() => {
  const handler = () => {}
  addRouteMiddleware(handler)
})
onSyncComplete(handler)`,
    ),
  ).toEqual(["warn"]);
});

test("warns for a deferred callback inside registered middleware", async () => {
  expect(
    await severities(
      "app/plugins/refresh.ts",
      `export default defineNuxtPlugin(() => {
  addRouteMiddleware(() => onSyncComplete(() => refreshNuxtData()))
})`,
    ),
  ).toEqual(["warn"]);
});

test("warns when a local API happens to be named addRouteMiddleware", async () => {
  expect(
    await severities(
      "app/plugins/refresh.ts",
      `export default defineNuxtPlugin(() => {
  const addRouteMiddleware = callback => onSyncComplete(callback)
  addRouteMiddleware(() => refreshNuxtData())
})`,
    ),
  ).toEqual(["warn"]);
});
