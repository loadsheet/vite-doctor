import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture, runProjectFixture } from "../../../src/core/testkit.ts";
import vueRulePack from "../../../src/rule-packs/vue/rules/vue/index.ts";
import { noIndexKeyOnStatefulList } from "../../../src/rule-packs/vue/rules/vue/no-index-key-on-stateful-list.ts";
import { requireVForKey } from "../../../src/rule-packs/vue/rules/vue/require-v-for-key.ts";

const RULE_ID = "vue/template/require-v-for-key";

const STATEFUL = `<script setup lang="ts">\nconst open = ref(false)\n</script>\n<template><div @click="open = !open"><slot /></div></template>`;
const project = createProjectFixture({
  framework: "vue",
  files: {
    "Row.vue": STATEFUL,
    "TodoRow.vue": STATEFUL,
    "Cell.vue": STATEFUL,
    "MyComp.vue": STATEFUL,
    "Line.vue": `<script setup lang="ts">\ndefineProps<{ text: string }>()\n</script>\n<template><span>{{ text }}</span></template>`,
  },
});
afterAll(() => project.dispose());

const IMPORTS = ["Row", "TodoRow", "Cell", "MyComp", "Line"]
  .map((name) => `import ${name} from './${name}.vue'`)
  .join("\n");

function diagnose(template: string, script = "const list = ref([])\nconst items = ref([])") {
  return project.run({
    rule: requireVForKey,
    files: {
      "app.vue": `<script setup lang="ts">\n${IMPORTS}\n${script}\n</script>\n<template>\n${template}\n</template>`,
    },
  });
}

test.each([
  // Ported from eslint-plugin-vue's valid cases.
  ["v-bind:key", '<div><div v-for="x in list" v-bind:key="x"></div></div>'],
  [":key", '<div><div v-for="x in list" :key="x.foo"></div></div>'],
  [
    "an unknown custom component",
    '<div><custom-component v-for="x in list"></custom-component></div>',
  ],
  [
    "a key on the template child",
    '<div><template v-for="x in list"><div :key="x"></div></template></div>',
  ],
  ["a slot outlet", '<div><slot v-for="x in list" :name="x"></slot></div>'],
  [
    "a slot outlet with a keyed fallback",
    '<div><slot v-for="x in list" :name="x"><div :key="x"></div></slot></div>',
  ],
  [
    "v-bind:key on the template",
    '<div><template v-for="x in list" v-bind:key="x"><MyComp /></template></div>',
  ],
  [
    ":key on the template",
    '<div><template v-for="x in list" :key="x.id"><MyComp /></template></div>',
  ],
  ["a keyed slot outlet", '<div><slot v-for="x in list" :key="x"><MyComp /></slot></div>'],
  // eslint-plugin-vue reports these; their items hold no state, so Vue's in-place patch is correct.
  ["an unkeyed element with text only", '<div><div v-for="x in list">{{ x.text }}</div></div>'],
  ["an element with a static key", '<div><div v-for="x in list" key="100"></div></div>'],
  [
    "a template with plain children",
    '<div><template v-for="x in list"><div></div></template></div>',
  ],
  [
    "a slot outlet with a plain fallback",
    '<div><slot v-for="x in list" :name="x"><div></div></slot></div>',
  ],
  // Doctor's narrowing.
  ["a stateless component", '<Line v-for="item in items" :text="item.text" />'],
  ["a RouterLink", '<RouterLink v-for="link in items" :to="link.to" />'],
  ["a hidden input", '<input v-for="item in items" type="hidden" :value="item.value">'],
  ["a v-bind object spread", '<Row v-for="item in items" v-bind="item" />'],
  ["a dynamic v-bind argument", '<Row v-for="item in items" :[attr]="item.id" />'],
  [
    "a template child with a v-bind spread",
    '<template v-for="item in items"><Row v-bind="item" /></template>',
  ],
  ["a numeric range", '<Row v-for="n in 5" />'],
  ["an inline array literal", "<Row v-for=\"label in ['a', 'b']\" :label />"],
  ["a string literal", "<input v-for=\"letter in 'abc'\">"],
  ["a static template string", '<input v-for="letter in `abc`">'],
  [
    "a conditional transition fragment",
    '<TransitionGroup><li v-if="show" v-for="item in items">{{ item.name }}</li></TransitionGroup>',
  ],
  [
    "a text-only transition fragment",
    '<TransitionGroup><template v-for="item in items">{{ item.name }}</template></TransitionGroup>',
  ],
  [
    "a named slot declared on TransitionGroup itself",
    '<TransitionGroup v-slot:other><li v-for="n in 3">{{ n }}</li></TransitionGroup>',
  ],
  [
    "an unknown slot declared on TransitionGroup itself",
    '<TransitionGroup v-slot:[slotName]><li v-for="n in 3">{{ n }}</li></TransitionGroup>',
  ],
  ["an empty nested loop with state", '<div v-for="item in items"><input v-for="n in []"></div>'],
  [
    "an empty nested transition loop",
    '<TransitionGroup><template v-for="item in items"><li v-for="n in []">{{ n }}</li></template></TransitionGroup>',
  ],
])("stays silent for %s", async (_name, template) => {
  const result = await diagnose(template);
  expect(result.diagnostics).toEqual([]);
});

test.each([
  ["a component that keeps state", '<TodoRow v-for="todo in items" :todo="todo" />'],
  ["a kebab-case component", '<todo-row v-for="todo in items" :todo="todo" />'],
  ["an input with v-model", '<input v-for="item in items" v-model="item.name">'],
  ["a native input", '<input v-for="item in items" :placeholder="item.label">'],
  ["a textarea", '<textarea v-for="item in items" />'],
  ["a fixed nested loop with state", '<div v-for="item in items"><input v-for="n in 1"></div>'],
  [
    "a TransitionGroup child",
    '<TransitionGroup tag="ul"><li v-for="item in items">{{ item.text }}</li></TransitionGroup>',
  ],
  [
    "a template with a component child",
    '<template v-for="item in items"><MyComp /><hr></template>',
  ],
  ["a component inside an unkeyed element", '<li v-for="item in items"><Row :item="item" /></li>'],
  [
    "a v-model input deep inside an element",
    '<li v-for="item in items"><label><input v-model="item.done" type="checkbox"></label></li>',
  ],
  ["props list", '<Row v-for="item in props.items" />'],
  [
    "a dropped spread on the structural template",
    '<template v-for="item in items" v-bind="item"><input :placeholder="item.name"></template>',
  ],
  [
    "a spread on one of several template children",
    '<template v-for="item in items"><input v-bind="item"><hr></template>',
  ],
  [
    "a keyed loop in a structural template",
    '<template v-for="item in items"><li v-for="child in item.children" :key="child.id"/><input :placeholder="item.name"></template>',
  ],
  [
    "a keyed loop inside a native wrapper",
    '<div v-for="row in items"><Cell v-for="cell in row.cells" :key="cell.id" /></div>',
  ],
  ["a keyed descendant", '<li v-for="item in items"><Row :key="item.id" /></li>'],
  ["a spread over a mutable array", '<input v-for="item in [...items]" :placeholder="item.name">'],
  ["an interpolated string source", '<input v-for="letter in `a${suffix}`">'],
])("reports %s", async (_name, template) => {
  const result = await diagnose(template);
  expect(result.diagnostics.map((diagnostic) => diagnostic.ruleId)).toEqual([RULE_ID]);
  expect(result.diagnostics[0]!.code).toBe("VUE0045");
});

test("reports both unkeyed levels that can independently lose state", async () => {
  const result = await diagnose(
    '<div v-for="row in items"><Cell v-for="cell in row.cells" :cell="cell" /></div>',
  );
  expect(result.diagnostics).toHaveLength(2);
  expect(result.diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining('<div v-for="row in items">'),
    expect.stringContaining('<Cell v-for="cell in row.cells">'),
  ]);
});

test("reports const array bindings that can be mutated in place", async () => {
  const result = await diagnose(
    '<Row v-for="tab in tabs" :label="tab" />',
    "const tabs = ['Profile', 'Billing']; function reorder() { tabs.reverse() }",
  );
  expect(result.diagnostics).toHaveLength(1);
});

test.each([
  '<TransitionGroup><li v-for="n in 3">{{ n }}</li></TransitionGroup>',
  '<TransitionGroup v-slot:default><li v-for="n in 3">{{ n }}</li></TransitionGroup>',
  '<TransitionGroup><Row v-for="n in 3" v-slot="scope">{{ scope.label }}</Row></TransitionGroup>',
  '<TransitionGroup><template #default><li v-for="item in items">{{ item.name }}</li></template></TransitionGroup>',
  '<TransitionGroup><template v-for="item in items"><li v-for="n in 1">{{ n }}</li></template></TransitionGroup>',
])("reports a proven transition warning for %s", async (template) => {
  const result = await diagnose(template);
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]!.confidence).toBe("proven");
  expect(result.diagnostics[0]!.why).toContain("children must be keyed");
});

test("keeps state-reuse advice when a conditional supplies a transition key", async () => {
  const result = await diagnose(
    '<TransitionGroup><input v-if="show" v-for="item in items"></TransitionGroup>',
  );
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]!.confidence).toBe("heuristic-medium");
  expect(result.diagnostics[0]!.why).not.toContain("children must be keyed");
});

test("names the failure mode and the state the component keeps", async () => {
  const result = await diagnose('<TodoRow v-for="todo in items" :todo="todo" />');
  const [diagnostic] = result.diagnostics;
  expect(diagnostic!.why).toContain('<TodoRow v-for="todo in items"> has no key');
  expect(diagnostic!.why).toContain("TodoRow.vue keeps local state in ref()");
  expect(diagnostic!.why).toContain("patches the list in place");
  expect(diagnostic!.confidence).toBe("heuristic-medium");
  expect(diagnostic!.evidence?.[0]?.file).toMatch(/TodoRow\.vue$/);
});

test("names the stateful descendant of an unkeyed element", async () => {
  const result = await diagnose('<li v-for="item in items"><Row :item="item" /></li>');
  expect(result.diagnostics[0]!.why).toContain(
    '<li v-for="item in items"> has no key and renders <Row>',
  );
});

test("marks unkeyed TransitionGroup children as proven", async () => {
  const result = await diagnose(
    '<TransitionGroup tag="ul"><li v-for="item in items">{{ item.text }}</li></TransitionGroup>',
  );
  expect(result.diagnostics[0]!.confidence).toBe("proven");
  expect(result.diagnostics[0]!.why).toContain("<TransitionGroup> children must be keyed.");
});

test("reports a component Doctor cannot read whose name says it holds input, with low confidence", async () => {
  const result = await diagnose('<UInput v-for="item in items" :model-value="item" />');
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]!.confidence).toBe("heuristic-low");
  expect(result.diagnostics[0]!.why).toContain("could not read <UInput>");
});

test("names the item's distinct literal id field without editing the template", async () => {
  const template = '<TodoRow v-for="todo in items" :todo-id="todo.id" />';
  const result = await diagnose(template, "const items = ref([{ id: 1 }, { id: 2 }])");
  const [diagnostic] = result.diagnostics;
  expect(diagnostic!.suggestion).toContain('such as :key="todo.id"');
  expect(diagnostic!.fix ?? null).toBeNull();
});

test("is not marked fixable", () => {
  expect(requireVForKey.meta.fixable).toBe(false);
});

test.each([
  [
    '<div v-for="item in items"><input><span v-for="item in children">{{ item.id }}</span></div>',
    'const items = ref([{ name: "a" }])',
  ],
  [
    '<div v-for="item in items"><input :placeholder="choices.map(item => item.id).join()"></div>',
    "const items = ref([])",
  ],
  [
    '<input v-for="item in items" :placeholder="item.name">',
    'const items = ref([{ id: 1, name: "a" }, { id: 1, name: "b" }])',
  ],
  [
    '<input v-for="item in items" :placeholder="item.id">',
    "const items = ref<{ id?: string }[]>([])",
  ],
  [
    '<input v-for="item in items" :placeholder="item.id.name">',
    "const items = ref<{ id: { name: string } }[]>([])",
  ],
  [
    '<input v-for="item in items">',
    'import { loadItems } from "./data"; const items: { id: string }[] = loadItems()',
  ],
  [
    '<input v-for="item in items" :placeholder="item.name">',
    'const items = ref([{ name: "a" }]); const { children } = defineProps<{ items: { id: string }[]; children: string[] }>()',
  ],
  [
    '<input v-for="item in items" :placeholder="item.name">',
    "const { children: items } = defineProps<{ items: { id: string }[]; children: { name: string }[] }>()",
  ],
  [
    '<input v-for="item in items">',
    'withDefaults(defineProps<{ items?: { id: string }[] }>(), { items: () => [{ id: "a" }, { id: "a" }] })',
  ],
  [
    '<input v-for="item in items">',
    'const { children: items = [{ id: "a" }, { id: "a" }] } = defineProps<{ children?: { id: string }[] }>()',
  ],
])("does not name an unverified key for %s (%s)", async (template, script) => {
  const result = await diagnose(template, script);
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]!.suggestion).toContain("such as its id");
  expect(result.diagnostics[0]!.fix ?? null).toBeNull();
});

test("does not use a normal script binding for a template prop of the same name", async () => {
  const result = await project.run({
    rule: requireVForKey,
    files: {
      "app.vue": `<script lang="ts">
const items = [{ id: 1 }, { id: 2 }]
export default { props: { items: Array } }
</script>
<template><input v-for="item in items" :placeholder="item.name"></template>`,
    },
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]!.suggestion).toContain("such as its id");
});

test.each([
  [false, "const items = [{ id: 1 }, { id: 2 }]", 'const items = [{ name: "a" }]'],
  [true, "const items = [{ id: 1 }, { id: 2 }]", 'const items = [{ name: "a" }]'],
  [
    false,
    "interface Item { id: string }",
    "interface Item { name: string }; const items: Item[] = []",
  ],
  [
    true,
    "interface Item { id: string }",
    "interface Item { name: string }; const items: Item[] = []",
  ],
])(
  "prefers the setup declaration (setup first: %s; module: %s)",
  async (setupFirst, moduleCode, setupCode) => {
    const normal = `<script lang="ts">${moduleCode}</script>`;
    const setup = `<script setup lang="ts">${setupCode}</script>`;
    const result = await project.run({
      rule: requireVForKey,
      files: {
        "app.vue": `${setupFirst ? setup + normal : normal + setup}
<template><input v-for="item in items" :placeholder="item.name"></template>`,
      },
    });
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.suggestion).toContain("such as its id");
  },
);

test("suggests the id field from the item type", async () => {
  const result = await diagnose(
    '<TodoRow v-for="todo in todos" :todo="todo" />',
    "interface Todo { id: string; title: string }\nconst todos = ref<Todo[]>([])",
  );
  expect(JSON.stringify(result.diagnostics[0])).toContain(':key=\\"todo.id\\"');
});

test.each([false, true])(
  "uses only the setup props macro for key evidence (setup first: %s)",
  async (setupFirst) => {
    const normal = `<script lang="ts">
function defineProps<T>(value: T) { return value }
const table = defineProps<{ items: { id: number }[] }>({ items: [{ id: 1 }] })
</script>`;
    const setup = `<script setup lang="ts">
withDefaults(defineProps<{ items?: { name: string }[] }>(), {
  items: () => [{ name: 'A' }, { name: 'B' }],
})
</script>`;
    const result = await project.run({
      rule: requireVForKey,
      files: {
        "app.vue": `${setupFirst ? setup + normal : normal + setup}
<template><input v-for="item in items" :placeholder="item.name"></template>`,
      },
    });
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.suggestion).toContain("such as its id");
  },
);

test.each([
  ["items", "const { children: items } = defineProps<{ children: { id: string }[] }>()"],
  ["items", "const props = defineProps<{ items: { id: string }[] }>()"],
  ["$props.items", "const props = defineProps<{ items: { id: string }[] }>()"],
  ["props.items", "const props = defineProps<{ items: { id: string }[] }>()"],
  [
    "items",
    'withDefaults(defineProps<{ items?: { id: string }[] }>(), { items: () => [{ id: "a" }, { id: "b" }] })',
  ],
  ["items", "const { items = [] } = defineProps<{ items?: { id: string }[] }>()"],
])("names a key from the props binding %s", async (source, script) => {
  const result = await diagnose(`<input v-for="item in ${source}">`, script);
  expect(result.diagnostics[0]!.suggestion).toContain('such as :key="item.id"');
  expect(result.diagnostics[0]!.fix ?? null).toBeNull();
});

test("never names the index when the item shows no id", async () => {
  const result = await diagnose('<Row v-for="(row, index) in items" :label="row.label" />');
  const [diagnostic] = result.diagnostics;
  expect(diagnostic!.suggestion).toContain("a stable, unique field of the item");
  expect(diagnostic!.suggestion).not.toContain('"index"');
  expect(diagnostic!.fix ?? null).toBeNull();
});

test("is part of the recommended preset", () => {
  expect(vueRulePack.presets.recommended).toContain(RULE_ID);
});

test("allows the derived values in bpolaszek/meiliweb app/components/documents/ArrayValueRenderer.vue:3", async () => {
  const result = await project.run({
    rule: requireVForKey,
    files: {
      "ArrayValueRenderer.vue": `<script setup lang="ts">
import HighlightedText from './HighlightedText.vue'
import MutableText from './MutableText.vue'
const displayedValues = ref([])
</script>
<template>
  <ul><Badge v-for="_value of displayedValues"><HighlightedText :value="_value" /></Badge></ul>
  <ul><Badge v-for="_value of displayedValues"><MutableText :value="_value" /></Badge></ul>
</template>`,
      "HighlightedText.vue": `<script setup lang="ts">
import { templateRef } from '@vueuse/core'
const props = defineProps<{ value: string }>()
const highlighted = computed(() => ({ text: props.value }))
const self = reactive({
  textElement: templateRef<HTMLElement>('textElement'),
  text: computed(() => highlighted.value.text),
})
useTextHighlight(() => self.textElement)
</script>
<template><span ref="textElement">{{ self.text }}</span></template>`,
      "MutableText.vue": `<script setup lang="ts">
const props = defineProps<{ value: string }>()
const draft = ref(props.value)
</script>
<template><span>{{ draft }}</span></template>`,
    },
  });
  expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([8]);
});

test("reports a reactive container holding a writable computed ref", async () => {
  const result = await project.run({
    rule: requireVForKey,
    files: {
      "app.vue": `<script setup lang="ts">
import Row from './WritableRow.vue'
const items = defineProps<{ items: string[] }>().items
</script>
<template><Row v-for="item in items" :value="item" /></template>`,
      "WritableRow.vue": `<script setup lang="ts">
import { computed, reactive } from 'vue'
const props = defineProps<{ value: string }>()
let draft: string | undefined
const state = reactive({
  text: computed({
    get: () => draft ?? props.value,
    set: (value) => { draft = value },
  }),
})
</script>
<template><button @click="state.text = 'edited'">{{ state.text }}</button></template>`,
    },
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(["VUE0045"]);
});

const DESTRUCTURED_PROPS = "const { value: label = '' } = defineProps<{ value?: string }>()";

test.each([
  [
    "template write",
    "",
    "() => props.value",
    '<button @click="state.expanded = !state.expanded" />',
    true,
  ],
  ["previous computed result", "", "previous => props.value || previous", "", true],
  [
    "implicit previous computed result",
    "",
    "function () { return props.value || arguments[0] }",
    "",
    true,
  ],
  ["captured prop snapshot", "const initial = props.value", "() => initial", "", true],
  [
    "indirect prop snapshot",
    "const { value: initial } = props\nconst label = computed(() => initial)",
    "() => label.value",
    "",
    true,
  ],
  [
    "shadowed template writes",
    "",
    "() => props.value",
    `<button v-for="state in []" @click="state.expanded = true" />
    <Panel v-slot="{ state }"><button @click="state.expanded = true" /></Panel>`,
    false,
  ],
  ["unused previous result", "", "(_previous) => props.value", "", false],
  ["live destructured prop", "", "() => label", "", false, { props: DESTRUCTURED_PROPS }],
  [
    "live destructured prop through a computed",
    "const derived = computed(() => label)",
    "() => derived.value",
    "",
    false,
    { props: DESTRUCTURED_PROPS },
  ],
  [
    "destructured prop in Vue 3.4",
    "",
    "() => label",
    "",
    true,
    { props: DESTRUCTURED_PROPS, vue: "3.4.38" },
  ],
  [
    "disabled prop destructuring in Vite",
    "",
    "() => label",
    "",
    true,
    {
      props: DESTRUCTURED_PROPS,
      config: {
        "vite.config.ts":
          "import vue from '@vitejs/plugin-vue'; export default { plugins: [vue({ features: { propsDestructure: false } })] }",
      },
    },
  ],
  [
    "disabled prop destructuring in Nuxt",
    "",
    "() => label",
    "",
    true,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts": "export default defineNuxtConfig({ vue: { propsDestructure: false } })",
      },
    },
  ],
  [
    "disabled prop destructuring in Nuxt's Vite options",
    "",
    "() => label",
    "",
    true,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ vite: { vue: { features: { propsDestructure: false } } } })",
      },
    },
  ],
  [
    "disabled prop destructuring in an auto-registered Nuxt layer",
    "",
    "() => label",
    "",
    true,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts": "export default defineNuxtConfig({})",
        "layers/shared/nuxt.config.ts":
          "export default defineNuxtConfig({ vue: { propsDestructure: false } })",
      },
    },
  ],
  [
    "Nuxt before reactive destructuring was enabled by default",
    "",
    "() => label",
    "",
    true,
    { props: DESTRUCTURED_PROPS, nuxt: "3.13.1" },
  ],
  [
    "live destructured prop in Nuxt with default options",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: { "nuxt.config.ts": "export default defineNuxtConfig({})" },
    },
  ],
  [
    "a Nuxt module that leaves prop destructuring unchanged",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: { "nuxt.config.ts": "export default defineNuxtConfig({ modules: ['@nuxt/image'] })" },
    },
  ],
  [
    "a Nuxt module next to an explicit opt-out",
    "",
    "() => label",
    "",
    true,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ modules: ['@nuxt/image'], vue: { propsDestructure: false } })",
      },
    },
  ],
  [
    "an app setting that overrides a layer opt-out",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts": "export default defineNuxtConfig({ vue: { propsDestructure: true } })",
        "layers/shared/nuxt.config.ts":
          "export default defineNuxtConfig({ vue: { propsDestructure: false } })",
      },
    },
  ],
  [
    "a Vite feature flag that overrides Nuxt's Vue option",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ vue: { propsDestructure: false }, vite: { vue: { features: { propsDestructure: true } } } })",
      },
    },
  ],
  [
    "a Vite script option that Nuxt overrides",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ vite: { vue: { script: { propsDestructure: false } } } })",
      },
    },
  ],
  [
    "a Vue script option that overrides Nuxt's Vue option",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ vue: { propsDestructure: false, script: { propsDestructure: true } } })",
      },
    },
  ],
  [
    "a layer's Vite feature flag over the app's Vue option",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts": "export default defineNuxtConfig({ vue: { propsDestructure: false } })",
        "layers/shared/nuxt.config.ts":
          "export default defineNuxtConfig({ vite: { vue: { features: { propsDestructure: true } } } })",
      },
    },
  ],
  [
    "a Vue 3.4 prop destructuring opt-in",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      vue: "3.4.38",
      config: {
        "vite.config.ts":
          "import vue from '@vitejs/plugin-vue'; export default { plugins: [vue({ script: { propsDestructure: true } })] }",
      },
    },
  ],
  [
    "a standalone Vite config that Nuxt ignores",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts": "export default defineNuxtConfig({})",
        "vite.config.ts":
          "import vue from '@vitejs/plugin-vue'; export default { plugins: [vue({ features: { propsDestructure: false } })] }",
      },
    },
  ],
  [
    "a Nuxt builder other than Vite",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ builder: 'webpack', vue: { propsDestructure: false }, webpack: { vue: { propsDestructure: true } } })",
      },
    },
  ],
  [
    "an explicit Vite builder in Nuxt",
    "",
    "() => label",
    "",
    true,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ builder: 'vite', vue: { propsDestructure: false } })",
      },
    },
  ],
  [
    "the later of two conflicting Nuxt layers in locale order",
    "",
    "() => label",
    "",
    true,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts": "export default defineNuxtConfig({})",
        "layers/a/nuxt.config.ts":
          "export default defineNuxtConfig({ vue: { propsDestructure: true } })",
        "layers/Z/nuxt.config.ts":
          "export default defineNuxtConfig({ vue: { propsDestructure: false } })",
      },
    },
  ],
  [
    "per-build Vite overrides that the Environment API ignores",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ experimental: { viteEnvironmentApi: true }, vite: { $client: { vue: { features: { propsDestructure: false } } }, $server: { vue: { features: { propsDestructure: false } } } } })",
      },
    },
  ],
  [
    "a shared Nuxt setting that an Environment API build keeps over a client override",
    "",
    "() => label",
    "",
    true,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ experimental: { viteEnvironmentApi: true }, vue: { propsDestructure: false }, vite: { $client: { vue: { features: { propsDestructure: true } } } } })",
      },
    },
  ],
  [
    "an explicit serial build that a Nuxt module could switch",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ modules: [function () { this.options.experimental.viteEnvironmentApi = true }], experimental: { viteEnvironmentApi: false }, vue: { propsDestructure: true }, vite: { $client: { vue: { features: { propsDestructure: false } } }, $server: { vue: { features: { propsDestructure: false } } } } })",
      },
    },
  ],
  [
    "per-build Vite overrides in Nuxt's serial build",
    "",
    "() => label",
    "",
    true,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ experimental: { viteEnvironmentApi: false }, vite: { $client: { vue: { features: { propsDestructure: false } } }, $server: { vue: { features: { propsDestructure: false } } } } })",
      },
    },
  ],
  [
    "per-build Vite overrides when .nuxtrc could select the Environment API",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        ".nuxtrc": "experimental.viteEnvironmentApi=true",
        "nuxt.config.ts":
          "export default defineNuxtConfig({ vue: { propsDestructure: true }, vite: { $client: { vue: { features: { propsDestructure: false } } }, $server: { vue: { features: { propsDestructure: false } } } } })",
      },
    },
  ],
  [
    "client and server Vite overrides over Nuxt's Vue option",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "export default defineNuxtConfig({ vue: { propsDestructure: false }, vite: { $client: { vue: { features: { propsDestructure: true } } }, $server: { vue: { features: { propsDestructure: true } } } } })",
      },
    },
  ],
  [
    "a standalone Vite feature flag over the script option",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      config: {
        "vite.config.ts":
          "import vue from '@vitejs/plugin-vue'; export default { plugins: [vue({ features: { propsDestructure: true }, script: { propsDestructure: false } })] }",
      },
    },
  ],
  [
    "an explicit Nuxt opt-out with an unknown Nuxt version",
    "",
    "() => label",
    "",
    true,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "github:nuxt/nuxt",
      config: {
        "nuxt.config.ts": "export default defineNuxtConfig({ vue: { propsDestructure: false } })",
      },
    },
  ],
  [
    "an unknown Vue version",
    "",
    "() => label",
    "",
    false,
    { props: DESTRUCTURED_PROPS, vue: "github:vuejs/core" },
  ],
  [
    "unresolved Nuxt Vue compiler options",
    "",
    "() => label",
    "",
    false,
    {
      props: DESTRUCTURED_PROPS,
      nuxt: "4.7.0",
      config: {
        "nuxt.config.ts":
          "import config from './compiler-options'; export default defineNuxtConfig(config)",
        "compiler-options.ts": "export default { vue: { ['props' + 'Destructure']: false } }",
      },
    },
  ],
])(
  "classifies a derived wrapper with %s in both list-key rules",
  async (
    _name,
    setup,
    getter,
    template,
    reports,
    {
      props = "const props = defineProps<{ value: string }>()",
      vue,
      nuxt,
      config,
    }: { props?: string; vue?: string; nuxt?: string; config?: Record<string, string> } = {},
  ) => {
    const result = await runProjectFixture({
      framework: nuxt ? "nuxt" : "vue",
      dependencies: { ...(vue && { vue }), ...(nuxt && { nuxt }) },
      rules: [requireVForKey, noIndexKeyOnStatefulList],
      files: {
        ...config,
        "app.vue": `<script setup lang="ts">
import Probe from './Probe.vue'
const { items } = defineProps<{ items: string[] }>()
</script>
<template>
  <Probe v-for="item in items" :value="item" />
  <Probe v-for="(item, index) in items" :key="index" :value="item" />
</template>`,
        "Probe.vue": `<script setup lang="ts">
import { computed, reactive } from 'vue'
${props}
${setup}
const state = reactive({ label: computed(${getter}) } as { label: ReturnType<typeof computed>; expanded?: boolean })
</script>
<template>{{ state.label }}${template}</template>`,
      },
    });
    expect(result.diagnostics.map(({ code }) => code).sort()).toEqual(
      reports ? ["VUE0035", "VUE0045"] : [],
    );
  },
);
