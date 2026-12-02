import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../../src/core/testkit.js";
import { noInheritedKeyLookup } from "../../../src/rule-packs/typescript/index.js";

const project = createProjectFixture({ framework: "vite", files: { "tsconfig.json": "{}" } });
afterAll(() => project.dispose());

async function run(source: string, file = "src/index.ts") {
  const result = await project.run({ rule: noInheritedKeyLookup, files: { [file]: source } });
  return result.diagnostics;
}

test.each([
  [
    "the full match of a regex whose every alternative needs a delimiter (Mokkapps/nuxt-email-renderer src/runtime/server/utils/render.ts:112)",
    `const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&#39;': "'",
}
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&[a-z]+;|&#\\d+;/gi, match => HTML_ENTITIES[match] || match)
}`,
  ],
  [
    "the first item of a match array whose regex needs a delimiter",
    `const UNITS: Record<string, number> = { '1s': 1, '1m': 60 }
export function unit(text: string) {
  const found = /\\d[smh]/.exec(text)
  return found ? UNITS[found[0]] : undefined
}`,
  ],
  [
    "an enum member that the table defines as its own key (pipipi-pikachu/PPTist src/configs/shapes.ts:829)",
    `import { ShapePathFormulasKeys } from '@/types/slides'
export const SHAPE_PATH_FORMULAS: Record<string, { formula: (w: number, h: number, v: number[]) => string }> = {
  [ShapePathFormulasKeys.STAR_5]: { formula: () => '' },
  [ShapePathFormulasKeys.STAR_6]: { formula: () => '' },
}
export const SHAPE_LIST = [{ path: SHAPE_PATH_FORMULAS[ShapePathFormulasKeys.STAR_6].formula(200, 200, [1]) }]`,
  ],
  [
    "a member of a local string enum",
    `enum Mode { Light = 'light', Dark = 'dark' }
const colors: Record<string, string> = { light: '#fff', dark: '#000' }
export const background = colors[Mode.Dark]`,
  ],
  [
    "a key checked against an allowlist before a loop counter moves (taovc/pr-cockpit core/agent/commandGuard.ts:104)",
    `const CMD_PREFIX_WORDS = new Set(['command', 'exec', 'env', 'sudo'])
const PREFIX_VALUE_FLAGS: Record<string, string[]> = { env: ['-u'], sudo: ['-u', '-g'] }
export function commandStart(tokens: string[]): number {
  let i = 0
  while (i < tokens.length) {
    const t = tokens[i]!
    if (!CMD_PREFIX_WORDS.has(t)) break
    i++
    const valueFlags = PREFIX_VALUE_FLAGS[t] ?? []
    while (tokens[i]?.startsWith('-')) {
      const f = tokens[i++]!
      if (valueFlags.includes(f)) i++
    }
  }
  return i
}`,
  ],
  [
    "the current locale of Nuxt i18n (BobbyLin23/personal-website app/app.vue:20)",
    `const { locale } = useI18n()
const uiLocaleMap: Record<string, string> = { en: 'en', zh: 'zh_cn', 'zh-TW': 'zh_tw' }
export const uiLocale = computed(() => uiLocaleMap[locale.value] || 'en')`,
  ],
  [
    "the value of a ref typed with keyof typeof the table (CorentinTh/it-tools src/tools/bip39-generator/bip39-generator.vue:43)",
    `import { ref } from 'vue'
const languages = { 'English': ['a'], 'Czech': ['b'] }
const language = ref<keyof typeof languages>('English')
export const words = () => languages[language.value]`,
  ],
  [
    "a month and year formatted from a date (vercel-labs/knowledge-agent-template apps/app/app/composables/useChats.ts:37)",
    `export function group(chats: { createdAt: string }[]) {
  const older: Record<string, unknown[]> = {}
  for (const chat of chats) {
    const chatDate = new Date(chat.createdAt)
    const monthYear = chatDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
    if (!older[monthYear]) older[monthYear] = []
    older[monthYear].push(chat)
  }
  return older
}`,
  ],
  [
    "rest arguments that every call of a local helper writes as literals (marcus-universe/SoundNinja src/utils/themeTokens.ts:267)",
    `function parseCssVars(css: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const m of css.matchAll(/(--[\\w-]+)\\s*:\\s*([^;]+)/g)) result[m[1].trim()] = m[2].trim()
  return result
}
export function parseThemeCss(css: string) {
  const vars = parseCssVars(css)
  const out: Partial<Record<'bg' | 'tabText', string>> = {}
  const setFrom = (key: 'bg' | 'tabText', ...candidates: string[]) => {
    for (const name of candidates) {
      if (vars[name]) {
        out[key] = vars[name]
        return
      }
    }
  }
  setFrom('bg', '--color-bg', '--color-bg-dark')
  setFrom('tabText', '--tab-text', '--sound-text', '--text-light')
  return out
}`,
  ],
  [
    "a parameter that every call of a local helper passes as a literal",
    `declare const env: Record<string, string | undefined>
function read(name: string) { return env[name] }
export const url = read('DATABASE_URL') ?? read('POSTGRES_URL')`,
  ],
  [
    "the code of an error narrowed to the class the table is keyed by (wolfstar-project/wolfstar.rocks server/utils/appeals/route.ts:44)",
    `import { AppealFormError } from '#server/utils/appeals/forms'
const FORM_ERROR_RESPONSES = {
  invalid: [400, 'Invalid form'],
  unknown: [404, 'Form not found'],
} as const satisfies Record<AppealFormError['code'], readonly [number, string]>
export function throwAppealFormError(error: unknown): never {
  if (!(error instanceof AppealFormError)) throw error
  const [status, message] = FORM_ERROR_RESPONSES[error.code]
  throw new Error(\`\${status} \${message}\`)
}`,
  ],
])("ignores %s", async (_name, source) => {
  expect(await run(source)).toEqual([]);
});

test("reports only the table lookup inside a local helper whose returned key lists are literals (AhoyLemon/kinda.fun src/views/stats/Stats.vue:802)", async () => {
  const diagnostics =
    await run(`export function convert(data: Record<string, unknown>, game: string, subcollection: string) {
  const getTimestampFieldsForSubcollection = (game: string, subcollection: string): string[] | undefined => {
    const timestampMap = {
      general: { players: ['lastPlayed'] },
      sisyphus: { cheevos: ['lastEarned'], purchases: ['lastPurchased'] },
    }
    return timestampMap[game]?.[subcollection]
  }
  const timestampFields = getTimestampFieldsForSubcollection(game, subcollection)
  if (timestampFields) {
    timestampFields.forEach((field: string) => {
      if (data[field]) data[field] = String(data[field])
    })
  }
  return data
}`);
  expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
    expect.stringContaining("timestampMap[game]"),
  ]);
});

test.each([
  [
    "the full match of a regex with an alternative of letters only",
    "const ENTITIES: Record<string, string> = { '&amp;': '&' }\nexport const decode = (text: string) => text.replace(/&[a-z]+;|[a-z]+/g, (match) => ENTITIES[match] ?? match)",
  ],
  [
    "a regex alternative inside a group containing a literal closing parenthesis",
    "const table: Record<string, string> = { a: 'a' }\nexport const read = (text: string) => text.replace(/(?:[)]|toString)/g, (match) => table[match] ?? match)",
  ],
  [
    "a full regex match whose only delimiter is trimmed",
    "const table: Record<string, string> = { a: 'a' }\nexport const read = (text: string) => text.replace(/ toString/g, (match) => table[match.trim()] ?? match)",
  ],
  [
    "a date-named method on an unrelated object",
    "const table: Record<string, number> = { a: 1 }\nexport const read = (input: { toISOString(): string }) => table[input.toISOString()]",
  ],
  [
    "a parameter after a spread argument",
    "const table: Record<string, number> = { a: 1 }\nfunction read(first: string, key: string, ...rest: string[]) { return table[key] }\nexport const result = (input: [string, string]) => read(...input, 'a')",
  ],
  [
    "rest arguments mutated before iteration",
    `const table: Record<string, number> = { a: 1 }
export function read(input: string) {
  function collect(...keys: string[]) {
    keys.push(input)
    for (const key of keys) console.log(table[key])
  }
  collect('a')
}`,
  ],
  [
    "a computed key from a different enum with the same name",
    `enum Keys { A = 'a' }
const table: Record<string, number> = { [Keys.A]: 1 }
export function read() {
  enum Keys { A = 'toString' }
  return table[Keys.A]
}`,
  ],
  [
    "an enum member the table does not define",
    "import { Keys } from './keys'\nconst table: Record<string, number> = { [Keys.A]: 1 }\nexport const b = table[Keys.B]",
  ],
  [
    "a key that a loop reassigns after the allowlist check",
    "const ALLOWED = new Set(['a', 'b'])\nconst table: Record<string, number> = { a: 1, b: 2 }\nexport function f(tokens: string[]) { let t = tokens[0]; if (!ALLOWED.has(t)) return; t = tokens[1]; return table[t] }",
  ],
  [
    "the value of a ref typed as string",
    "import { ref } from 'vue'\nconst table = { a: 1 }\nconst name = ref<string>('a')\nexport const value = () => table[name.value]",
  ],
  [
    "a local helper called once with runtime data",
    "declare const env: Record<string, string | undefined>\nfunction read(name: string) { return env[name] }\nexport const url = (input: string) => read('DATABASE_URL') ?? read(input)",
  ],
  [
    "an exported helper whose callers live elsewhere",
    "declare const env: Record<string, string | undefined>\nexport function read(name: string) { return env[name] }\nexport const url = read('DATABASE_URL')",
  ],
  [
    "a local helper that returns caller data as the key list",
    "export function pick(data: Record<string, unknown>, input: string[]) { const fields = () => input; for (const field of fields()) console.log(data[field]) }",
  ],
  [
    "the code of an error narrowed to another class",
    "import { AppealFormError, OtherError } from './forms'\nconst RESPONSES = { invalid: 400 } as const satisfies Record<AppealFormError['code'], number>\nexport function f(error: unknown) { if (!(error instanceof OtherError)) throw error; return RESPONSES[error.code] }",
  ],
])("reports %s", async (_name, source) => {
  expect(await run(source)).toHaveLength(1);
});

test("reports a helper that the SFC template also calls (NationalGenomicsInfrastructure/ngi-firn app/components/project/ProjectDetails.vue:122)", async () => {
  const source = `<script setup lang="ts">
const GROUPS: Record<string, string[]> = { dates: ['opened'], people: ['owner'] }
const items = defineProps<{ keys: string[] }>()
function entries(groupKey: string) {
  return GROUPS[groupKey]
}
const first = entries('dates')
</script>

<template>
  <div v-for="key in items.keys" :key="key">{{ entries(key) }}</div>
</template>`;
  expect(await run(source, "src/Details.vue")).toHaveLength(1);
});

test("reports a helper in an SFC whose template lives in another file", async () => {
  const source = `<script setup lang="ts">
const GROUPS: Record<string, string[]> = { dates: ['opened'] }
function entries(groupKey: string) {
  return GROUPS[groupKey]
}
const first = entries('dates')
</script>

<template lang="pug" src="./Details.pug"></template>`;
  expect(await run(source, "src/External.vue")).toHaveLength(1);
});
