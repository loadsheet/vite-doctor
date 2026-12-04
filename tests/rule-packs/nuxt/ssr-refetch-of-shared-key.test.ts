import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { describe, expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { runViteDoctor } from "../../../src/doctor.ts";
import { noSsrRefetchOfSharedKey } from "../../../src/rule-packs/nuxt/rules/nuxt/no-ssr-refetch-of-shared-key.ts";

const useMe = `export function useMe() {
  return useFetch('/api/me', { key: 'me' })
}`;

const middleware = `export default defineNuxtRouteMiddleware(async (to) => {
  const { data: me } = await useMe()
  if (!me.value) return navigateTo('/signin')
})`;

const layout = `<script setup lang="ts">
const { data: me } = await useMe()
</script>
<template><div><slot /></div></template>`;

const component = `<script setup lang="ts">
const { data: me } = useMe()
</script>
<template><span>{{ me }}</span></template>`;

// The shape vite-hub/drop shipped before #61: a request-local createUseFetch factory and a keyed
// viewer composable, called from a page's inline middleware and from the page itself.
const dropApi = `export const useApi = createUseFetch(() => {
  if (import.meta.client) return {}
  return { headers: useRequestHeaders(['cookie']) }
})

export function useMe() {
  return useApi('/api/me', { key: keys.me, default: () => null })
}`;

const dropPage = `<script setup lang="ts">
definePageMeta({
  middleware: async (to) => {
    const { data: me } = await useMe()
    if (me.value) setPageLayout('dashboard')
  },
})
const { data: me } = await useMe()
</script>
<template><div>{{ me }}</div></template>`;

async function run(files: Record<string, string>) {
  const result = await runRuleFixture({
    rule: noSsrRefetchOfSharedKey,
    framework: "nuxt",
    files,
  });
  return result.diagnostics;
}

describe("nuxt/fetch/no-ssr-refetch-of-shared-key", () => {
  test.each([
    ["cache.useFetch", 0],
    ["(useFetch!)", 1],
  ])("matches lexical fetch callees: %s", async (callee, count) => {
    const diagnostics = await run({
      "app/middleware/auth.global.ts": `const cache = { useFetch: (...args: unknown[]) => args }
export default defineNuxtRouteMiddleware(() => ${callee}('/api/me', { key: 'me' }))`,
      "app/layouts/default.vue": `<script setup lang="ts">
await useFetch('/api/me', { key: 'me' })
</script><template><slot /></template>`,
    });
    expect(diagnostics.map(({ code }) => code)).toEqual(Array(count).fill("NUXT0095"));
  });

  test("reports a keyed composable called from middleware, a layout, and a component", async () => {
    const diagnostics = await run({
      "app/composables/useMe.ts": useMe,
      "app/middleware/auth.global.ts": middleware,
      "app/layouts/default.vue": layout,
      "app/components/UserMenu.vue": component,
      "app/pages/index.vue": "<template><UserMenu /></template>",
    });

    expect(diagnostics).toHaveLength(1);
    const [diagnostic] = diagnostics;
    expect(diagnostic?.code).toBe("NUXT0095");
    expect(diagnostic?.severity).toBe("warn");
    expect(diagnostic?.file).toMatch(/app\/composables\/useMe\.ts$/);
    expect(diagnostic?.range?.line).toBe(2);
    expect(diagnostic?.why).toContain("useMe()");
    expect(diagnostic?.why).toContain("'me'");
    expect(diagnostic?.why).toContain("dedupe: 'cancel'");
    expect(diagnostic?.suggestion).toContain("dedupe: 'defer'");
    expect(diagnostic?.suggestion).toContain("ctx.cause === 'initial'");
    expect(diagnostic?.suggestion).toContain("import.meta.server");
    expect(diagnostic?.related?.map((item) => item.file.replace(/^.*\/app\//, ""))).toEqual([
      "middleware/auth.global.ts",
      "layouts/default.vue",
      "components/UserMenu.vue",
    ]);
    expect(diagnostic?.evidence?.map((item) => item.summary).join("\n")).toContain(
      "runs on every server render",
    );
  });

  test("reports the drop factory composable from a page's inline middleware and setup", async () => {
    const diagnostics = await run({
      "app/composables/useApi.ts": dropApi,
      "app/utils/keys.ts": "export const keys = { me: 'me' }",
      "app/pages/d/[id].vue": dropPage,
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.file).toMatch(/app\/composables\/useApi\.ts$/);
    expect(diagnostics[0]?.why).toContain("keys.me");
    expect(diagnostics[0]?.why).toContain("inline page middleware");
    expect(diagnostics[0]?.suggestion).toContain("defaults.dedupe ?? 'defer'");
    expect(diagnostics[0]?.suggestion).toContain("defaults.getCachedData ??");
    expect(diagnostics[0]?.related).toHaveLength(2);
  });

  test("accepts the drop#61 factory that defers and reuses initial payload data", async () => {
    const fixed = `export const useApi = createUseFetch((defaults) => {
  if (import.meta.client) return {}
  return {
    dedupe: defaults.dedupe ?? 'defer',
    getCachedData:
      defaults.getCachedData ??
      ((key, nuxtApp, context) => (context.cause === 'initial' ? nuxtApp.payload.data[key] : undefined)),
    headers: useRequestHeaders(['cookie']),
  }
})

export function useMe() {
  return useApi('/api/me', { key: keys.me, default: () => null })
}`;
    expect(
      await run({
        "app/composables/useApi.ts": fixed,
        "app/utils/keys.ts": "export const keys = { me: 'me' }",
        "app/pages/d/[id].vue": dropPage,
      }),
    ).toEqual([]);
  });

  test.each([
    [
      "server-only shared options",
      `export function useMe() {
  return useFetch('/api/me', {
    key: 'me',
    ...(import.meta.server && {
      dedupe: 'defer',
      getCachedData: (key, nuxtApp, ctx) => (ctx.cause === 'initial' ? nuxtApp.payload.data[key] : undefined),
    }),
  })
}`,
    ],
    [
      "a cause-aware getCachedData",
      `export function useMe() {
  return useFetch('/api/me', {
    key: 'me',
    dedupe: 'defer',
    getCachedData: (key, nuxtApp, ctx) => (ctx.cause === 'initial' ? nuxtApp.payload.data[key] : undefined),
  })
}`,
    ],
    [
      "server: false",
      "export const useMe = () => useFetch('/api/me', { key: 'me', server: false })",
    ],
    [
      "immediate: false",
      "export const useMe = () => useFetch('/api/me', { key: 'me', immediate: false })",
    ],
  ])("accepts %s", async (_name, composable) => {
    expect(
      await run({
        "app/composables/useMe.ts": composable,
        "app/middleware/auth.global.ts": middleware,
        "app/layouts/default.vue": layout,
      }),
    ).toEqual([]);
  });

  test("still reports dedupe: 'defer' without getCachedData", async () => {
    const diagnostics = await run({
      "app/composables/useMe.ts":
        "export const useMe = () => useFetch('/api/me', { key: 'me', dedupe: 'defer' })",
      "app/middleware/auth.global.ts": middleware,
      "app/layouts/default.vue": layout,
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.why).toContain("only shares a request that is still in flight");
    expect(diagnostics[0]?.suggestion).not.toContain("dedupe: 'defer'");
    expect(diagnostics[0]?.suggestion).toContain("getCachedData");
  });

  test("reports useLazyFetch, which still fetches during SSR", async () => {
    const diagnostics = await run({
      "app/composables/useMe.ts": "export const useMe = () => useLazyFetch('/api/me')",
      "app/app.vue": layout.replace("<slot />", "<NuxtPage />"),
      "app/pages/index.vue": component,
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.why).toContain(
      "useMe() fetches with the key Nuxt generates for useLazyFetch() here,",
    );
    expect(diagnostics[0]?.why).not.toContain("fetches key the key");
  });

  test("names an explicit key as a key", async () => {
    const diagnostics = await run({
      "app/composables/useMe.ts": useMe,
      "app/middleware/auth.global.ts": middleware,
      "app/layouts/default.vue": layout,
    });

    expect(diagnostics[0]?.why).toContain("useMe() fetches key 'me',");
  });

  // chronosis/kanji-map app/composables/useWordMapTimeline.ts:21, awaited by app.vue:39 and
  // pages/word-map.vue:41, where onWordMap is true on /word-map.
  test("reports a shared key whose immediate flag is dynamic, naming the condition", async () => {
    const diagnostics = await run({
      "app/composables/useWordMapTimeline.ts": `export async function useWordMapTimeline() {
  const route = useRoute()
  const onWordMap = computed(() => route.path.startsWith('/word-map'))
  const pendingFetch = useFetch('/api/word-map', {
    key: 'word-map',
    immediate: onWordMap.value
  })
  if (onWordMap.value) await pendingFetch
  return pendingFetch
}`,
      "app/app.vue": `<script setup lang="ts">
const wordTimeline = await useWordMapTimeline()
</script>
<template><NuxtPage /></template>`,
      "app/pages/word-map.vue": `<script setup lang="ts">
const { data } = await useWordMapTimeline()
</script>
<template><div>{{ data }}</div></template>`,
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe("NUXT0095");
    expect(diagnostics[0]?.range?.line).toBe(4);
    expect(diagnostics[0]?.confidence).toBe("heuristic-medium");
    expect(diagnostics[0]?.why).toContain("when immediate (onWordMap.value) is true");
  });

  test("still skips a dynamic flag when another flag is literally false", async () => {
    expect(
      await run({
        "app/composables/useMe.ts":
          "export const useMe = () => useFetch('/api/me', { key: 'me', immediate: useSignedIn(), server: false })",
        "app/middleware/auth.global.ts": middleware,
        "app/layouts/default.vue": layout,
      }),
    ).toEqual([]);
  });

  test.each(["import.meta.client", "!import.meta.server"])(
    "does not report immediate: %s during SSR",
    async (flag) => {
      expect(
        await run({
          "app/composables/useMe.ts": `export const useMe = () => useFetch('/api/me', { key: 'me', immediate: ${flag} })`,
          "app/middleware/auth.global.ts": middleware,
          "app/layouts/default.vue": layout,
        }),
      ).toEqual([]);
    },
  );

  test("uses the SSR values of server flags and the default for undefined", async () => {
    const [diagnostic] = await run({
      "app/composables/useMe.ts":
        "export const useMe = () => useFetch('/api/me', { key: 'me', server: undefined, immediate: import.meta.server })",
      "app/middleware/auth.global.ts": middleware,
      "app/layouts/default.vue": layout,
    });
    expect(diagnostic?.confidence).toBe("heuristic-high");
    expect(diagnostic?.why).not.toContain("when server");
  });

  test.each([
    ["createUseFetch", "'/api/me', { key: 'me' }"],
    ["createUseAsyncData", "'me', load"],
  ])("reads imported %s options from their owning file", async (factory, args) => {
    const [diagnostic] = await run({
      "app/utils/factory.ts": `export const useCustom = ${factory}(() => {
        if (import.meta.client) return { immediate: false }
        return { ...(import.meta.server && { immediate: useRoute().path.startsWith('/account') }) }
      })`,
      "app/composables/useMe.ts": `import { useCustom } from '../utils/factory'
export const useMe = () => useCustom(${args})`,
      "app/middleware/auth.global.ts": middleware,
      "app/layouts/default.vue": layout,
    });
    expect(diagnostic?.why).toContain(
      "when immediate (useRoute().path.startsWith('/account')) is true",
    );
    expect(diagnostic?.evidence?.[0]?.summary).toContain("may fetch during SSR");
  });

  test.each([
    ["{ immediate: false }", "ready.value", "heuristic-medium"],
    ["() => ({ immediate: true })", "ready.value", "heuristic-high"],
    ["{ ...(import.meta.server && { immediate: false }) }", "true", "heuristic-high"],
    [
      "() => ({ ...(import.meta.server && { immediate: false }), immediate: true })",
      "false",
      "heuristic-high",
    ],
    [
      "() => { if (first) return { immediate: ready.value }; return { immediate: eager.value } }",
      "true",
      undefined,
    ],
    ["() => { if (first) return { immediate: ready.value } }", "true", undefined],
    [
      "() => { if (import.meta.server) return { immediate: ready.value } }",
      "true",
      "heuristic-medium",
    ],
    [
      "() => { switch (mode) { case 'account': return { immediate: ready.value }; default: return { immediate: ready.value } } }",
      "true",
      "heuristic-medium",
    ],
    [
      "() => { switch (mode) { default: if (import.meta.server) return { immediate: ready.value } }; return { immediate: false } }",
      "true",
      "heuristic-medium",
    ],
    [
      "() => { switch (mode) { case 'account': return { immediate: ready.value } } }",
      "true",
      undefined,
    ],
    [
      "() => { switch (mode) { case 'account': return { immediate: ready.value }; default: break } }",
      "true",
      undefined,
    ],
  ])(
    "resolves %s before classifying the caller option %s",
    async (factoryOptions, flag, confidence) => {
      const [diagnostic] = await run({
        "app/composables/useMe.ts": `const useApi = createUseFetch(${factoryOptions})
export const useMe = () => useApi('/api/me', { key: 'me', immediate: ${flag} })`,
        "app/middleware/auth.global.ts": middleware,
        "app/layouts/default.vue": layout,
      });
      expect(diagnostic?.confidence).toBe(confidence);
      if (confidence === "heuristic-medium")
        expect(diagnostic?.why).toContain("when immediate (ready.value) is true");
    },
  );

  test.each(["", ", immediate: false"])(
    "does not report when the first caller can disable the shared entry (%s)",
    async (options) => {
      expect(
        await run({
          "app/pages/index.vue": `<script setup lang="ts">
await useAsyncData('me', load, { enabled: false${options} })
await useAsyncData('me', load, { enabled: ready })
await useAsyncData('me', load, { enabled: ready })
</script>`,
        }),
      ).toEqual([]);
    },
  );

  test.each([true, false])(
    "keeps a wrapper's initializer and fetch with enabled: %s",
    async (enabled) => {
      const diagnostics = await run({
        "app/composables/useMe.ts": `export function useMe() {
  useAsyncData('me', load, { immediate: false, enabled: ${enabled} })
  return useAsyncData('me', load)
}`,
        "app/app.vue": layout.replace("<slot />", "<NuxtPage />"),
        "app/pages/index.vue": layout,
      });
      if (!enabled) {
        expect(diagnostics).toEqual([]);
        return;
      }
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.range?.line).toBe(3);
      expect(diagnostics[0]?.related).toHaveLength(2);
    },
  );

  test("lists each invocation once when a wrapper has multiple fetch definitions", async () => {
    const [diagnostic] = await run({
      "app/composables/useMe.ts": `export function useMe() {
  if (eager) return useAsyncData('me', load)
  return useAsyncData('me', load)
}`,
      "app/app.vue": layout.replace("<slot />", "<NuxtPage />"),
      "app/pages/index.vue": layout,
    });
    expect(diagnostic?.why).toContain("2 callers");
    expect(diagnostic?.related).toHaveLength(2);
  });

  test.each([
    ["false", "false", undefined],
    ["false", "true", undefined],
    ["true", "true", "heuristic-high"],
    ["ready.value", "true", "heuristic-medium"],
  ])("checks wrapper reachability for arguments %s and %s", async (appArg, pageArg, confidence) => {
    const [diagnostic] = await run({
      "app/composables/useMe.ts": `export function useMe(fetchNow) {
  if (!fetchNow) return useAsyncData('me', load, { immediate: false })
  return useAsyncData('me', load)
}`,
      "app/app.vue": layout
        .replace("useMe()", `useMe(${appArg})`)
        .replace("<slot />", "<NuxtPage />"),
      "app/pages/index.vue": layout.replace("useMe()", `useMe(${pageArg})`),
    });
    expect(diagnostic?.confidence).toBe(confidence);
    if (confidence === "heuristic-medium") expect(diagnostic?.why).toContain("reaches the fetch");
  });

  test.each([
    ["false, true", undefined],
    ["true, false", "heuristic-high"],
  ])("ignores the erased this parameter for wrapper arguments %s", async (args, confidence) => {
    const [diagnostic] = await run({
      "app/composables/useMe.ts": `export function useMe(this: void, fetchNow: boolean, debug: boolean) {
  if (fetchNow) return useAsyncData('me', load)
}`,
      "app/app.vue": layout
        .replace("useMe()", `useMe(${args})`)
        .replace("<slot />", "<NuxtPage />"),
      "app/pages/index.vue": layout.replace("useMe()", `useMe(${args})`),
    });
    expect(diagnostic?.confidence).toBe(confidence);
  });

  test.each([
    ["fetchNow: boolean, enabled = (fetchNow = true)", ""],
    ["fetchNow: boolean", "if (true) { var fetchNow = true }"],
    ["fetchNow: boolean", "for (var fetchNow of [true]) {}"],
    ["fetchNow: boolean | string", "for (var fetchNow in { enabled: true }) {}"],
  ])("keeps wrapper branches conditional when %s can be written by %s", async (params, body) => {
    const [diagnostic] = await run({
      "app/composables/useMe.ts": `export function useMe(${params}) {
  ${body}
  if (fetchNow) return useAsyncData('me', load)
}`,
      "app/app.vue": layout.replace("useMe()", "useMe(false)").replace("<slot />", "<NuxtPage />"),
      "app/pages/index.vue": layout.replace("useMe()", "useMe(false)"),
    });
    expect(diagnostic?.confidence).toBe("heuristic-medium");
    expect(diagnostic?.why).toContain("reaches the fetch");
  });

  test.each(["process.client", "!process.server", "process.browser"])(
    "does not prune middleware using a local %s",
    async (flag) => {
      const source = `export default defineNuxtRouteMiddleware(async () => {
  const process = { client: true, server: false, browser: true }
  if (${flag}) { log() } else { return }
  await useAsyncData('me', load)
  await useAsyncData('me', load)
})`;
      expect(await run({ "app/middleware/auth.global.ts": source })).toHaveLength(1);
      expect(
        await run({
          "app/middleware/auth.global.ts": source.replace(/  const process[^\n]*\n/, ""),
        }),
      ).toEqual([]);
    },
  );

  test.each([
    "fetchNow = ready; if (fetchNow) return useAsyncData('me', load)",
    "{ const fetchNow = ready; if (fetchNow) return useAsyncData('me', load) }",
  ])("does not fold a reassigned or shadowed wrapper parameter: %s", async (body) => {
    const [diagnostic] = await run({
      "app/composables/useMe.ts": `export function useMe(fetchNow) { ${body} }`,
      "app/app.vue": layout.replace("useMe()", "useMe(false)").replace("<slot />", "<NuxtPage />"),
      "app/pages/index.vue": layout.replace("useMe()", "useMe(false)"),
    });
    expect(diagnostic?.confidence).toBe("heuristic-medium");
  });

  test("names a dynamic gate shared by invocations of the same composable", async () => {
    const [diagnostic] = await run({
      "app/composables/useMe.ts":
        "export const useMe = () => useAsyncData('me', load, { enabled: ready })",
      "app/middleware/auth.global.ts": middleware,
      "app/layouts/default.vue": layout,
    });
    expect(diagnostic?.confidence).toBe("heuristic-medium");
    expect(diagnostic?.why).toContain("shared entry's enabled (ready) is not false");
  });

  test("keeps an unconditional pair separate from a conditional caller and unused definition", async () => {
    const [diagnostic] = await run({
      "app/composables/useUnused.ts":
        "export const useUnused = () => useFetch('/api/me', { key: 'me', immediate: unused })",
      "app/pages/index.vue": `<script setup lang="ts">
await useAsyncData('me', load)
await useAsyncData('me', load)
await useAsyncData('me', load, { immediate: eager })
</script>`,
    });
    expect(diagnostic?.confidence).toBe("heuristic-high");
    expect(diagnostic?.why).toContain("2 callers");
    expect(diagnostic?.why).toContain("Additional callers may also fetch when");
    expect(diagnostic?.why).toContain("immediate (eager)");
    expect(diagnostic?.why).not.toContain("unused");
    expect(diagnostic?.related).toHaveLength(2);
    expect(diagnostic?.suggestion).toContain("useUnused.ts");
  });

  test("ignores a composable with a single call site", async () => {
    expect(
      await run({
        "app/composables/useMe.ts": useMe,
        "app/layouts/default.vue": layout,
        "app/pages/index.vue": "<template><div /></template>",
      }),
    ).toEqual([]);
  });

  test("ignores callers that only run on the client", async () => {
    expect(
      await run({
        "app/composables/useMe.ts": useMe,
        "app/middleware/auth.global.ts": `export default defineNuxtRouteMiddleware(async () => {
  if (import.meta.client) {
    await useMe()
  }
})`,
        "app/plugins/viewer.client.ts": "export default defineNuxtPlugin(() => { useMe() })",
        "app/components/Avatar.client.vue": component,
        "app/components/Menu.vue": `<script setup lang="ts">
onMounted(() => useMe())
const load = () => useMe()
</script>
<template><button @click="load" /></template>`,
        "app/layouts/default.vue": layout,
      }),
    ).toEqual([]);
  });

  test("ignores calls after a server early return", async () => {
    expect(
      await run({
        "app/composables/useMe.ts": useMe,
        "app/middleware/auth.global.ts": `export default defineNuxtRouteMiddleware(async () => {
  if (import.meta.server) return
  await useMe()
})`,
        "app/layouts/default.vue": layout,
      }),
    ).toEqual([]);
  });

  test("ignores composables whose key depends on their arguments", async () => {
    expect(
      await run({
        "app/composables/useUser.ts":
          "export const useUser = (id: string) => useFetch(`/api/users/${id}`, { key: `user-${id}` })",
        "app/middleware/auth.global.ts":
          "export default defineNuxtRouteMiddleware(async (to) => { await useUser(String(to.params.id)) })",
        "app/layouts/default.vue": `<script setup lang="ts">
await useUser('me')
</script>`,
      }),
    ).toEqual([]);
  });

  test("groups direct calls by their literal key", async () => {
    const distinct = await run({
      "app/middleware/auth.global.ts":
        "export default defineNuxtRouteMiddleware(async () => { await useFetch('/api/me', { key: 'me' }) })",
      "app/layouts/default.vue": `<script setup lang="ts">
await useFetch('/api/teams', { key: 'teams' })
</script>`,
    });
    expect(distinct).toEqual([]);

    const shared = await run({
      "app/middleware/auth.global.ts":
        "export default defineNuxtRouteMiddleware(async () => { await useFetch('/api/me', { key: 'me' }) })",
      "app/layouts/default.vue": `<script setup lang="ts">
await useAsyncData('me', () => $fetch('/api/me'))
</script>`,
    });
    expect(shared).toHaveLength(1);
    expect(shared[0]?.file).toMatch(/middleware\/auth\.global\.ts$/);
  });

  test("keeps reporting a partially repaired literal-key group", async () => {
    const files = {
      "app/middleware/auth.global.ts":
        "export default defineNuxtRouteMiddleware(() => useFetch('/api/me', { key: 'me' }))",
      "app/pages/index.vue": `<script setup>
useAsyncData('me', () => $fetch('/api/me'))
</script>`,
    };
    const before = await run(files);
    expect(before).toHaveLength(1);
    expect(before[0]?.suggestion).toContain("auth.global.ts:");
    expect(before[0]?.suggestion).toContain("index.vue:");
    expect(before[0]?.suggestion).toContain("same getCachedData function reference");
    expect(before[0]?.suggestion).toContain("const sharedSsrCachedData =");
    expect(before[0]?.suggestion).not.toContain("getCachedData: (key");
    files["app/middleware/auth.global.ts"] =
      "export default defineNuxtRouteMiddleware(() => useFetch('/api/me', { key: 'me', ...(import.meta.server && { dedupe: 'defer', getCachedData: sharedCache }) }))";
    const partial = await run(files);
    expect(partial).toHaveLength(1);
    expect(partial[0]?.file).toMatch(/pages\/index.vue$/);
    expect(partial[0]?.suggestion).toContain("getCachedData: sharedCache");
    expect(partial[0]?.suggestion).not.toContain("auth.global.ts:");
    expect(partial[0]?.suggestion).not.toContain("getCachedData: (key");
    const missingDefer = await run({
      ...files,
      "app/middleware/auth.global.ts": files["app/middleware/auth.global.ts"].replace(
        "dedupe: 'defer', ",
        "",
      ),
    });
    expect(missingDefer[0]?.suggestion).toContain(
      "Keep getCachedData unchanged and set dedupe to 'defer'",
    );
    files["app/pages/index.vue"] = `<script setup>
useAsyncData('me', () => $fetch('/api/me'), { ...(import.meta.server && { dedupe: 'defer', getCachedData: sharedCache }) })
</script>`;
    expect(await run(files)).toEqual([]);
  });

  test("replaces mismatched cache callbacks in a partially repaired group", async () => {
    for (const callback of ["otherCache", "(key, app) => app.payload.data[key]"]) {
      for (const dedupe of ["", "dedupe: 'defer',"]) {
        const diagnostics = await run({
          "app/middleware/auth.global.ts":
            "export default defineNuxtRouteMiddleware(() => useFetch('/api/me', { key: 'me', getCachedData: sharedCache, dedupe: 'defer' }))",
          "app/pages/index.vue": `<script setup>
useAsyncData('me', () => $fetch('/api/me'))
useAsyncData('me', () => $fetch('/api/me'), { ${dedupe} getCachedData: ${callback} })
</script>`,
        });
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]?.suggestion).toContain(
          "Replace the existing getCachedData value with sharedCache",
        );
        expect(diagnostics[0]?.suggestion).not.toContain("Keep getCachedData unchanged");
      }
    }
  });

  test("does not pair exiting switch cases with subsequent callers", async () => {
    for (const exit of ["return", "throw new Error()", "{ return }"]) {
      expect(
        await run({
          "app/composables/useMe.ts": useMe,
          "app/middleware/auth.ts": `export default defineNuxtRouteMiddleware(() => {
          switch (condition) { case 1: useMe(); ${exit}; default: break }
          useMe()
        })`,
        }),
      ).toEqual([]);
    }
  });

  test("respects nested switch completion", async () => {
    for (const body of [
      "case 1: useMe(); if (other) break; else break; case 2: useMe(); break;",
      "case 1: { break; } useMe(); useMe();",
      "case 1: useMe(); if (other) break; else return; case 2: useMe(); break;",
      "case 1: useMe(); switch (other) { case 1: return; default: throw new Error(); } case 2: useMe(); break;",
    ]) {
      expect(
        await run({
          "app/composables/useMe.ts": useMe,
          "app/middleware/auth.ts": `export default defineNuxtRouteMiddleware(() => { switch (condition) { ${body} } })`,
        }),
      ).toEqual([]);
    }
    for (const body of [
      "case 1: useMe(); if (other) break; useMe();",
      "case 1: useMe(); switch (other) { default: break; } useMe();",
    ]) {
      expect(
        await run({
          "app/composables/useMe.ts": useMe,
          "app/middleware/auth.ts": `export default defineNuxtRouteMiddleware(() => { switch (condition) { ${body} } })`,
        }),
      ).toHaveLength(1);
    }
  });

  test("retains fallthrough, stacked-label and unaffected switch callers", async () => {
    for (const body of [
      "case 1: useMe(); case 2: useMe(); break;",
      "case 1: case 2: useMe(); useMe(); break;",
      "case 1: something(); case 2: break; case 3: useMe(); useMe(); break;",
    ]) {
      expect(
        await run({
          "app/composables/useMe.ts": useMe,
          "app/pages/index.vue": `<script setup>switch (condition) { ${body} }</script>`,
        }),
      ).toHaveLength(1);
    }
  });

  test("excludes mutually exclusive JavaScript callers", async () => {
    for (const body of [
      "if (condition) useMe(); else useMe()",
      "condition ? useMe() : useMe()",
      "switch (condition) { case 1: useMe(); break; case 2: useMe(); break; default: useMe() }",
      "if (condition) { if (other) useMe() } else { useMe() }",
    ]) {
      expect(
        await run({
          "app/composables/useMe.ts": useMe,
          "app/pages/index.vue": `<script setup>${body}</script>`,
        }),
      ).toEqual([]);
    }
    expect(
      await run({
        "app/composables/useMe.ts": useMe,
        "app/pages/index.vue": "<script setup>if (condition) { useMe(); useMe() }</script>",
      }),
    ).toHaveLength(1);
  });

  test("reports repeated callers within one switch case", async () => {
    expect(
      await run({
        "app/composables/useMe.ts": useMe,
        "app/pages/index.vue":
          "<script setup>switch (condition) { case 1: useMe(); useMe(); break; default: break }</script>",
      }),
    ).toHaveLength(1);
  });

  test("does not infer co-rendering through conditional template edges", async () => {
    expect(
      await run({
        "app/composables/useMe.ts": useMe,
        "app/components/First.vue": component,
        "app/components/Second.vue": component,
        "app/pages/index.vue":
          '<template><div v-if="condition"><First /></div><Second v-else /></template>',
      }),
    ).toEqual([]);
  });

  test("ignores two pages, which never render together", async () => {
    expect(
      await run({
        "app/composables/useMe.ts": useMe,
        "app/pages/index.vue": layout,
        "app/pages/account.vue": layout,
      }),
    ).toEqual([]);
  });

  test("pairs a page with the named middleware it declares", async () => {
    const page = `<script setup lang="ts">
definePageMeta({ middleware: ['auth'] })
const { data: me } = await useMe()
</script>`;
    const files = {
      "app/composables/useMe.ts": useMe,
      "app/middleware/auth.ts": middleware,
      "app/pages/account.vue": page,
    };
    expect(await run(files)).toHaveLength(1);
    expect(
      await run({ ...files, "app/pages/account.vue": page.replace("['auth']", "['other']") }),
    ).toEqual([]);
  });

  test("pairs a page with its layout only while layouts are static", async () => {
    const files = {
      "app/composables/useMe.ts": useMe,
      "app/layouts/default.vue": layout,
      "app/pages/index.vue": component,
    };
    expect(await run(files)).toHaveLength(1);
    expect(
      await run({
        ...files,
        "app/pages/index.vue": `<script setup lang="ts">
definePageMeta({ layout: false })
const { data: me } = useMe()
</script>`,
      }),
    ).toEqual([]);
    expect(
      await run({
        ...files,
        "app/middleware/layout.global.ts":
          "export default defineNuxtRouteMiddleware(() => { setPageLayout('wide') })",
      }),
    ).toEqual([]);
    expect(
      await run({
        ...files,
        "app/app.vue": "<template><NuxtPage /></template>",
      }),
    ).toEqual([]);
  });

  test("pairs a page with the components it renders, but not inside ClientOnly", async () => {
    const page = (template: string) => `<script setup lang="ts">
import UserMenu from '~/components/UserMenu.vue'
const { data: me } = await useMe()
</script>
<template>${template}</template>`;
    const files = {
      "app/composables/useMe.ts": useMe,
      "app/components/UserMenu.vue": component,
    };
    const rendered = await run({ ...files, "app/pages/index.vue": page("<UserMenu />") });
    expect(rendered).toHaveLength(1);
    expect(rendered[0]?.evidence?.map((item) => item.summary).join("\n")).toContain(
      "pages/index.vue",
    );
    expect(
      await run({ ...files, "app/pages/index.vue": page("<ClientOnly><UserMenu /></ClientOnly>") }),
    ).toEqual([]);
  });

  test("follows auto-imported components through Nuxt's directory naming", async () => {
    const diagnostics = await run({
      "app/composables/useMe.ts": useMe,
      "app/layouts/default.vue": `<script setup lang="ts">
const { data: me } = await useMe()
</script>
<template><div><ViewerSidebar /><slot /></div></template>`,
      "app/components/viewer/ViewerSidebar.vue": "<template><nav><LazyBaseRow /></nav></template>",
      "app/components/base/Row.vue": component,
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.related?.map((item) => item.file.replace(/^.*\/app\//, ""))).toEqual([
      "layouts/default.vue",
      "components/base/Row.vue",
    ]);
  });

  test("does not infer component names from filenames after a registration snapshot goes stale", async () => {
    const root = mkdtempSync(join(tmpdir(), "doctor-ssr-components-"));
    const components = join(root, "app/components");
    const widgets = join(root, "app/widgets");
    const legacy = join(components, "ProfileCard.vue");
    const widget = join(widgets, "ProfileCard.vue");
    const page = join(root, "app/pages/index.vue");
    const unrelated = join(components, "Unrelated.vue");
    const writeManifest = (added: boolean) =>
      writeFileSync(
        join(root, ".nuxt/doctor.manifest.json"),
        JSON.stringify({
          generatedAt: "2999-01-01T00:00:00.000Z",
          autoImportEnabled: true,
          appRegistrationIgnore: { patterns: [], layerRoots: [root], fileHash: null },
          appRegistration: {
            components: {
              files: [legacy, widget, ...(added ? [unrelated] : [])],
              directories: [
                {
                  path: components,
                  patterns: ["**/*.vue"],
                  entries: added ? ["ProfileCard.vue", "Unrelated.vue"] : ["ProfileCard.vue"],
                },
                { path: widgets, patterns: ["**/*.vue"], entries: ["ProfileCard.vue"] },
              ],
            },
          },
          resolvedComponents: [
            { name: "LegacyProfileCard", file: legacy, mode: "all" },
            { name: "ProfileCard", file: widget, mode: "all" },
            ...(added ? [{ name: "LegacyUnrelated", file: unrelated, mode: "all" }] : []),
          ],
        }),
      );
    const diagnostics = async () =>
      (
        await runViteDoctor({ root, rules: noSsrRefetchOfSharedKey.meta.id, cache: false })
      ).diagnostics.filter((item) => item.code === "NUXT0095");

    try {
      for (const dir of [components, widgets, join(root, "app/pages"), join(root, ".nuxt")])
        mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ dependencies: { nuxt: "4.6.4" } }),
      );
      writeFileSync(
        join(root, "nuxt.config.ts"),
        `export default defineNuxtConfig({ components: [
          { path: '~/components', prefix: 'Legacy' }, { path: '~/widgets' },
        ] })`,
      );
      const fetchMe = "const { data: me } = useFetch('/api/me', { key: 'me' })";
      writeFileSync(legacy, `<script setup>${fetchMe}</script><template>{{ me }}</template>`);
      writeFileSync(widget, "<template><div /></template>");
      writeFileSync(page, `<script setup>${fetchMe}</script><template><ProfileCard /></template>`);

      writeManifest(false);
      expect(await diagnostics()).toEqual([]);
      writeFileSync(unrelated, "<template><div /></template>");
      expect(await diagnostics()).toEqual([]);
      writeManifest(true);
      expect(await diagnostics()).toEqual([]);

      writeManifest(false);
      writeFileSync(
        page,
        `<script setup>import ProfileCard from '~/components/ProfileCard.vue'; ${fetchMe}</script>
<template><ProfileCard /></template>`,
      );
      expect(await diagnostics()).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ignores composables in an SPA", async () => {
    expect(
      await run({
        "nuxt.config.ts": "export default defineNuxtConfig({ ssr: false })",
        "app/composables/useMe.ts": useMe,
        "app/middleware/auth.global.ts": middleware,
        "app/layouts/default.vue": layout,
      }),
    ).toEqual([]);
  });
});
