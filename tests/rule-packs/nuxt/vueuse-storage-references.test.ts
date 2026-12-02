import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { preferUseStorage } from "../../../src/rule-packs/nuxt/rules/vueuse.ts";

test("Rule-34/App app/composables/useLocalState.ts:21 checks the browser global, not the ref", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseStorage],
    files: {
      "app/composables/useLocalState.ts": `import { useLocalStorage } from '@vueuse/core'
export function useLocalState(key: string, initialValue: string) {
  const state = useState(key, () => initialValue)
  const localStorage = useLocalStorage(key, initialValue, { writeDefaults: false })
  const hasStoredValue = import.meta.client && globalThis.localStorage.getItem(key) !== null
  if (hasStoredValue) state.value = localStorage.value
  return state
}`,
      "app/stores/useSettingsStore.ts": "const storage = piniaPluginPersistedstate.localStorage()",
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.range?.line)).toEqual([5]);
});

test("incubrain/foundry layer/app/composables/useAppStorage.ts:43 can enumerate keys", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseStorage],
    files: {
      "nuxt.config.ts": "export default defineNuxtConfig({ extends: ['./layer'] })",
      "layer/nuxt.config.ts": "export default defineNuxtConfig({})",
      "layer/app/composables/useAppStorage.ts": `export function all(prefix: string) {
  if (import.meta.server) return []
  return Object.keys(localStorage).filter(key => key.startsWith(prefix))
}
const size = window.sessionStorage.length
const firstKey = window['sessionStorage'].key(0)
const theme = window['localStorage'].getItem('theme')
const origin = sessionStorage.getItem('origin')`,
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.range?.line)).toEqual([7, 8]);
});

test("normal script cannot see setup locals, but setup can see module bindings", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseStorage],
    files: {
      "app/components/Storage.vue": `<script setup>
import { storageHost as self } from './host'
const localStorage = useLocalStorage('theme', 'light')
const theme = localStorage.value
const setting = sessionStorage.value
</script>
<script>
const sessionStorage = { value: 'default' }
export function readTheme() {
  self.localStorage.getItem('theme')
  return localStorage.getItem('theme')
}
</script>
<template><p>{{ theme }} {{ setting }}</p></template>`,
      "app/components/host.js": "export const storageHost = { localStorage: new Map() }",
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.range?.line)).toEqual([11]);
});

test("class keys are storage references only when computed", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseStorage],
    files: {
      "app/utils/adapter.ts": `class Adapter {
  localStorage() { return new Map() }
  sessionStorage = new Map();
  [localStorage.getItem('name') ?? 'read']() { return new Map() }
}`,
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.range?.line)).toEqual([4]);
});

test("optional storage and qualified built-in enumeration still list keys", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseStorage],
    files: {
      "app/utils/list.ts": `if (import.meta.client) Object.keys(window?.localStorage)
globalThis.Object.keys(globalThis.localStorage)
self.Reflect.ownKeys(window.sessionStorage)
function shadowed(globalThis: { Object: { keys(value: Storage): void } }) {
  globalThis.Object.keys(localStorage)
}
function custom(Object: { keys(value: Storage): void }) {
  Object.keys(localStorage)
}
window?.localStorage.getItem('theme')`,
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.range?.line)).toEqual([5, 8, 10]);
});
