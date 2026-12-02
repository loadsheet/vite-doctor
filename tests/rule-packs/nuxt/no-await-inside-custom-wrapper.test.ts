import { describe, expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { noAwaitInsideCustomWrapper } from "../../../src/rule-packs/nuxt/rules/nuxt/no-await-inside-custom-wrapper.ts";

async function run(files: Record<string, string>) {
  const result = await runProjectFixture({
    rules: [noAwaitInsideCustomWrapper],
    framework: "nuxt",
    files,
  });
  return result.diagnostics;
}

describe("nuxt/fetch/no-await-inside-custom-wrapper", () => {
  test("resolves the awaited const in its lexical scope", async () => {
    const diagnostics = await run({
      "app/composables/scope.ts": `const pending = Promise.resolve(null)
async function useOutOfScope(flag: boolean) {
  if (flag) {
    const pending = useFetch('/api/user')
  }
  await pending
}
async function useInScope(flag: boolean) {
  const pending = useFetch('/api/user')
  if (flag) {
    const pending = useAsyncData('user', () => $fetch('/api/user'))
    await pending
  }
  await pending
}
async function useShadowed() {
  const pending = useFetch('/api/user')
  try { throw Promise.resolve(null) } catch (pending) {
    await pending
  }
  {
    const { pending } = { pending: Promise.resolve(null) }
    await pending
  }
  await pending
}
`,
    });

    expect(diagnostics.map((diagnostic) => diagnostic.range?.line)).toEqual([12, 14, 25]);
  });

  test("uses the Nuxt API binding for direct and indirect awaits", async () => {
    const diagnostics = await run({
      "app/composables/bindings.ts": `import { useAsyncData } from './other'
import { useFetch as fetchFromNuxt } from '#app'
import { useAsyncData as asyncDataFromNuxt } from '#imports'
async function useParameter(useFetch: () => Promise<string>) {
  const pending = useFetch()
  await pending
  await useFetch()
}
async function useUnrelated() {
  await useAsyncData()
  const useFetch = () => Promise.resolve(null)
  const pending = useFetch()
  await pending
}
async function useExplicitImports() {
  const pending = fetchFromNuxt('/api/user')
  await pending
  await asyncDataFromNuxt('user', () => $fetch('/api/user'))
}
`,
    });

    expect(diagnostics.map((diagnostic) => diagnostic.range?.line)).toEqual([17, 18]);
  });

  test("sees through transparent TypeScript expressions", async () => {
    const diagnostics = await run({
      "app/composables/typed.ts": `const useTyped = (async () => {
  const pending = useFetch('/api/user') as PromiseLike<unknown>
  await pending!
  await (useFetch('/api/user') satisfies PromiseLike<unknown>)
}) satisfies () => Promise<void>
`,
    });

    expect(diagnostics.map((diagnostic) => diagnostic.range?.line)).toEqual([3, 4]);
  });

  test.each([
    { current: false, enabled: false, expected: [5, 6] },
    { current: false, enabled: true, expected: [5, 6] },
    { current: true, enabled: false, expected: [6] },
    { current: true, enabled: true, expected: [5, 6] },
  ])(
    "respects recorded overrides but only current enablement (current=$current, enabled=$enabled)",
    async ({ current, enabled, expected }) => {
      const diagnostics = await run({
        "nuxt.config.ts":
          current && !enabled
            ? "export default defineNuxtConfig({ imports: { autoImport: false } })"
            : "export default defineNuxtConfig({})",
        ".nuxt/doctor.manifest.json": JSON.stringify({
          generatedAt: current ? new Date(Date.now() + 60_000).toISOString() : "2000-01-01",
          autoImportEnabled: enabled,
          autoImports: [
            { name: "useFetch", from: "app/utils/custom-fetch.ts" },
            { name: "useAsyncData", from: "#app/composables/asyncData" },
          ],
        }),
        "app/utils/custom-fetch.ts": "export const useFetch = async () => ({})",
        "app/composables/useData.ts": `import { useAsyncData as explicitData, useFetch as projectFetch } from '#imports'
async function useData() {
  await useFetch('/api/user')
  const pending = useAsyncData('user', () => $fetch('/api/user'))
  await pending
  await explicitData('posts', () => $fetch('/api/posts'))
  await projectFetch()
  const projectPending = useFetch()
  await projectPending
  const explicitPending = projectFetch()
  await explicitPending
}
`,
      });

      expect(diagnostics.map((diagnostic) => diagnostic.range?.line)).toEqual(expected);
    },
  );

  test("reports awaits far below the wrapper declaration", async () => {
    // incubrain/foundry layer/app/composables/useNavigation.ts
    const diagnostics = await run({
      "app/composables/useNavigation.ts": `export const useNavigation = async () => {
  const appConfig = useAppConfig()
  const searchableCollections = appConfig.content?.searchable || ['pages']

  /* -------------------------------- config -------------------------------- */

  const { data: config } = await useAsyncData('navigation_config', async () => {
    return (await queryCollection('navigation').first()) as NavigationConfig
  })

  /* --------------------------- content navigation -------------------------- */
  // Used for docs sidebar and search - auto-generated from content files

  const { data: contentNavigation } = await useAsyncData(
    'navigation_content',
    async () => {
      if (!searchableCollections?.length) return []
      return []
    },
  )

  return { config, contentNavigation }
}
`,
    });

    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0025", "NUXT0025"]);
    expect(diagnostics.map((diagnostic) => diagnostic.range?.line)).toEqual([7, 14]);
  });

  test("reports a wrapper that awaits a binding to useFetch", async () => {
    // chronosis/kanji-map app/composables/useMapTimeline.ts
    const diagnostics = await run({
      "app/composables/useMapTimeline.ts": `export async function useMapTimeline() {
  const pendingFetch = useFetch<MapResponse>('/api/map')
  const { data, pending, error, refresh } = pendingFetch

  const snapshots = computed(() => data.value?.snapshots ?? [])

  async function stepSnapshot(direction: -1 | 1) {
    const payload = await $fetch(\`/api/snapshots/\${direction}\`)
    return payload
  }

  await pendingFetch
  return { data, pending, error, refresh, snapshots, stepSnapshot }
}
`,
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.code).toBe("NUXT0025");
    expect(diagnostics[0]?.range?.line).toBe(12);
  });

  test("still reports an await right after the declaration", async () => {
    const diagnostics = await run({
      "app/composables/useUser.ts":
        'export function useUser() {\n  return await useFetch("/api/user")\n}\n',
    });

    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NUXT0025"]);
  });

  test("ignores awaits outside the wrapper's own body", async () => {
    const diagnostics = await run({
      "app/composables/useUser.ts": `export function useUser() {
  const reload = async () => {
    await useFetch("/api/user")
  }
  return { reload }
}

async function loadUser() {
  const pending = useAsyncData("user", () => $fetch("/api/user"))
  await pending
}
`,
      "app/composables/useReassigned.ts": `export async function useReassigned() {
  let pending = useFetch("/api/user")
  pending = Promise.resolve(null)
  await pending
}
`,
      "app/pages/index.vue":
        '<script setup lang="ts">\nconst pending = useFetch("/api/user")\nawait pending\nawait useAsyncData("k", () => $fetch("/api/k"))\n</script>\n<template><div /></template>',
    });

    expect(diagnostics).toEqual([]);
  });
});
