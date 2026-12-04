import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../../src/core/testkit.ts";
import { noIndexKeyOnStatefulList } from "../../../src/rule-packs/vue/rules/vue/no-index-key-on-stateful-list.ts";
import { requireVForKey } from "../../../src/rule-packs/vue/rules/vue/require-v-for-key.ts";

const STATEFUL = `<script setup lang="ts">\nconst open = ref(false)\n</script>\n<template><div @click="open = !open"><slot /></div></template>`;
const project = createProjectFixture({ framework: "vue", files: { "Row.vue": STATEFUL } });
afterAll(() => project.dispose());

/** The key the fix names, `none` when it names no field, or `silent` when the rule reports nothing. */
function namedKey(suggestion: string | undefined): string {
  if (suggestion === undefined) return "silent";
  return /:key="([^"]+)"/.exec(suggestion)?.[1] ?? "none";
}

async function verified(script: string, source: string) {
  const result = await project.run({
    rule: requireVForKey,
    files: {
      "app.vue": `<script setup lang="ts">\nimport Row from './Row.vue'\n${script}\n</script>\n<template><Row v-for="item in ${source}" /></template>`,
    },
  });
  return namedKey(result.diagnostics[0]?.suggestion);
}

async function declared(script: string, source: string) {
  const result = await project.run({
    rule: noIndexKeyOnStatefulList,
    files: {
      "app.vue": `<script setup lang="ts">\nimport Row from './Row.vue'\n${script}\n</script>\n<template><Row v-for="(item, i) in ${source}" :key="i" /></template>`,
    },
  });
  return namedKey(result.diagnostics[0]?.suggestion);
}

// Shapes of the script an item's key is verified against: `[script, v-for source, key]`.
const verifiedShapes: [string, string, string, string][] = [
  ["a distinct literal id", "const rows = [{ id: 1 }, { id: 2 }]", "rows", "item.id"],
  ["a repeated literal id", "const rows = [{ id: 1 }, { id: 1 }]", "rows", "none"],
  [
    "a wrapped literal array",
    "const rows = [{ id: 'a' }, { id: 'b' }] as const",
    "rows",
    "item.id",
  ],
  ["a literal id that is not a value", "const rows = [{ id: 1 }, { id: NaN }]", "rows", "none"],
  ["a computed literal key", "const rows = [{ ['id']: 1 }, { ['id']: 2 }]", "rows", "none"],
  ["a spread in a literal", "const rows = [{ ...a, id: 1 }]", "rows", "none"],
  [
    "uuid before key",
    "const rows = [{ key: 1, uuid: 'a' }, { key: 2, uuid: 'b' }]",
    "rows",
    "item.uuid",
  ],
  ["an empty literal", "const rows = []", "rows", "none"],
  [
    "a ref with a typed id",
    "interface Row { id: string }\nconst rows = ref<Row[]>([])",
    "rows",
    "item.id",
  ],
  [
    "a ref with an optional id",
    "interface Row { id?: string }\nconst rows = ref<Row[]>([])",
    "rows",
    "none",
  ],
  [
    "a ref with a boolean id",
    "interface Row { id: boolean }\nconst rows = ref<Row[]>([])",
    "rows",
    "none",
  ],
  [
    "a ref with a symbol key",
    "interface Row { key: symbol }\nconst rows = ref<Row[]>([])",
    "rows",
    "item.key",
  ],
  ["a ref with a Array<T> type", "const rows = ref<Array<{ id: number }>>([])", "rows", "item.id"],
  [
    "a ref with a readonly array",
    "const rows = ref<readonly { id: number }[]>([])",
    "rows",
    "item.id",
  ],
  [
    "a ref with a type alias",
    "type Row = { id: number }\nconst rows = ref<Row[]>([])",
    "rows",
    "item.id",
  ],
  [
    "a ref with an intersection",
    "type A = { id: number }\ntype B = { name: string }\nconst rows = ref<(A & B)[]>([])",
    "rows",
    "none",
  ],
  ["a ref with a computed id", "const rows = ref<{ ['id']: number }[]>([])", "rows", "none"],
  ["a typed binding", "const rows: { id: number }[] = []", "rows", "item.id"],
  ["a reactive call", "const rows = reactive([{ id: 1 }, { id: 2 }])", "rows", "item.id"],
  ["an unknown call", "const rows = useRows([{ id: 1 }, { id: 2 }])", "rows", "none"],
  [
    "a props macro",
    "const props = defineProps<{ rows: { id: string }[] }>()",
    "props.rows",
    "item.id",
  ],
  [
    "a props macro through $props",
    "defineProps<{ rows: { id: string }[] }>()",
    "$props.rows",
    "item.id",
  ],
  ["a bare props macro", "defineProps<{ rows: { id: string }[] }>()", "rows", "item.id"],
  [
    "a props macro with an optional member",
    "defineProps<{ rows?: { id: string }[] }>()",
    "rows",
    "item.id",
  ],
  [
    "a destructured prop",
    "const { rows } = defineProps<{ rows: { id: string }[] }>()",
    "rows",
    "item.id",
  ],
  [
    "a renamed destructured prop",
    "const { list: rows } = defineProps<{ list: { id: string }[] }>()",
    "rows",
    "item.id",
  ],
  [
    "a destructured prop with an empty default",
    "const { rows = [] } = defineProps<{ rows?: { id: string }[] }>()",
    "rows",
    "item.id",
  ],
  [
    "a destructured prop with a literal default",
    "const { rows = [{ id: 1 }, { id: 2 }] } = defineProps<{ rows?: { id: number }[] }>()",
    "rows",
    "item.id",
  ],
  [
    "a destructured prop with a repeated default",
    "const { rows = [{ id: 1 }, { id: 1 }] } = defineProps<{ rows?: { id: number }[] }>()",
    "rows",
    "none",
  ],
  [
    "withDefaults with a function default",
    "withDefaults(defineProps<{ rows?: { id: number }[] }>(), { rows: () => [{ id: 1 }, { id: 2 }] })",
    "rows",
    "item.id",
  ],
  [
    "withDefaults with an empty default",
    "withDefaults(defineProps<{ rows?: { id: number }[] }>(), { rows: () => [] })",
    "rows",
    "item.id",
  ],
  [
    "withDefaults with a computed default",
    "withDefaults(defineProps<{ rows?: { id: number }[] }>(), { ['rows']: () => [] })",
    "rows",
    "none",
  ],
  [
    "withDefaults with a non-object default",
    "withDefaults(defineProps<{ rows?: { id: number }[] }>(), makeDefaults())",
    "rows",
    "none",
  ],
  [
    "withDefaults with a default that is not an array",
    "withDefaults(defineProps<{ rows?: { id: number }[] }>(), { rows: () => makeRows() })",
    "rows",
    "none",
  ],
  [
    "a props macro with a computed member",
    "defineProps<{ [name]: { id: string }[] }>()",
    "rows",
    "none",
  ],
  [
    "a props macro whose type is an interface",
    "interface Props { rows: { id: string }[] }\ndefineProps<Props>()",
    "rows",
    "item.id",
  ],
  [
    "a props macro with two same-named interfaces",
    "interface Props { rows: { id: string }[] }\ninterface Props { rows: { key: string }[] }\ndefineProps<Props>()",
    "rows",
    "item.id",
  ],
  [
    "an import that hides the prop",
    "import rows from './rows'\ndefineProps<{ rows: { id: string }[] }>()",
    "rows",
    "none",
  ],
  [
    "a type import beside the prop",
    "import type { rows } from './rows'\ndefineProps<{ rows: { id: string }[] }>()",
    "rows",
    "item.id",
  ],
  [
    "a function that hides the prop",
    "function rows() { return [] }\ndefineProps<{ rows: { id: string }[] }>()",
    "rows",
    "none",
  ],
  [
    "a local that hides the prop",
    "const rows = useRows()\ndefineProps<{ rows: { id: string }[] }>()",
    "rows",
    "none",
  ],
  ["a source that is no name", "const rows = [{ id: 1 }]", "rows.value", "none"],
  ["an unknown source", "", "rows", "none"],
];

test.each(verifiedShapes)("verified key: %s", async (label, script, source, expected) => {
  const key = await verified(script, source);
  expect(key).toBe(expected);
});

// Shapes the unverified key suggestion reads: the template, a literal or the declared type.
const declaredShapes: [string, string, string, string][] = [
  ["a literal with a shared id", "const rows = ref([{ id: 1 }, { id: 1 }])", "rows", "item.id"],
  [
    "a literal where one object lacks the id",
    "const rows = ref([{ id: 1 }, { name: 'a' }])",
    "rows",
    "none",
  ],
  ["a literal with a non-object entry", "const rows = ref([{ id: 1 }, 2])", "rows", "none"],
  [
    "a literal with a spread",
    "const rows = ref([{ ...a, id: 1 }, { ...b, id: 2 }])",
    "rows",
    "item.id",
  ],
  [
    "a literal with a computed key",
    "const rows = ref([{ [id]: 1 }, { [id]: 2 }])",
    "rows",
    "item.id",
  ],
  [
    "a literal with quoted keys",
    "const rows = ref([{ 'uuid': 1 }, { 'uuid': 2 }])",
    "rows",
    "item.uuid",
  ],
  ["a literal with numeric keys", "const rows = ref([{ 1: 1 }, { 1: 2 }])", "rows", "none"],
  ["a ref array literal", "const rows = ref([{ key: 1 }])", "rows", "item.key"],
  ["a ref of a typed array", "const rows = ref<{ id?: string }[]>([])", "rows", "item.id"],
  [
    "a ref of a typed array alias",
    "type Rows = { id: string }\nconst rows = ref<Rows[]>([])",
    "rows",
    "item.id",
  ],
  ["a ref of a missing alias", "const rows = ref<Missing[]>([])", "rows", "none"],
  ["a ref of a qualified type", "const rows = ref<N.Row[]>([])", "rows", "none"],
  [
    "a ref of a typed array interface",
    "interface Row { uuid: string }\nconst rows = ref<Row[]>([])",
    "rows",
    "item.uuid",
  ],
  [
    "a ref whose alias redeclares",
    "type Row = { id: string }\ntype Row = { key: string }\nconst rows = ref<Row[]>([])",
    "rows",
    "item.key",
  ],
  ["a typed binding", "let rows: { id: number }[] = [{ name: 'a' }]", "rows", "none"],
  ["a wrapped call", "const rows = ref([{ id: 1 }, { id: 2 }]) as Ref<unknown>", "rows", "item.id"],
  [
    "a props macro",
    "const props = defineProps<{ rows: { id: string }[] }>()",
    "props.rows",
    "item.id",
  ],
  ["a props macro read bare", "defineProps<{ rows: { id: string }[] }>()", "rows", "item.id"],
  [
    "a props macro with a computed member",
    "defineProps<{ [rows]: { id: string }[] }>()",
    "rows",
    "item.id",
  ],
  ["a props macro with a method member", "defineProps<{ rows(): void }>()", "rows", "none"],
  [
    "a props macro with an optional member",
    "defineProps<{ rows?: { key: string }[] }>()",
    "rows",
    "item.key",
  ],
  [
    "a props macro with an alias",
    "type P = { rows: { id: string }[] }\ndefineProps<P>()",
    "rows",
    "item.id",
  ],
  [
    "a props macro with an intersection",
    "type A = { rows: { id: string }[] }\ndefineProps<A & { x: 1 }>()",
    "rows",
    "item.id",
  ],
  ["a props macro that refers back to itself", "type A = A\ndefineProps<A>()", "rows", "none"],
  [
    "a props macro through withDefaults",
    "withDefaults(defineProps<{ rows: { id: string }[] }>(), {})",
    "rows",
    "item.id",
  ],
  ["no script data", "", "rows", "none"],
];

test.each(declaredShapes)("declared key: %s", async (label, script, source, expected) => {
  const key = await declared(script, source);
  expect(key).toBe(expected);
});
