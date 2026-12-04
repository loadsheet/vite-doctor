import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture, runNuxtManifestRuleFixture } from "../../../src/core/testkit.ts";
import vueRulePack from "../../../src/rule-packs/vue/rules/vue/index.ts";
import { noIndexKeyOnStatefulList } from "../../../src/rule-packs/vue/rules/vue/no-index-key-on-stateful-list.ts";

const RULE_ID = "vue/template/no-index-key-on-stateful-list";

const STATEFUL = `<script setup lang="ts">\nconst open = ref(false)\n</script>\n<template><div @click="open = !open"><slot /></div></template>`;
const project = createProjectFixture({
  framework: "vue",
  files: {
    "Row.vue": STATEFUL,
    "TodoRow.vue": STATEFUL,
    "Tab.vue": STATEFUL,
    "Cell.vue": STATEFUL,
    "components/Line.vue": `<script setup lang="ts">\nconst props = defineProps<{ variant?: string }>()\nconst classes = computed(() => ["line", props.variant])\n</script>\n<template><span :class="classes"><slot /></span></template>`,
    "components/Measured.vue": `<script setup lang="ts">\nconst root = ref<HTMLElement>()\nconst size = useElementSize(root)\n</script>\n<template><div ref="root">{{ size }}</div></template>`,
    "components/RelativeTime.vue": `<script lang="ts">\nconst now = ref(Date.now())\n</script>\n<script setup lang="ts">\ndefineProps<{ value: string }>()\n</script>\n<template><UTooltip><time>{{ value }} {{ now }}</time></UTooltip></template>`,
    "components/Model.vue": `<script setup lang="ts">\nconst value = defineModel<string>()\n</script>\n<template><span>{{ value }}</span></template>`,
    "components/Field.vue": `<script setup lang="ts">\ndefineProps<{ label: string }>()\n</script>\n<template><label>{{ label }} <input></label></template>`,
    "components/Disclosure.vue": `<template><details><summary><slot name="title" /></summary><slot /></details></template>`,
    "components/Wrapper.vue": `<script setup lang="ts">\nimport Field from './Field.vue'\n</script>\n<template><div><Field label="x" /></div></template>`,
    "components/Options.vue": `<script>\nexport default { data: () => ({ open: false }) }\n</script>\n<template><div>{{ open }}</div></template>`,
    "components/QuotedData.vue": `<script>\nexport default { 'data'() { return { open: false } } }\n</script>\n<template><div>{{ open }}</div></template>`,
    "components/QuotedSetup.vue": `<script>\nimport { ref } from 'vue'\nexport default { "setup"() { const open = ref(false); return { open } } }\n</script>\n<template><div>{{ open }}</div></template>`,
    "components/ComputedData.vue": `<script>\nexport default { ['data']() { return { open: false } } }\n</script>\n<template><div>{{ open }}</div></template>`,
  },
});
afterAll(() => project.dispose());

const IMPORTS = ["Row", "TodoRow", "Tab", "Cell"]
  .map((name) => `import ${name} from './${name}.vue'`)
  .join("\n");

function sfc(template: string, script = "const items = ref([])") {
  return `<script setup lang="ts">\n${IMPORTS}\n${script}\n</script>\n<template>\n${template}\n</template>`;
}

function diagnose(template: string, script?: string) {
  return project.run({
    rule: noIndexKeyOnStatefulList,
    files: { "app.vue": sfc(template, script) },
  });
}

test.each([
  ["a component", '<TodoRow v-for="(item, index) in items" :key="index" :item="item" />'],
  ["a kebab-case component", '<todo-row v-for="(item, i) in items" :key="i" :item="item" />'],
  [
    "a checkbox with v-model",
    '<input v-for="(item, i) in items" :key="i" type="checkbox" v-model="item.done">',
  ],
  ["a native input", '<input v-for="(item, i) in items" :key="i" :value="item.name">'],
  ["a textarea", '<textarea v-for="(item, i) in items" :key="i" />'],
  ["a radio group", '<NRadioGroup v-for="(item, i) in items" :key="i" />'],
  ["a select with v-model", '<select v-for="(item, i) in items" :key="i" v-model="item.choice" />'],
  [
    "a TransitionGroup child",
    '<TransitionGroup tag="ul"><li v-for="(item, i) in items" :key="i">{{ item.text }}</li></TransitionGroup>',
  ],
  [
    "a transition-group child",
    '<transition-group tag="ul"><li v-for="(item, i) in items" :key="i">{{ item.text }}</li></transition-group>',
  ],
  ["a template literal key", '<Row v-for="(item, i) in items" :key="`row-${i}`" />'],
  ["a concatenated key", '<Row v-for="(item, i) in items" :key="\'row-\' + i" />'],
  ["v-bind:key", '<Row v-for="(item, rowIndex) in items" v-bind:key="rowIndex" />'],
  ["the object iteration index", '<Row v-for="(value, name, index) in record" :key="index" />'],
  [
    "an array index with a positional alias",
    '<Row v-for="(item, position) in items" :key="position" />',
  ],
  ["a destructured item", '<Row v-for="({ title }, i) in items" :key="i" :title="title" />'],
  [
    "a template v-for with a component child",
    '<template v-for="(item, i) in items" :key="i"><Row :item="item" /><hr></template>',
  ],
  ["props list", '<Row v-for="(item, i) in props.items" :key="i" />'],
])("reports an index key on %s", async (_name, template) => {
  const result = await diagnose(template);
  expect(result.diagnostics.map((diagnostic) => diagnostic.ruleId)).toEqual([RULE_ID]);
  expect(result.diagnostics[0]!.code).toBe("VUE0035");
});

test.each([
  ["a plain element", '<li v-for="(item, i) in items" :key="i">{{ item.text }}</li>'],
  ["a stable item key", '<Row v-for="(item, i) in items" :key="item.id" :position="i" />'],
  ["a key mixing item and index", '<Row v-for="(item, i) in items" :key="`${item.type}-${i}`" />'],
  ["an object property key", '<Row v-for="(value, name) in record" :key="name" />'],
  ["a key alias named key", '<Row v-for="(value, key) in record" :key="key" />'],
  ["an object property alias named index", '<Row v-for="(value, index) in record" :key="index" />'],
  [
    "an inline object property alias named index",
    '<Row v-for="(value, index) in { foo: 1 }" :key="index" />',
  ],
  ["an array third alias", '<Row v-for="(item, key, index) in items" :key="index" />'],
  ["a numeric range", '<Row v-for="(n, i) in 5" :key="i" />'],
  ["an inline array literal", "<Row v-for=\"(label, i) in ['a', 'b']\" :key=\"i\" :label />"],
  ["a hidden input", '<input v-for="(item, i) in items" :key="i" type="hidden" :value="item">'],
  ["a submit input", '<input v-for="(item, i) in items" :key="i" type="submit" :value="item">'],
  ["a RouterLink", '<RouterLink v-for="(link, i) in items" :key="i" :to="link.to" />'],
  ["a NuxtLink", '<NuxtLink v-for="(link, i) in items" :key="i" :to="link.to" />'],
  ["a missing key", '<Row v-for="(item, i) in items" />'],
  ["a static key attribute", '<Row v-for="(item, i) in items" key="index" />'],
  [
    "a template v-for with plain children",
    '<template v-for="(item, i) in items" :key="i"><dt>{{ item.term }}</dt><dd>{{ item.text }}</dd></template>',
  ],
  [
    "an outer index on an inner list",
    '<div v-for="(row, i) in items" :key="row.id"><Cell v-for="cell in row.cells" :key="cell.id" :row="i" /></div>',
  ],
])("stays silent for %s", async (_name, template) => {
  const result = await diagnose(template);
  expect(result.diagnostics).toEqual([]);
});

test("skips top-level const array literals that never change", async () => {
  const result = await diagnose(
    '<Tab v-for="(tab, i) in tabs" :key="i" :label="tab" />',
    "const tabs = ['Profile', 'Billing'] as const",
  );
  expect(result.diagnostics).toEqual([]);
});

test("still reports a reactive array binding", async () => {
  const result = await diagnose(
    '<Tab v-for="(tab, i) in tabs" :key="i" :label="tab" />',
    "const tabs = ref(['a'])",
  );
  expect(result.diagnostics).toHaveLength(1);
});

test("names the failure mode and the state the child keeps", async () => {
  const result = await diagnose(
    '<TodoRow v-for="(todo, index) in items" :key="index" :todo="todo" />',
  );
  const [diagnostic] = result.diagnostics;
  expect(diagnostic!.why).toContain('v-for index "index" on <TodoRow>');
  expect(diagnostic!.why).toContain("component instance");
  expect(diagnostic!.why).toContain("TodoRow.vue keeps local state in ref()");
  expect(diagnostic!.confidence).toBe("heuristic-medium");
  expect(diagnostic!.message ?? "").not.toBe("");
});

test.each([
  ["defineModel()", '<Model v-for="(item, i) in items" :key="i" />', "defineModel()"],
  [
    "a native control in its template",
    '<Field v-for="(item, i) in items" :key="i" :label="item" />',
    "<input>",
  ],
  ["a <details> element", '<Disclosure v-for="(item, i) in items" :key="i" />', "<details>"],
  ["a stateful child component", '<Wrapper v-for="(item, i) in items" :key="i" />', "<input>"],
  ["Options API data()", '<Options v-for="(item, i) in items" :key="i" />', "data()"],
])("reports a component that keeps state through %s", async (_name, template, evidence) => {
  const names = ["Model", "Field", "Disclosure", "Wrapper", "Options"];
  const result = await diagnose(
    template,
    `${names.map((name) => `import ${name} from './components/${name}.vue'`).join("\n")}\nconst items = ref([])`,
  );
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]!.why).toContain(evidence);
});

test.each([
  [
    "a child with props, computed and a slot",
    '<Line v-for="(line, index) in lines" :key="index" :variant="line.variant"><component :is="line" /></Line>',
  ],
  [
    "a child whose only ref is a template ref",
    '<Measured v-for="(line, index) in lines" :key="index" />',
  ],
  [
    "a child that shares a module-level clock",
    '<template v-for="(part, index) in lines" :key="index"><RelativeTime :value="part" /></template>',
  ],
  [
    "a component Doctor cannot read",
    '<CodeBlockLine v-for="(line, index) in lines" :key="index"><component :is="line" /></CodeBlockLine>',
  ],
  ["a dynamic component", '<component :is="item.cmp" v-for="(item, idx) in lines" :key="idx" />'],
])("stays silent for %s", async (_name, template) => {
  const names = ["Line", "Measured", "RelativeTime"];
  const result = await diagnose(
    template,
    `${names.map((name) => `import ${name} from './components/${name}.vue'`).join("\n")}\nconst lines = ref([])`,
  );
  expect(result.diagnostics).toEqual([]);
});

test("reports a component Doctor cannot read whose name says it holds input, with low confidence", async () => {
  const result = await diagnose(
    '<UInput v-for="(item, i) in items" :key="i" :model-value="item" />',
  );
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]!.confidence).toBe("heuristic-low");
  expect(result.diagnostics[0]!.why).toContain("could not read <UInput>");
});

test.each([
  [
    "the template reads it",
    '<TodoRow v-for="(todo, index) in items" :key="index" :todo-id="todo.id" />',
    "",
    ':key=\\"todo.id\\"',
  ],
  [
    "an array literal has it",
    '<TodoRow v-for="(todo, index) in todos" :key="index" :todo="todo" />',
    "const todos = ref([{ id: 1, title: 'a' }])",
    ':key=\\"todo.id\\"',
  ],
  [
    "the item type has it",
    '<TodoRow v-for="(todo, index) in todos" :key="index" :todo="todo" />',
    "interface Todo { id: string; title: string }\nconst todos = ref<Todo[]>([])",
    ':key=\\"todo.id\\"',
  ],
  [
    "a prop type has another unique field",
    '<Row v-for="(entry, index) in props.entries" :key="index" :entry="entry" />',
    "interface Entry { uuid: string }\nconst props = defineProps<{ entries: Entry[] }>()",
    ':key=\\"entry.uuid\\"',
  ],
])("suggests the item's key field when %s", async (_name, template, script, expected) => {
  const result = await diagnose(template, script || undefined);
  expect(result.diagnostics).toHaveLength(1);
  expect(JSON.stringify(result.diagnostics[0])).toContain(expected);
});

test("suggests a stable field without naming one when the item shows none", async () => {
  const result = await diagnose(
    '<Row v-for="(button, index) in buttons" :key="index" v-bind="button" />',
    "const buttons = ref([{ label: 'Save' }])",
  );
  expect(result.diagnostics).toHaveLength(1);
  const text = JSON.stringify(result.diagnostics[0]);
  expect(text).not.toContain("button.id");
  expect(text).toContain("a stable, unique field of the item");
});

test("is part of the recommended preset", () => {
  expect(vueRulePack.presets.recommended).toContain(RULE_ID);
});

test.each([
  ["import { ref as makeRef } from 'vue'; const draft = makeRef('')", 1],
  ["import * as Vue from 'vue'; const draft = Vue.ref('')", 1],
  ["import { ref } from './other'; const draft = ref('')", 0],
  ["function ref() { return '' }; const draft = ref()", 0],
  ["import { ref as makeRef } from 'vue'; const root = makeRef(null)", 0],
])("resolves state API bindings: %s", async (script, count) => {
  const fixture = createProjectFixture({
    framework: "vue",
    files: {
      "Child.vue": `<script setup>${script}</script><template><span ref="root">{{ draft }}</span></template>`,
    },
  });
  try {
    const result = await fixture.run({
      rule: noIndexKeyOnStatefulList,
      files: {
        "app.vue": sfc(
          '<Child v-for="(item, i) in items" :key="i" />',
          "import Child from './Child.vue'; const items = ref([])",
        ),
      },
    });
    expect(result.diagnostics).toHaveLength(count);
  } finally {
    await fixture.dispose();
  }
});

test.each([
  ['<input :placeholder="line.label" />', 1],
  ["<span>{{ line.label }}</span>", 0],
])("includes caller slot state: %s", async (slot, count) => {
  const result = await diagnose(
    `<Line v-for="(line, i) in lines" :key="i">${slot}</Line>`,
    "import Line from './components/Line.vue'; const lines = ref([])",
  );
  expect(result.diagnostics).toHaveLength(count);
});

test.each([
  '<Row v-for="({ label: id }, i) in items" :key="i" />',
  '<Row v-for="(item, i) in items" :key="i" label="Use item.id" />',
])("does not suggest fields from textual names: %s", async (template) => {
  const result = await diagnose(template);
  expect(JSON.stringify(result.diagnostics[0])).toContain("a stable, unique field of the item");
});

test.each([
  ["A", "D"],
  ["D", "A"],
])("recursive state evidence is order independent: %s, %s", async (first, second) => {
  const fixture = createProjectFixture({
    framework: "vue",
    files: {
      ...Object.fromEntries(
        ["A", "B", "C", "D"].map((name, i) => [
          `${name}.vue`,
          `<script setup>import Next from './${["B", "C", "D", "E"][i]}.vue'</script><template><Next /></template>`,
        ]),
      ),
      "E.vue": "<template><input /></template>",
    },
  });
  try {
    const result = await fixture.run({
      rule: noIndexKeyOnStatefulList,
      files: {
        "app.vue": sfc(
          `<${first} v-for="(item, i) in items" :key="i" /><${second} v-for="(item, i) in items" :key="i" />`,
          "import A from './A.vue'; import D from './D.vue'; const items = ref([])",
        ),
      },
    });
    expect(result.diagnostics.some((d) => d.why.includes("D.vue keeps local state"))).toBe(true);
  } finally {
    await fixture.dispose();
  }
});

test.each([12, 20])("bounds stateless slot lookups at depth %i", async (depth) => {
  let lookups = 0;
  const rule = {
    ...noIndexKeyOnStatefulList,
    create(ctx: Parameters<typeof noIndexKeyOnStatefulList.create>[0]) {
      return noIndexKeyOnStatefulList.create({
        ...ctx,
        cache: {
          ...ctx.cache,
          get<T>(key: string) {
            if (key.startsWith("vue/component-state:")) lookups++;
            return ctx.cache.get<T>(key);
          },
        },
      });
    },
  };
  const result = await project.run({
    rule,
    files: {
      "app.vue": sfc(
        `<Line v-for="(line, i) in lines" :key="i">${"<Line>".repeat(depth)}<span />${"</Line>".repeat(depth)}</Line>`,
        "import Line from './components/Line.vue'; const lines = ref([])",
      ),
    },
  });
  expect(result.diagnostics).toHaveLength(0);
  expect(lookups).toBe(depth + 1);
});

test.each([
  ["PremiumLandingOriginal.vue:525", "computed(() => ["],
  ["PremiumOfferLanding.vue:487", "computed(() => { return ["],
])(
  "Rule-34/App app/components/pages/premium/%s keeps the FAQ order across locale changes",
  async (_file, getter) => {
    const close = getter.endsWith("return [") ? "] })" : "])";
    const result = await diagnose(
      '<Disclosure v-for="(faq, index) in faqs" :key="index" v-slot="{ open }">{{ faq.question }}</Disclosure>',
      `import { computed } from 'vue'
    const { t } = useI18n()
    const faqs = ${getter}
      { question: t('pages.premium.landingPage.faq1Question'), answer: t('pages.premium.landingPage.faq1Answer') },
      { question: t('pages.premium.landingPage.faq2Question'), answer: t('pages.premium.landingPage.faq2Answer') }
    ${close}`,
    );
    expect(result.diagnostics).toEqual([]);
  },
);

test.each([
  ["vue-i18n", "useI18n", ["vue-i18n"], false],
  ["#imports", "useI18n", ["vue-i18n"], false],
  [
    "#imports",
    "useI18n as createComposer",
    ["/app/node_modules/vue-i18n/dist/vue-i18n.mjs"],
    false,
  ],
  ["#imports", "useI18n", ["~/composables/custom-i18n"], true],
  ["#imports", "useI18n", [], true],
  ["#imports", "useI18n", ["vue-i18n", "~/composables/custom-i18n"], true],
] as const)(
  "checks fixed FAQ identity for %s binding %s from %j",
  async (source, binding, origins, warns) => {
    const factory = binding.split(" as ").at(-1);
    const result = await runNuxtManifestRuleFixture(noIndexKeyOnStatefulList, {
      "nuxt.config.ts": "export default defineNuxtConfig({ imports: { autoImport: false } })",
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: new Date(Date.now() + 10_000).toISOString(),
        nuxtVersion: "4.5.2",
        appDir: "app",
        autoImportEnabled: false,
        runtimeAutoImports: origins.map((from) => ({ name: "useI18n", from, kind: "module" })),
      }),
      "app/app.vue": `<script setup>
import { computed } from 'vue'
import { ${binding} } from '${source}'
const { t } = ${factory}()
const faqs = computed(() => [{ question: t('faq1') }, { question: t('faq2') }])
</script>
<template><input v-for="(faq, index) in faqs" :key="index" :value="faq.question"></template>`,
    });
    expect(result.diagnostics.map(({ ruleId }) => ruleId)).toEqual(warns ? [RULE_ID] : []);
  },
);

test("CorentinTh/it-tools src/tools/keycode-info/keycode-info.vue:66 uses Naive UI's layout group", async () => {
  const result = await diagnose(
    `<n-input-group v-for="({ label, value, placeholder }, i) of fields" :key="i">
      <n-input-group-label>{{ label }}</n-input-group-label>
      <InputCopyable :value="value" readonly :placeholder="placeholder" />
    </n-input-group>`,
    `const event = ref<KeyboardEvent>()
    const fields = computed(() => {
      if (!event.value) return []
      return [
        { label: 'Key :', value: event.value.key, placeholder: 'Key name...' },
        { label: 'Code :', value: event.value.code, placeholder: 'Code...' },
      ]
    })`,
  );
  expect(result.diagnostics).toEqual([]);
});

test("srcdev/nuxt-components app/components/05.forms/input-otp/InputOtp.vue:11 keys controlled digit slots by position", async () => {
  const result = await diagnose(
    `<template v-for="(digit, index) in digits" :key="index">
      <label :for="boxId(index)">{{ boxLabel(index) }}</label>
      <input :id="boxId(index)" :ref="(el) => setInputRef(el, index)"
        inputmode="numeric" :value="digit" @input="onInput(index, $event)">
    </template>`,
    `const props = withDefaults(defineProps<{ id: string; length?: number }>(), { length: 6 })
    const modelValue = defineModel<string>({ required: true })
    const boxCount = computed(() => Math.min(12, Math.max(1, Math.floor(Number(props.length) || 1))))
    const slotsFromModel = () => (modelValue.value ?? "").padEnd(boxCount.value, " ").slice(0, boxCount.value).split("")
    const digits = computed(() => slotsFromModel().map((char) => (char === " " ? "" : char)))
    const boxId = (index: number) => \`\${props.id}-\${index}\`
    const inputRefs = ref<(HTMLInputElement | null)[]>([])
    const setInputRef = (el: unknown, index: number) => { inputRefs.value[index] = el as HTMLInputElement | null }`,
  );
  expect(result.diagnostics).toEqual([]);
});

test("still reports when the computed array spreads a changing list", async () => {
  const result = await diagnose(
    '<Disclosure v-for="(faq, index) in faqs" :key="index">{{ faq.question }}</Disclosure>',
    `import { computed } from 'vue'
    const props = defineProps<{ extras: { question: string }[] }>()
    const faqs = computed(() => [{ question: 'FAQ' }, ...props.extras])`,
  );
  expect(result.diagnostics.map(({ code }) => code)).toEqual(["VUE0035"]);
});

test("still reports when a computed array selects records from a reorderable list", async () => {
  const result = await diagnose(
    '<Row v-for="(row, index) in rows" :key="index" :row="row" />',
    `import { computed, ref } from 'vue'
    const items = ref([{ id: 'alpha' }, { id: 'beta' }])
    const rows = computed(() => [items.value[0], items.value[1]])
    function reverse() { items.value.reverse() }`,
  );
  expect(result.diagnostics.map(({ code }) => code)).toEqual(["VUE0035"]);
});

test("still reports reorderable inputs even when their ID, ref and handler use the index", async () => {
  const result = await diagnose(
    `<input v-for="(tag, index) in tags" :key="index" :id="'tag-' + index"
      :ref="el => inputs[index] = el" :value="tag" @input="updateTag(index, $event)">`,
    `const tags = ref(['alpha', 'beta'])
    const inputs = []
    function reverse() { tags.value.reverse() }
    function updateTag(index, event) { tags.value[index] = event.target.value }`,
  );
  expect(result.diagnostics.map(({ code }) => code)).toEqual(["VUE0035"]);
});

test("still reports when character slots are mapped to changing items", async () => {
  const result = await diagnose(
    `<input v-for="(tag, index) in tags" :key="index" :id="'tag-' + index"
      :ref="el => inputs[index] = el" :value="tag" @input="updateTag(index, $event)">`,
    `const model = ref('01')
    const items = ref(['alpha', 'beta'])
    const tags = computed(() => model.value.padEnd(2, '0').slice(0, 2).split('').map(char => items.value[Number(char)]))`,
  );
  expect(result.diagnostics.map(({ code }) => code)).toEqual(["VUE0035"]);
});

test("still reports when a slot prop shadows a fixed computed list", async () => {
  const result = await diagnose(
    `<Provider v-slot="{ rows }">
      <Row v-for="(row, index) in rows" :key="index" :row="row" />
    </Provider>`,
    `const rows = computed(() => [{ id: 'alpha' }, { id: 'beta' }])`,
  );
  expect(result.diagnostics.map(({ code }) => code)).toEqual(["VUE0035"]);
});

test.each([
  ["a string-keyed data()", "QuotedData", ["data()"]],
  ["a string-keyed setup()", "QuotedSetup", ["ref()"]],
  ["a computed data key", "ComputedData", []],
])("reads Options API state through %s", async (_name, name, evidence) => {
  const result = await diagnose(
    `<${name} v-for="(item, i) in items" :key="i" />`,
    `import ${name} from './components/${name}.vue'\nconst items = ref([])`,
  );
  expect(result.diagnostics.map((diagnostic) => diagnostic.why.match(/in (\S+\(\))/)?.[1])).toEqual(
    evidence,
  );
});
