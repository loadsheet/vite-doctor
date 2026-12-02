import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noComposableAfterAwait } from "../../../src/rule-packs/nuxt/rules/nuxt/no-composable-after-await.ts";

function run(files: Record<string, string>) {
  return runRuleFixture({ rule: noComposableAfterAwait, framework: "nuxt", files });
}

const asyncHelper = `export async function useExample() {
  await load()
  return useNuxtApp()
}`;

test.each(["./composables/useExample", "#imports"])(
  "a directly awaited import from %s preserves the app",
  async (source) => {
    const result = await run({
      "nuxt.config.ts": nativeConfig,
      "app/composables/useExample.ts": asyncHelper,
      "app/app.vue": `<script setup>import { useExample } from '${source}'; await useExample()</script>`,
    });
    expect(result.diagnostics).toHaveLength(0);
  },
);

test("an already-started explicit #imports caller invalidates safe implicit caller evidence", async () => {
  const result = await run({
    "nuxt.config.ts": nativeConfig,
    "app/composables/useExample.ts": asyncHelper,
    "app/app.vue": `<script setup>await useExample()</script>`,
    "app/pages/index.vue": `<script setup>
      import { useExample as example } from '#imports'
      const pending = example()
      await pending
    </script>`,
  });
  expect(result.diagnostics.map((item) => item.severity)).toEqual(["error"]);
});

test.each([
  ["plugins/example.ts", `defineNuxtPlugin(async () => { await load(); useRuntimeConfig() })`],
  ["plugins/example.ts", `defineNuxtPlugin({ async setup() { await load(); useNuxtApp() } })`],
  [
    "middleware/example.global.ts",
    `defineNuxtRouteMiddleware(async () => { await load(); useNuxtApp() })`,
  ],
])("Nuxt wraps the default export of %s in native app context", async (file, entry) => {
  const files = { [`app/${file}`]: `export default ${entry}` };
  expect((await run(files)).diagnostics.map((item) => item.severity)).toEqual(["error"]);
  expect((await run({ ...files, "nuxt.config.ts": nativeConfig })).diagnostics).toHaveLength(0);
  const direct = await run({
    ...files,
    "nuxt.config.ts": nativeConfig,
    "app/app.vue": `<script setup>
      import entry from './${file}'
      const pending = entry()
      await pending
    </script>`,
  });
  expect(direct.diagnostics.map((item) => item.severity)).toEqual(["error"]);
});

test.each([
  ["", []],
  ["import check from '../middleware/check'", []],
  ["import check from '../middleware/check'; await check(route, route)", []],
  [
    "import check from '../middleware/check'; const pending = check(route, route); await pending",
    ["error"],
  ],
])("checks direct calls to registered middleware: %s", async (setup, severities) => {
  const result = await run({
    "nuxt.config.ts": nativeConfig,
    "app/middleware/check.ts": `export default defineNuxtRouteMiddleware(async () => {
      await Promise.resolve()
      useNuxtApp()
    })`,
    "app/pages/index.vue": `<script setup>
      definePageMeta({ middleware: 'check' })
      const route = useRoute()
      ${setup}
    </script>`,
  });
  expect(result.diagnostics.map((item) => [item.severity, item.message])).toEqual(
    severities.map((severity) => [
      severity,
      expect.stringContaining("useNuxtApp() is called after await"),
    ]),
  );
});

const middlewareRegistrations = [
  "definePageMeta({ middleware: check })",
  "definePageMeta({ middleware: ['other', check] })",
  "addRouteMiddleware(check)",
  "addRouteMiddleware('check', check)",
  "const name = 'check'; addRouteMiddleware(name, check)",
  "register('check', check)",
];

test.each([
  ...middlewareRegistrations.flatMap((registration) => [
    [registration, []] as const,
    [`${registration}; const pending = check(route, route); await pending`, ["error"]] as const,
  ]),
  ["consume(check)", []] as const,
  ["consume(check); const pending = check?.(route, route); await pending", ["error"]] as const,
  ["await check?.(route, route)", []] as const,
  ["const pending = (check as typeof check)(route, route); await pending", ["error"]] as const,
])("requires an actual call to invalidate middleware context: %s", async (setup, severities) => {
  const result = await run({
    "nuxt.config.ts": nativeConfig,
    "app/middleware/check.ts": `export default defineNuxtRouteMiddleware(async () => {
      await Promise.resolve()
      useNuxtApp()
    })`,
    "app/pages/index.vue": `<script setup lang="ts">
      import check from '../middleware/check'
      import { addRouteMiddleware as register } from '#app'
      const route = useRoute()
      ${setup}
    </script>`,
  });
  expect(result.diagnostics.map((item) => item.severity)).toEqual(severities);
});

test.each([
  ["", []],
  ["const pending = check(route, route); await pending", ["error"]],
])(
  "checks direct middleware calls from a custom pages directory: %s",
  async (setup, severities) => {
    const result = await run({
      "nuxt.config.ts": `export default defineNuxtConfig({
      experimental: { asyncContext: true },
      dir: { pages: 'views' },
    })`,
      "app/middleware/check.ts": `export default defineNuxtRouteMiddleware(async () => {
      await Promise.resolve()
      useNuxtApp()
    })`,
      "app/views/index.vue": `<script setup>
      import check from '../middleware/check'
      definePageMeta({ middleware: check })
      const route = useRoute()
      ${setup}
    </script>`,
    });
    expect(result.diagnostics.map((item) => item.severity)).toEqual(severities);
  },
);

test("ventic/ventic app/stores/profiles.ts:125 keeps the Nuxt app on the client", async () => {
  const files = {
    "app/stores/profiles.ts": `async function enter(p, to = localePath('/')) {
  if (needsPin(p) && !(await askPin())) return false
  if (p.id === ACTIVE) {
    await navigateTo(to, { replace: true })
  }
}`,
  };
  const ssr = await run(files);
  expect(ssr.diagnostics).toHaveLength(1);
  const spa = await run({
    ...files,
    "nuxt.config.ts": "export default defineNuxtConfig({ ssr: false })",
  });
  expect(spa.diagnostics).toHaveLength(0);
});

test("incubrain/foundry layer/app/composables/useNavigation.ts:68 can still lose component scope", async () => {
  const result = await run({
    "nuxt.config.ts": "export default defineNuxtConfig({ experimental: { asyncContext: true } })",
    "app/app.vue": "<script setup>const navigation = await useNavigation()</script>",
    "app/composables/useNavigation.ts": `export const useNavigation = async () => {
  const appConfig = useAppConfig()
  const { data: config } = await useAsyncData('navigation_config', async () => {
    return await queryCollection('navigation').first()
  })
  const { data: contentNavigation } = await useAsyncData('navigation_content', async () => [])
  const nuxtApp = useNuxtApp()
  return { config, contentNavigation }
}`,
  });
  expect(result.diagnostics.map((item) => [item.severity, item.message])).toEqual([
    ["warn", expect.stringContaining("Vue component scope")],
  ]);
});

test("harlan-zw/requestindexing.com layers/pro-saas/app/composables/auth.ts:24 restores the Nuxt app", async () => {
  const result = await run({
    "app/composables/auth.ts": `export async function useRequireProSession() {
  const { loggedIn, session, fetch } = useUserSession()
  const nuxtApp = useNuxtApp()
  const route = useRoute()
  await fetch()
  if (!loggedIn.value) {
    const target = route.fullPath.startsWith('/pro/dashboard/')
      ? \`/login?redirect=\${encodeURIComponent(route.fullPath)}\`
      : '/login'
    await nuxtApp.runWithContext(async () => {
      await navigateTo(target, { replace: true })
      useRuntimeConfig()
    })
  }
  return { loggedIn, session, refresh: fetch }
}`,
  });
  expect(result.diagnostics.map((item) => item.message)).toEqual([
    expect.stringContaining("useRuntimeConfig() is called after await"),
  ]);
});

const nativeConfig = "export default defineNuxtConfig({ experimental: { asyncContext: true } })";

test.each([
  ["await useExample()", []],
  ["import { useExample as loadExample } from './composables/useExample'; await loadExample()", []],
  ["const pending = useExample(); await pending", ["error"]],
  ["await useExample(); useExample()", ["error"]],
])("requires the native context wrapper at each helper call: %s", async (setup, severities) => {
  const result = await run({
    "nuxt.config.ts": nativeConfig,
    "app/app.vue": `<script setup>${setup}</script>`,
    "app/composables/useExample.ts": `export async function useExample() {
      await load()
      return useNuxtApp()
    }`,
  });
  expect(result.diagnostics.map((item) => item.severity)).toEqual(severities);
});

test.each(["app/pages/index.vue", "app/components/Details.client.vue"])(
  "keeps Vue scope warnings in client-only setup helpers: %s",
  async (file) => {
    const result = await run({
      "nuxt.config.ts": file.includes(".client.") ? "" : "export default { ssr: false }",
      [file]: `<script setup>
        async function useDetails() {
          await load()
          useHead({ title: 'Details' })
          navigateTo('/details')
        }
        await useDetails()
      </script>`,
    });
    expect(result.diagnostics.map((item) => [item.severity, item.message])).toEqual([
      [
        "warn",
        expect.stringContaining("useHead() is called after await and may lose Vue component scope"),
      ],
    ]);
  },
);

test("restoring the Nuxt app after suspension does not restore Vue component scope", async () => {
  const result = await run({
    "app/composables/useDetails.ts": `export async function useDetails() {
      const nuxtApp = useNuxtApp()
      await load()
      nuxtApp.runWithContext(() => useHead({ title: 'Details' }))
    }`,
  });
  expect(result.diagnostics.map((item) => item.severity)).toEqual(["warn"]);
});

test("a destructured Vue app does not restore Nuxt context", async () => {
  const result = await run({
    "app/composables/useExample.ts": `export async function useExample() {
      const { vueApp } = useNuxtApp()
      await load()
      await vueApp.runWithContext(async () => await useNuxtApp())
    }`,
  });
  expect(result.diagnostics.map((item) => item.severity)).toEqual(["error"]);
});

test.each([
  [false, "error"],
  [true, "warn"],
])(
  "await in a call argument suspends before invocation (native context: %s)",
  async (native, severity) => {
    const result = await run({
      "nuxt.config.ts": `export default { experimental: { asyncContext: ${native} } }`,
      "app/composables/useExample.ts": `export async function useExample() {
        const nuxtApp = useNuxtApp()
        nuxtApp.runWithContext(async () => await useAsyncData('sync-key', () => 1))
        await nuxtApp.runWithContext(async () => await useAsyncData(await key(), () => 1))
      }`,
    });
    expect(result.diagnostics.map((item) => item.severity)).toEqual([severity]);
  },
);

test("a later computed config key can override the native async context setting", async () => {
  const result = await run({
    "nuxt.config.ts": `export default { experimental: { asyncContext: true, ['async' + 'Context']: false } }`,
    "app/app.vue": `<script setup>await useExample()</script>`,
    "app/composables/useExample.ts": `export async function useExample() {
      await load()
      return useNuxtApp()
    }`,
  });
  expect(result.diagnostics.map((item) => item.severity)).toEqual(["error"]);
});

test("an await that wraps the reported call is not a prior await (#468)", async () => {
  const result = await run({
    "nuxt.config.ts": nativeConfig,
    "app/stores/credentials.ts": `export const useCredentials = defineStore('credentials', () => {
      const switchInstance = async (id) => {
        const record = self.records.get(id)
        if (record) {
          self.credentials = toRaw(record)
          await navigateTo('/indexes', { external: true })
        }
      }
      return { switchInstance }
    })`,
  });
  expect(result.diagnostics.filter((item) => item.message.includes("after await"))).toHaveLength(0);
});

test("a data composable awaited first in a click-handler util never claims a prior await (#468)", async () => {
  const result = await run({
    "nuxt.config.ts": nativeConfig,
    "app/utils/download.ts": `export async function downloadImage(imageSrc) {
      const { data } = await useFetch(imageSrc)
      return data.value
    }`,
    "app/app.vue": `<script setup>
      import { downloadImage } from './utils/download'
    </script>
    <template><button @click="downloadImage('/a.png')">Download</button></template>`,
  });
  expect(result.diagnostics.filter((item) => item.message.includes("after await"))).toHaveLength(0);
});
