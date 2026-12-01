import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { preferExplicitUseStateKeyInExportedComposables } from "../../../src/rule-packs/nuxt/rules/nuxt/prefer-explicit-use-state-key-in-exported-composables.ts";

test.each([
  'const [key] = ["counter"]; export function useCounter() { return useState(key, () => 0) }',
  'const [, key] = [getValue(), "counter"]; export function useCounter() { return useState(key, () => 0) }',
  'const { key } = { key: "counter" }; export function useCounter() { return useState(key, () => 0) }',
  'const { state: key } = { state: "counter" }; export function useCounter() { return useState(key, () => 0) }',
  'const { ["key"]: key } = { key: "counter" }; export function useCounter() { return useState(key, () => 0) }',
  'const { ["__proto__"]: key } = { ["__proto__"]: "counter" }; export function useCounter() { return useState(key, () => 0) }',
  'const field = "key"; const { [field]: key } = { key: "counter" }; export function useCounter() { return useState(key, () => 0) }',
  'const { state: [key] } = { state: ["counter" as const] } as const; export function useCounter() { return useState(key, () => 0) }',
  'const prefix = "counter"; const [key] = [prefix + ":count"]; export function useCounter() { return useState(key, () => 0) }',
  'const value = <string>input; const KEY = "counter"; export function useCounter() { return useState(KEY, () => 0) }',
  'const KEY = <string>"counter"; export function useCounter() { return useState(KEY, () => 0) }',
  'const KEY = "counter"; export function useCounter() { return useState(KEY, () => 0) }',
  'export const KEY = "counter"; export const useCounter = () => useState(KEY, () => 0)',
  'export function useCounter() { const key = "counter"; return useState(key, () => 0) }',
  'const key = "counter"; const alias = key; export function useCounter() { return useState(alias, () => 0) }',
  "const key = `counter`; export function useCounter() { return useState(key, () => 0) }",
  "export function useCounter() { return useState(`counter`, () => 0) }",
  'const key = "counter" as const; export function useCounter() { return useState(key, () => 0) }',
  'const key = "counter" satisfies string; export function useCounter() { return useState(key, () => 0) }',
  'const prefix = "counter"; const key = prefix + ":count"; export function useCounter() { return useState(key, () => 0) }',
])("accepts explicit constant state keys: %s", async (source) => {
  const result = await runRuleFixture({
    rule: preferExplicitUseStateKeyInExportedComposables,
    framework: "nuxt",
    files: { "app/composables/useCounter.ts": source },
  });
  expect(result.diagnostics).toEqual([]);
});

test.each([
  "export function useCounter() { return useState(() => 0) }",
  "const key = () => 0; export function useCounter() { return useState(key) }",
  "export function useCounter() { return useState() }",
  "export function useCounter() { return useState<number>() }",
  "export function useCounter(init: () => number) { return useState(init) }",
  "const key = getKey(); export function useCounter() { return useState(key) }",
  "export function useCounter() { return useState(function () { return 0 }) }",
])("preserves diagnostics when no explicit key is proven: %s", async (source) => {
  const result = await runRuleFixture({
    rule: preferExplicitUseStateKeyInExportedComposables,
    framework: "nuxt",
    files: { "app/composables/useCounter.ts": source },
  });
  expect(result.diagnostics.map((d) => d.ruleId)).toEqual([
    preferExplicitUseStateKeyInExportedComposables.meta.id,
  ]);
});

// Nuxt's useState() uses a string first argument as the key, so with an initializer after it the
// first argument is the key whatever its value. Two arguments with a non-function first one or a
// template string are explicit keys.
test.each([
  // Rule-34/App app/composables/useLocalState.ts:4-5
  [
    "a parameter key with an initializer",
    `export function useLocalState<T>(key: string, initialValue: T) {
  const state = useState<T>(key, () => initialValue)
  const isStateHydrated = useState<boolean>(\`\${key}-is-hydrated\`, () => false)
  return { state, isStateHydrated }
}`,
  ],
  // directus/docs app/composables/useOgImageUrl.ts:7-8
  [
    "a const bound to a template string",
    `export function useOgImageUrl(input: Record<string, unknown>) {
  const key = \`og-image:\${JSON.stringify(input)}\`
  const state = useState<string | undefined>(key)
  return state
}`,
  ],
  [
    "a template string alone",
    "export function useCounter(id: string) { return useState(`counter:${id}`) }",
  ],
])("accepts an explicit dynamic key: %s", async (_name, source) => {
  const result = await runRuleFixture({
    rule: preferExplicitUseStateKeyInExportedComposables,
    framework: "nuxt",
    files: { "app/composables/useCounter.ts": source },
  });
  expect(result.diagnostics).toEqual([]);
});

test.each([
  "const [key] = getKeys(); export function useCounter() { return useState(key, () => 0) }",
  "const { key } = { key: getKey() }; export function useCounter() { return useState(key, () => 0) }",
  'let [key] = ["counter"]; export function useCounter() { return useState(key, () => 0) }',
  'const keys = ["counter"]; keys[0] = getKey(); const [key] = keys; export function useCounter() { return useState(key, () => 0) }',
  'const { key } = { key: "counter", ...getKeys() }; export function useCounter() { return useState(key, () => 0) }',
  'const { [getField()]: key } = { key: "counter" }; export function useCounter() { return useState(key, () => 0) }',
  'const [key] = [...getKeys(), "counter"]; export function useCounter() { return useState(key, () => 0) }',
  'const { key } = { key: "counter", key: getKey() }; export function useCounter() { return useState(key, () => 0) }',
  'const { key } = { get key() { return "counter" } }; export function useCounter() { return useState(key, () => 0) }',
  'const [key = "counter"] = [getKey()]; export function useCounter() { return useState(key, () => 0) }',
  'const [key] = ["counter"]; export function useCounter(key) { return useState(key, () => 0) }',
  'const key = "counter"; export function useCounter(key) { return useState(key, () => 0) }',
  'let key = "counter"; key = getKey(); export function useCounter() { return useState(key, () => 0) }',
  "const key = getKey(); export function useCounter() { return useState(key, () => 0) }",
  "const first = second; const second = first; export function useCounter() { return useState(first, () => 0) }",
  'const { __proto__: key } = { __proto__: "counter" }; export function useCounter() { return useState(key, () => 0) }',
])("accepts a non-function key before an initializer: %s", async (source) => {
  const result = await runRuleFixture({
    rule: preferExplicitUseStateKeyInExportedComposables,
    framework: "nuxt",
    files: { "app/composables/useCounter.ts": source },
  });
  expect(result.diagnostics).toEqual([]);
});
