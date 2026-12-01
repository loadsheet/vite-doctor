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
