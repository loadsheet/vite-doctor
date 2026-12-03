import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { requireUsePrefix } from "../../../src/rule-packs/vue/rules/vue/require-use-prefix/index.ts";

test("rolldown/repl app/state/bundler.ts:28", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: requireUsePrefix,
    framework: "nuxt",
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: new Date(Date.now() + 10000).toISOString(),
        nuxtVersion: "4.5.2",
        appDir: "app",
        autoImportEnabled: true,
        autoImports: [
          { name: "useSourceFile", from: "app/composables/source-file.ts" },
          { name: "useWorkspace", as: "useActiveWorkspace", from: "app/composables/workspace.ts" },
        ],
        components: [],
        layers: [],
      }),
      "app/state/bundler.ts": `export const defaultFiles = () => {
  return new Map([[DEFAULT_ENTRY, useSourceFile(DEFAULT_ENTRY, codeTemplate, true)]])
}
export function workspace() { return useActiveWorkspace() }`,
      "app/composables/source-file.ts": `export function useSourceFile(filename, code, isEntry) {
  const { uri, model } = createModel(filename, code)
  return { filename, code, isEntry, uri, model }
}`,
      "app/composables/workspace.ts": `import { useWorkspaceKey } from './key'
export function useWorkspace() { return useWorkspaceKey() }`,
      "app/composables/key.ts": `import { inject } from 'vue'
export function useWorkspaceKey() { return inject('workspace') }`,
    },
  });
  expect(diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining("workspace() calls useActiveWorkspace()"),
  ]);
});

test("Rule-34/App app/assets/js/fluid-player-loader.ts:39", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: requireUsePrefix,
    framework: "nuxt",
    files: {
      "app/assets/js/fluid-player-loader.ts": `import { useIdleTask } from '~/composables/useIdleTask'
export function prefetchFluidPlayerWhenIdle() {
  const { schedule } = useIdleTask()
  schedule(() => void loadFluidPlayer(), 4000)
}
export function trackPlayer() { onMounted(loadFluidPlayer) }`,
      "app/composables/useIdleTask.ts": `export function useIdleTask() {
  function schedule(callback, timeout = 2000) {
    if ('requestIdleCallback' in window) {
      window.requestIdleCallback(callback, { timeout })
      return
    }
    globalThis.setTimeout(callback, timeout)
  }
  return { schedule }
}`,
    },
  });
  expect(diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining("trackPlayer() calls onMounted()"),
  ]);
});

test("directus/docs app/router.options.ts:20", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: requireUsePrefix,
    framework: "nuxt",
    files: {
      "app/router.options.ts": `import { useMutationObserver, useTemplateRefsList } from '@vueuse/core'
export function scrollToHashWhenReady(hash) {
  const root = document.getElementById('docs-scroll') ?? document.body
  const { stop } = useMutationObserver(root, () => {
    if (window.location.hash !== hash || !scrollToHash(root, hash)) return
    stop()
    window.clearTimeout(timeout)
  }, { childList: true, subtree: true })
  const timeout = window.setTimeout(stop, 3000)
}
export function listRefs() { return useTemplateRefsList() }`,
    },
  });
  expect(diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining("listRefs() calls useTemplateRefsList()"),
  ]);
});

test("recognizes known Vue auto-imports without a Nuxt registry", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: requireUsePrefix,
    framework: "nuxt",
    files: {
      "app/read.ts": `import { useAttrs } from '#imports'
export function readAttrs() { return useAttrs() }
export function readSlots() { return useSlots() }
export function skipUnknown() { return useIdleTask() }`,
    },
  });
  expect(diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining("readAttrs() calls useAttrs()"),
    expect.stringContaining("readSlots() calls useSlots()"),
  ]);
});

test("honors the Nuxt registry for explicit imports, implicit imports, and barrels", async () => {
  const { diagnostics } = await runRuleFixture({
    rule: requireUsePrefix,
    framework: "nuxt",
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: new Date(Date.now() + 10000).toISOString(),
        nuxtVersion: "4.5.2",
        appDir: "app",
        autoImportEnabled: true,
        autoImports: [
          { name: "useAttrs", from: "app/helpers.ts" },
          { name: "useSlots", from: "app/helpers.ts" },
          { name: "useWorkspace", from: "app/helpers.ts" },
        ],
        components: [],
        layers: [],
      }),
      "app/helpers.ts": `import { inject } from 'vue'
export function useAttrs() { return {} }
export function useSlots() { return {} }
export function useWorkspace() { return inject('workspace') }`,
      "app/barrel.ts": `export { useAttrs as useBarrelAttrs, useWorkspace } from '#imports'
import { useSlots } from '#imports'
export { useSlots as useBarrelSlots }`,
      "app/read.ts": `import { useAttrs } from '#imports'
import { useBarrelAttrs, useBarrelSlots, useWorkspace } from './barrel'
export function readAttrs() { return useAttrs() }
export function readSlots() { return useSlots() }
export function readBarrelAttrs() { return useBarrelAttrs() }
export function readBarrelSlots() { return useBarrelSlots() }
export function readWorkspace() { return useWorkspace() }`,
    },
  });
  expect(diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining("readWorkspace() calls useWorkspace()"),
  ]);
});

test.each([
  ["useRouteHash", "", "undefined, { route }", "undefined, { route, router }"],
  ["useRouteParams", "'id'", "'id', '', { router }", "'id', '', { route, router }"],
  ["useRouteQuery", "'q'", "'q', '', { mode: 'push' }", "'q', '', { route, router }"],
])(
  "traces %s only when the call needs default router injection",
  async (api, omitted, partial, explicit) => {
    const { diagnostics } = await runRuleFixture({
      rule: requireUsePrefix,
      framework: "vue",
      files: {
        "src/barrel.ts": `export { ${api} } from '@vueuse/router'`,
        "src/read.ts": `import { ${api} } from '@vueuse/router'
import { ${api} as useFromBarrel } from './barrel'
export function defaults() { return ${api}(${omitted}) }
export function partial(route, router) { return ${api}(${partial}) }
export function supplied(route, router) { return ${api}(${explicit}) }
export function barrelSupplied(route, router) { return useFromBarrel(${explicit}) }
export function barrelDefaults() { return useFromBarrel(${omitted}) }`,
      },
    });
    expect(diagnostics.map(({ why }) => why)).toEqual([
      expect.stringContaining(`defaults() calls ${api}()`),
      expect.stringContaining(`partial() calls ${api}()`),
      expect.stringContaining(`barrelDefaults() calls ${api}()`),
    ]);
  },
);
