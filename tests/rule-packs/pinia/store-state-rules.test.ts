import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { buildNuxt, loadNuxt } from "nuxt/kit";
import { dirname, join, relative } from "pathe";
import { describe, expect, test } from "vite-plus/test";
import type { DoctorRule } from "../../../src/core/index.ts";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { runViteDoctor } from "../../../src/doctor.ts";
import nuxtDoctorModule from "../../../src/rule-packs/nuxt/module.ts";
import * as pinia from "../../../src/rule-packs/pinia/index.ts";

function run(rule: DoctorRule, files: Record<string, string>) {
  return runProjectFixture({
    dependencies: { pinia: "^3.0.0", vue: "^3.5.0" },
    rules: [rule],
    files,
  });
}

function runNuxt(rule: DoctorRule, files: Record<string, string>) {
  return runProjectFixture({
    framework: "nuxt",
    dependencies: { pinia: "^3.0.0", "@pinia/nuxt": "^0.11.0" },
    rules: [rule],
    files,
  });
}

function serverEntryManifest(serverAppEntryFiles: string[], generatedAt = "2099-01-01T00:00Z") {
  return JSON.stringify({
    generatedAt,
    serverAppEntryFiles,
    appRegistrationIgnore: { patterns: [], layerRoots: [], fileHash: null },
  });
}

const counterSetup = `import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

export const useCounterStore = defineStore('counter', () => {
  const count = ref(0)
  const doubleCount = computed(() => count.value * 2)
  function increment() {
    count.value++
  }
  return { count, doubleCount, increment }
})
`;

const activatedPlugin = `import { useCounterStore } from '../../stores/counter'
import { createPinia, setActivePinia } from 'pinia'
setActivePinia(createPinia())
export const counter = useCounterStore()
export default defineNuxtPlugin(() => {})`;

const serverPluginCases: Array<{
  label: string;
  options: string;
  plugins: string[];
  server: string[];
  ignoreEdit?: { initial?: string; next?: string };
}> = [
  {
    label: "configured plugin exclusions",
    options: "dir: { plugins: 'boot' }, ignore: ['**/boot/unused.ts']",
    plugins: ["app/boot/unused.ts", "app/boot/start.ts"],
    server: ["app/boot/start.ts"],
  },
  {
    label: "an aliased plugin directory",
    options: "dir: { plugins: '~/boot' }",
    plugins: ["app/boot/start.ts", "app/boot/browser.client.ts"],
    server: ["app/boot/start.ts"],
  },
  {
    label: "an extensionless registration",
    options: "plugins: ['./app/extra/start']",
    plugins: ["app/extra/start.js", "app/extra/start.ts", "app/plugins/session.ts"],
    server: ["app/extra/start.js", "app/plugins/session.ts"],
  },
  {
    label: "duplicate registrations",
    options: `plugins: [
      { src: '~/plugins/override.client.ts', mode: 'server' },
      { src: '~/plugins/override.client.ts', mode: 'client' },
      { src: '~/extra/browser', mode: 'client' },
      { src: './app/extra/browser.ts', mode: 'server' }
    ]`,
    plugins: ["app/plugins/override.client.ts", "app/extra/browser.ts"],
    server: ["app/plugins/override.client.ts"],
  },
  ...[
    { initial: undefined, next: "app/plugins/session.ts\n", change: "creating" },
    { initial: "# ignore list\n", next: "app/plugins/session.ts\n", change: "editing" },
    { initial: "# ignore list\n", next: undefined, change: "removing" },
  ].map(({ change, ...ignoreEdit }) => ({
    label: `default discovery before ${change} .nuxtignore`,
    options: "",
    plugins: ["app/plugins/session.ts"],
    server: ["app/plugins/session.ts"],
    ignoreEdit,
  })),
];
test.each(serverPluginCases)(
  "uses Nuxt's generated server plugin entry with $label",
  async ({ options, plugins, server, ignoreEdit }) => {
    const startupFile = "app/helpers/startup.ts";
    const files: Record<string, string> = {
      "nuxt.config.ts": `export default defineNuxtConfig({ ssr: true, pages: false, ${options} })`,
      "stores/counter.ts": counterSetup,
      ...Object.fromEntries(plugins.map((file) => [file, activatedPlugin])),
    };
    if (ignoreEdit) {
      files[startupFile] = activatedPlugin.replace("setActivePinia(createPinia())", "");
      if (ignoreEdit.initial !== undefined) files[".nuxtignore"] = ignoreEdit.initial;
    }
    const root = await mkdtemp(join(tmpdir(), "doctor-pinia-nuxt-"));
    const cwd = process.cwd();
    let nuxt: Awaited<ReturnType<typeof loadNuxt>> | undefined;
    try {
      symlinkSync(
        fileURLToPath(new URL("../../../node_modules", import.meta.url)),
        join(root, "node_modules"),
        "junction",
      );
      for (const [file, source] of Object.entries({
        "package.json": JSON.stringify({
          type: "module",
          dependencies: { nuxt: "^4.5.0", pinia: "^3.0.0" },
        }),
        ...files,
      })) {
        const absolute = join(root, file);
        mkdirSync(dirname(absolute), { recursive: true });
        writeFileSync(absolute, source);
      }
      process.chdir(root);
      nuxt = await loadNuxt({
        cwd: root,
        overrides: { _prepare: true, modules: [nuxtDoctorModule], telemetry: false },
      });
      await buildNuxt(nuxt);
      const generated = nuxt.vfs["#build/plugins.server.mjs"];
      expect(generated).toBeDefined();
      for (const file of plugins)
        expect(generated!.includes(JSON.stringify(join(root, file)))).toBe(server.includes(file));
      await nuxt.close();
      nuxt = undefined;
      const manifest = JSON.parse(readFileSync(join(root, ".nuxt/doctor.manifest.json"), "utf8"));
      expect(
        manifest.serverAppEntryFiles.filter((file: string) => plugins.includes(file)).sort(),
      ).toEqual([...server].sort());
      const diagnosticFiles = async () => {
        const result = await runViteDoctor({
          root,
          framework: "nuxt",
          cache: false,
          rules: pinia.noModuleScopeStore.meta.id,
        });
        return result.diagnostics.map((item) => relative(root, item.file!)).sort();
      };
      expect(await diagnosticFiles()).toEqual(
        (ignoreEdit ? [...server, startupFile] : [...server]).sort(),
      );
      if (ignoreEdit) {
        const ignoreFile = join(root, ".nuxtignore");
        if (ignoreEdit.next === undefined) unlinkSync(ignoreFile);
        else writeFileSync(ignoreFile, ignoreEdit.next);
        expect(await diagnosticFiles()).toEqual([startupFile]);
      }
    } finally {
      await nuxt?.close();
      process.chdir(cwd);
      await rm(root, { recursive: true, force: true });
    }
  },
);

const counterOptions = `import { defineStore } from 'pinia'

export const useCounterStore = defineStore('counter', {
  state: () => ({ count: 0 }),
  getters: { doubleCount: (state) => state.count * 2 },
  actions: {
    increment() {
      this.count++
    },
  },
})
`;

const component = (body: string, imports = "") => `<script setup lang="ts">
import { useCounterStore } from '../stores/counter'
${imports}
${body}
</script>
<template><p>{{ count }}</p></template>
`;

describe("pinia/state/no-store-destructure", () => {
  const rule = pinia.noStoreDestructure;

  test.each([
    ["setup store", counterSetup],
    ["option store", counterOptions],
  ])("reports state and getters destructured from a %s", async (_, store) => {
    const result = await run(rule, {
      "stores/counter.ts": store,
      "components/Counter.vue": component(
        "const { count, doubleCount, increment } = useCounterStore()",
      ),
    });
    expect(result.diagnostics.map((item) => item.code)).toEqual(["PINIA0005"]);
    expect(result.diagnostics[0]!.why).toContain('"count" (state), "doubleCount" (getter)');
    expect(result.diagnostics[0]!.diagnostic.fix).toContain("increment");
  });

  test("reports destructuring a store binding inside a setup store", async () => {
    const result = await run(rule, {
      "stores/counter.ts": counterSetup,
      "stores/summary.ts": `import { defineStore } from 'pinia'
import { useCounterStore } from './counter'

export const useSummaryStore = defineStore('summary', () => {
  const counter = useCounterStore()
  const { count } = counter
  return { count }
})
`,
    });
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.file).toMatch(/summary\.ts$/);
  });

  test.each([
    [
      "storeToRefs",
      "const { count, doubleCount } = storeToRefs(useCounterStore())",
      "import { storeToRefs } from 'pinia'",
    ],
    ["actions only", "const { increment } = useCounterStore()", ""],
    ["a key the store does not declare", "const { $id, unknownKey } = useCounterStore()", ""],
    [
      "an event handler",
      "function read() {\n  const { count } = useCounterStore()\n  return count\n}",
      "",
    ],
  ])("stays quiet for %s", async (_, body, imports) => {
    const result = await run(rule, {
      "stores/counter.ts": counterSetup,
      "components/Counter.vue": component(body, imports),
    });
    expect(result.diagnostics).toEqual([]);
  });

  test("records an evidence gap when the store's keys cannot be read", async () => {
    const result = await run(rule, {
      "stores/counter.ts": `import { defineStore } from 'pinia'
import { ref } from 'vue'
import { shared } from './shared'

export const useCounterStore = defineStore('counter', () => {
  const count = ref(0)
  return { count, ...shared() }
})
`,
      "stores/shared.ts": "export const shared = () => ({})",
      "components/Counter.vue": component("const { total } = useCounterStore()"),
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.project.evidenceGaps?.[0]?.message).toContain('store "counter"');
  });
});

describe("pinia/stores/no-module-scope-store", () => {
  const rule = pinia.noModuleScopeStore;

  test("reports a store called at the top level of a module", async () => {
    const result = await run(rule, {
      "stores/counter.ts": counterSetup,
      "router/guard.ts": `import { useCounterStore } from '../stores/counter'

const counter = useCounterStore()

export function guard() {
  return counter.count > 0
}
`,
    });
    expect(result.diagnostics.map((item) => item.code)).toEqual(["PINIA0006"]);
    expect(result.diagnostics[0]!.why).toContain("no active Pinia");
  });

  test("reports a store called in an SFC's plain <script> under Nuxt SSR", async () => {
    const result = await runNuxt(rule, {
      ".nuxt/doctor.manifest.json": serverEntryManifest(["app/pages/index.vue"]),
      "stores/counter.ts": counterSetup,
      "app/pages/index.vue": `<script lang="ts">
import { useCounterStore } from '../../stores/counter'
const counter = useCounterStore()
</script>
<script setup lang="ts">
const value = counter.count
</script>
<template><p>{{ value }}</p></template>
`,
    });
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.why).toContain("every request shares the store");
  });

  test.each([true, false])("respects Nuxt SSR setting (%s) after prior activation", async (ssr) => {
    const result = await runNuxt(rule, {
      ".nuxt/doctor.manifest.json": serverEntryManifest(["app/plugins/counter.ts"]),
      "nuxt.config.ts": `export default defineNuxtConfig({ ssr: ${ssr} })`,
      "stores/counter.ts": counterSetup,
      "app/plugins/counter.ts": `import { useCounterStore } from '../../stores/counter'
import { createPinia as make, setActivePinia as activate } from 'pinia'
activate(make())
export const counter = useCounterStore()
export default defineNuxtPlugin(() => {})`,
    });
    expect(result.diagnostics.map((item) => item.code)).toEqual(ssr ? ["PINIA0006"] : []);
  });

  test.each([undefined, serverEntryManifest(["app/boot/start.ts"], "2000-01-01T00:00Z")])(
    "does not guess server entries without current evidence: %s",
    async (manifest) => {
      const result = await runNuxt(rule, {
        "nuxt.config.ts": `export default defineNuxtConfig({ ssr: true, pages: false, dir: { plugins: 'boot' } })`,
        "stores/counter.ts": counterSetup,
        "app/boot/start.ts": activatedPlugin,
        ...(manifest ? { ".nuxt/doctor.manifest.json": manifest } : {}),
      });
      expect(result.diagnostics).toEqual([]);
    },
  );

  test.each([true, false])(
    "checks client-only plugin startup with prior activation: %s",
    async (active) => {
      const result = await runNuxt(rule, {
        "nuxt.config.ts": "export default defineNuxtConfig({ ssr: true })",
        "stores/counter.ts": counterSetup,
        "app/plugins/counter.client.ts": `import { useCounterStore } from '../../stores/counter'
import { createPinia, setActivePinia } from 'pinia'
${active ? "setActivePinia(createPinia())" : ""}
export const counter = useCounterStore()
export default defineNuxtPlugin(() => {})`,
      });
      expect(result.diagnostics.map((item) => item.code)).toEqual(active ? [] : ["PINIA0006"]);
      if (!active) {
        expect(result.diagnostics[0]!.why).toContain("no active Pinia");
        expect(result.diagnostics[0]!.why).not.toContain("every request shares the store");
      }
    },
  );

  test.each([true, false])(
    "checks startup independently for an unknown entry: %s",
    async (active) => {
      const result = await runNuxt(rule, {
        "nuxt.config.ts": "export default defineNuxtConfig({ ssr: true })",
        "stores/counter.ts": counterSetup,
        "app/counter.client.ts": `import { useCounterStore } from '../stores/counter'
import { createPinia, setActivePinia } from 'pinia'
${active ? "setActivePinia(createPinia())" : ""}
export const counter = useCounterStore()`,
      });
      expect(result.diagnostics.map((item) => item.code)).toEqual(active ? [] : ["PINIA0006"]);
      if (!active) {
        expect(result.diagnostics[0]!.why).toContain("no active Pinia");
        expect(result.diagnostics[0]!.why).not.toContain("every request shares the store");
      }
    },
  );

  test.each([
    {
      name: "direct store module",
      source: "",
      entry: "app/plugins/counter.client.ts",
      warns: true,
    },
    {
      name: "static import through a barrel",
      source: "import '../lib/counter'",
      entry: "app/plugins/consumer.ts",
      warns: true,
    },
    {
      name: "a client-only importer",
      source: "import '../lib/counter'",
      entry: undefined,
      warns: false,
    },
    {
      name: "a type-only import",
      source: "import type { counter } from '../lib/counter'",
      entry: "app/plugins/consumer.ts",
      warns: false,
    },
    {
      name: "a dynamic import",
      source: "export const load = () => import('../lib/counter')",
      entry: "app/plugins/consumer.ts",
      warns: false,
    },
  ])("checks SSR execution with $name", async ({ source, entry, warns }) => {
    const result = await runNuxt(rule, {
      ".nuxt/doctor.manifest.json": serverEntryManifest(entry ? [entry] : []),
      "stores/counter.ts": counterSetup,
      "app/plugins/counter.client.ts": activatedPlugin,
      "app/plugins/consumer.ts": source,
      "app/lib/counter.ts": "export { counter } from '../plugins/counter.client'",
    });
    expect(result.diagnostics.map((item) => item.code)).toEqual(warns ? ["PINIA0006"] : []);
    if (warns) expect(result.diagnostics[0]!.why).toContain("every request shares the store");
  });

  test.each([
    ["<script setup>", component("const counter = useCounterStore()")],
    [
      "setup()",
      `<script lang="ts">
import { defineComponent } from 'vue'
import { useCounterStore } from '../stores/counter'
export default defineComponent({
  setup() {
    const counter = useCounterStore()
    return { counter }
  },
})
</script>
`,
    ],
    [
      "a router guard callback",
      `import { useCounterStore } from '../stores/counter'
export const guard = () => useCounterStore().count > 0
`,
    ],
    [
      "an explicit Pinia instance",
      `import { pinia } from './pinia'
import { useCounterStore } from '../stores/counter'
export const counter = useCounterStore(pinia)
`,
    ],
    [
      "an entry that installs Pinia first",
      `import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { useCounterStore } from '../stores/counter'
const app = createApp({})
app.use(createPinia())
export const counter = useCounterStore()
`,
    ],
  ])("stays quiet for %s", async (_, source) => {
    const result = await run(rule, {
      "stores/counter.ts": counterSetup,
      [source.startsWith("<script") ? "components/Counter.vue" : "router/guard.ts"]: source,
    });
    expect(result.diagnostics).toEqual([]);
  });

  test("stays quiet for a same-named function that is not the store", async () => {
    const result = await run(rule, {
      "stores/counter.ts": counterSetup,
      "router/guard.ts": `function useCounterStore() {
  return { count: 0 }
}
export const counter = useCounterStore()
`,
    });
    expect(result.diagnostics).toEqual([]);
  });
});

describe("pinia/stores/no-unreturned-setup-state", () => {
  const rule = pinia.noUnreturnedSetupState;
  const store = (body: string, returned: string) => `import { defineStore } from 'pinia'
import { computed, markRaw as raw, reactive, ref, shallowRef as shallow, watch } from 'vue'

export const useSearchStore = defineStore('search', () => {
${body}
  return ${returned}
})
`;

  test.each([
    [
      "a ref an action writes",
      "  const query = ref('')\n  const results = computed(() => query.value.split(' '))\n  function setQuery(value: string) {\n    query.value = value\n  }",
      "{ results, setQuery }",
    ],
    [
      "a reactive object a watcher writes",
      "  const seen = reactive({ total: 0 })\n  const other = ref(0)\n  watch(other, () => {\n    seen.total++\n  })\n  const total = computed(() => seen.total)",
      "{ other, total }",
    ],
  ])("reports %s but not returned", async (_, body, returned) => {
    const result = await run(rule, { "stores/search.ts": store(body, returned) });
    expect(result.diagnostics.map((item) => item.code)).toEqual(["PINIA0007"]);
  });

  test.each([
    [
      "returned state",
      "  const query = ref('')\n  function setQuery(value: string) {\n    query.value = value\n  }",
      "{ query, setQuery }",
    ],
    [
      "state returned under another key",
      "  const query = ref('')",
      "{ value: query, reset() { query.value = '' } }",
    ],
    [
      "a ref only read once during setup",
      "  const initial = ref(1)\n  const count = ref(initial.value)\n  function inc() {\n    count.value++\n  }",
      "{ count, inc }",
    ],
    ["a plain variable", "  let timer = 0\n  function start() {\n    timer = 1\n  }", "{ start }"],
    [
      "a ref that escapes into another object",
      "  const query = ref('')\n  const form = { query }\n  function setQuery(value: string) {\n    query.value = value\n  }",
      "{ form, setQuery }",
    ],
  ])("stays quiet for %s", async (_, body, returned) => {
    const result = await run(rule, { "stores/search.ts": store(body, returned) });
    expect(result.diagnostics).toEqual([]);
  });

  test.each([
    "{ increment() { count.value++ } }",
    "{ increment() { count.value++ }, doubled: computed(() => count.value * 2) }",
    "{ increment() { count.value++ }, doubled }",
    "{ increment() { count.value++ }, snapshot: count.value }",
  ])("reports written state not exposed by %s", async (returned) => {
    const result = await run(rule, {
      "stores/search.ts": store(
        "  const count = ref(0)\n  const doubled = computed(() => count.value * 2)",
        returned,
      ),
    });
    expect(result.diagnostics.map((item) => item.code)).toEqual(["PINIA0007"]);
  });

  test.each([
    ["{ count: 0 }", "model.value.count++", []],
    ["[]", "model.value.push(1)", []],
    ["{ count: 0 }", "model.value = { count: 1 }", ["PINIA0007"]],
  ])("tracks changes to a returned ref value: %s, %s", async (initial, write, codes) => {
    const result = await run(rule, {
      "stores/search.ts": store(
        `  const model = ref(${initial})`,
        `{ model: model.value, increment() { ${write} } }`,
      ),
    });
    expect(result.diagnostics.map((item) => item.code)).toEqual(codes);
  });

  test.each([
    ["shallow({ count: 0 })", "count++", ["PINIA0007"]],
    ["ref(raw({ count: 0 }))", "count++", ["PINIA0007"]],
    ["ref(raw([]))", "push(1)", ["PINIA0007"]],
    ["shallow(new Map())", "set('count', 1)", ["PINIA0007"]],
    ["shallow(reactive({ count: 0 }))", "count++", []],
    ["ref(raw(reactive({ count: 0 })))", "count++", []],
  ])("distinguishes raw and reactive ref values: %s", async (init, write, codes) => {
    const result = await run(rule, {
      "stores/search.ts": store(
        `  const model = ${init}`,
        `{ model: model.value, increment() { model.value.${write} } }`,
      ),
    });
    expect(result.diagnostics.map((item) => item.code)).toEqual(codes);
  });

  test("does not assume a raw initializer remains the returned value", async () => {
    const result = await run(rule, {
      "stores/search.ts": store(
        "  const model = shallow({ count: 0 })\n  model.value = reactive({ count: 1 })",
        "{ model: model.value, increment() { model.value.count++ } }",
      ),
    });
    expect(result.diagnostics).toHaveLength(0);
  });

  test("records an evidence gap when the return object has an unknown spread", async () => {
    const result = await run(rule, {
      "stores/search.ts": store(
        "  const query = ref('')\n  const extra = () => ({})\n  function setQuery(value: string) {\n    query.value = value\n  }",
        "{ setQuery, ...extra() }",
      ),
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.project.evidenceGaps?.[0]?.message).toContain("query");
  });
});

describe("Pinia store state regressions", () => {
  test.each([
    ["import { useCounterStore as counter } from '../stores/counter'", "counter()"],
    ["import { counter } from '../stores/barrel'", "counter()"],
    ["import counter from '../stores/default'", "counter()"],
    ["import counter from '../stores/local-default'", "counter()"],
    ["import counter from '../stores/direct-default'", "counter()"],
    ["import * as stores from '../stores/counter'", "stores.useCounterStore()"],
    [counterSetup.replace("export const", "const"), "useCounterStore()"],
  ])("resolves store calls through %s", async (preamble, call) => {
    const files = {
      "stores/counter.ts": counterSetup,
      "stores/barrel.ts": "export { useCounterStore as counter } from './counter'",
      "stores/default.ts": "export { useCounterStore as default } from './counter'",
      "stores/local-default.ts": `${counterSetup.replace("export const", "const")}\nexport default useCounterStore`,
      "stores/direct-default.ts": counterSetup.replace(
        "export const useCounterStore =",
        "export default",
      ),
    };
    const code = `${preamble}\nconst { count } = ${call}`;
    const destructure = await run(pinia.noStoreDestructure, {
      ...files,
      "components/Counter.vue": `<script setup lang="ts">\n${code}\n</script>`,
    });
    expect(destructure.diagnostics.map((item) => item.code)).toEqual(["PINIA0005"]);
    const moduleScope = await run(pinia.noModuleScopeStore, {
      ...files,
      "components/counter.ts": code,
    });
    expect(moduleScope.diagnostics.map((item) => item.code)).toEqual(["PINIA0006"]);
  });

  test("does not resolve reassigned store bindings for local calls or identifier default exports", async () => {
    const definition = `import { defineStore } from 'pinia'
let readCounter = defineStore('counter', { state: () => ({ count: 0 }) })
readCounter = () => ({ count: 1 })`;
    const local = await run(pinia.noModuleScopeStore, {
      "stores/counter.ts": `${definition}\nreadCounter()`,
    });
    expect(local.diagnostics).toEqual([]);
    const imported = await run(pinia.noStoreDestructure, {
      "stores/counter.ts": `${definition}\nexport default readCounter`,
      "components/Counter.vue": `<script setup lang="ts">
import readCounter from '../stores/counter'
const { count } = readCounter()
</script>`,
    });
    expect(imported.diagnostics).toEqual([]);
  });

  test.each([
    ["state: () => ({ count: 0 }), actions: { ...unknownActions }", undefined],
    ["state() { if (condition) return { total: 0 }; return { count: 0 } }", undefined],
    [
      "state: () => ({ count: 0 }), actions: { ...unknownActions }, getters: { count: () => 1 }",
      "getter",
    ],
    ["state: () => ({ count: 0 }), actions: { count() {} }, getters: { count: () => 1 }", "getter"],
  ])("classifies effective keys in %s", async (options, kind) => {
    const result = await run(pinia.noStoreDestructure, {
      "stores/counter.ts": `import { defineStore } from 'pinia'; export const useCounterStore = defineStore('counter', { ${options} })`,
      "components/Counter.vue": component("const { count } = useCounterStore()"),
    });
    if (kind) expect(result.diagnostics[0]?.why).toContain(`"count" (${kind})`);
    else {
      expect(result.diagnostics).toEqual([]);
      expect(result.project.evidenceGaps).toHaveLength(1);
    }
  });

  test.each([
    ["import { createPinia } from 'pinia'; const pinia = createPinia(); useCounterStore()", 1],
    [
      "import { createPinia } from 'pinia'; const app = createApp({}); useCounterStore(); app.use(createPinia())",
      1,
    ],
    ["useCounterStore(null); useCounterStore(undefined)", 2],
    [
      "import { createPinia as makePinia } from 'pinia'; const app = createApp({}); const pinia = makePinia(); app.use(pinia); useCounterStore()",
      0,
    ],
    [
      "import { createPinia } from 'pinia'; const app = createApp({}); if (condition) app.use(createPinia()); useCounterStore()",
      1,
    ],
    [
      "import { createPinia as make, setActivePinia as activate } from 'pinia'; activate(make()); useCounterStore()",
      0,
    ],
    [
      "import { createTestingPinia as testing } from '@pinia/testing'; const pinia = testing(); useCounterStore()",
      0,
    ],
  ])("recognizes activation order for %s", async (code, count) => {
    const result = await run(pinia.noModuleScopeStore, {
      "stores/counter.ts": counterSetup,
      "components/counter.ts": `import { useCounterStore } from '../stores/counter'; import { createApp } from 'vue'; ${code}`,
    });
    expect(result.diagnostics).toHaveLength(count);
  });

  test.each([
    ["counter.ts", "{ setup() { const { count } = useCounterStore(); return { count } } }"],
    ["Counter.vue", "{ setup() { const { count } = useCounterStore(); return { count } } }"],
    [
      "counter.ts",
      "() => { const { count } = useCounterStore(); const read = () => { const { count } = useCounterStore(); return count }; return () => count + read() }",
    ],
  ])("recognizes Vue setup in %s: %s", async (file, setup) => {
    const code = `import { useCounterStore } from '../stores/counter'; import { defineComponent as component } from 'vue'; export default component(${setup})`;
    const result = await run(pinia.noStoreDestructure, {
      "stores/counter.ts": counterSetup,
      [`components/${file}`]: file.endsWith(".vue") ? `<script lang="ts">${code}</script>` : code,
    });
    expect(result.diagnostics.map((item) => item.code)).toEqual(["PINIA0005"]);
  });

  test("ignores an unrelated function named defineComponent", async () => {
    const result = await run(pinia.noStoreDestructure, {
      "stores/counter.ts": counterSetup,
      "components/Counter.vue": `<script lang="ts">
import { useCounterStore } from '../stores/counter'
function defineComponent(options: unknown) { return options }
export default defineComponent({ setup() { const { count } = useCounterStore(); return { count } } })
</script>`,
    });
    expect(result.diagnostics).toEqual([]);
  });
});

test("keeps reactive watch input in ventic/ventic app/stores/downloads.ts:668 without SSR advice", async () => {
  const result = await runNuxt(pinia.noUnreturnedSetupState, {
    "nuxt.config.ts": "export default defineNuxtConfig({ ssr: false })",
    "app/stores/downloads.ts": `export const useDownloadsStore = defineStore('downloads', () => {
  const probing = ref(true)
  useTimeoutFn(() => (probing.value = false), 5 * 60_000)
  watch(
    () => [uploadLimit(peakUp.value, focused.value != null, probing.value, settings.upLimit * MB)] as const,
    ([up]) => setLimits(up),
    { immediate: true },
  )
  return {}
})`,
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]).toMatchObject({
    code: "PINIA0007",
    suggestion: expect.stringContaining("Add probing"),
    why: expect.stringContaining("Devtools"),
  });
  expect(result.diagnostics[0]?.suggestion).not.toContain("plain variable");
  expect(result.diagnostics[0]?.why).not.toContain("server-side rendering");
});

test("recognizes returned ref writes in bpolaszek/meiliweb app/stores/confirmation-dialog.ts:27", async () => {
  const result = await run(pinia.noUnreturnedSetupState, {
    "app/stores/confirmation-dialog.ts": `import { defineStore } from 'pinia'
import { reactive, ref } from 'vue'
export const useConfirmationDialog = defineStore('confirmation-dialog', () => {
  const confirmationDialog = ref<ConfirmationDialog | null>(null)
  const self = reactive({ confirmationDialog })
  const confirm = (options: ConfirmationDialogOptions) =>
    new Promise((resolve) => {
      self.confirmationDialog = { ...options, resolve }
    })
  const clear = () => (self.confirmationDialog = null)
  return { confirmationDialog, confirm, clear }
})`,
    "app/stores/alias.ts": `export const useAliasStore = defineStore('alias', () => {
  const dialog = ref(null)
  const publicAlias = reactive({ dialog })
  const privateState = reactive({ dialog, pending: false })
  const clear = () => { publicAlias.dialog = null; privateState.pending = true }
  return { confirmation: dialog, clear }
})`,
  });
  expect(result.diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining('writes "privateState"'),
  ]);
});

test("does not mistake a returned ref snapshot for returned wrapper state", async () => {
  const result = await run(pinia.noUnreturnedSetupState, {
    "app/stores/counter.ts": `import { defineStore } from 'pinia'
import { reactive, ref } from 'vue'
export const useCounterStore = defineStore('counter', () => {
  const { value: count } = ref(0)
  const state = reactive({ count })
  function reset() { state.count = 0 }
  return { count, reset }
})`,
  });
  expect(result.diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining('writes "state"'),
  ]);
});

test("allows the callable getter in chaotic-art/app app/components/explore/filter/ExploreFilters.vue:30", async () => {
  const result = await run(pinia.noStoreDestructure, {
    "app/stores/fiat.ts": `import { defineStore } from 'pinia'
export const useFiatStore = defineStore('fiat', {
  state: () => ({ fiatPrice: { kusama: { usd: 0 } } }),
  getters: {
    getCurrentTokenValue: state => (token: string) => {
      if (token === 'KSM') return state.fiatPrice.kusama.usd
      return 0
    },
    snapshotTokenValue: state => {
      const usd = state.fiatPrice.kusama.usd
      return () => usd
    },
  },
})`,
    "app/components/ExploreFilters.vue": `<script setup lang="ts">
import { useFiatStore } from '../stores/fiat'
const { getCurrentTokenValue, snapshotTokenValue } = useFiatStore()
const tokenPrice = computed(() => Number(getCurrentTokenValue(chainSymbol.value)) || 0)
</script>
<template><p>{{ tokenPrice }} {{ snapshotTokenValue() }}</p></template>`,
    "app/stores/version.ts": `import { asyncComputed } from '@vueuse/core'
import { defineStore } from 'pinia'
export const useVersion = defineStore('version', {
  getters: {
    version: () => {
      const { meili } = useMeiliClient()
      return asyncComputed(() => meili.getVersion())
    },
  },
})`,
    "app/components/TopNavigation.vue": `<script setup lang="ts">
import { useVersion } from '../stores/version'
const { version } = useVersion()
</script>
<template><p>{{ version?.pkgVersion }}</p></template>`,
  });
  expect(result.diagnostics.map(({ suggestion }) => suggestion)).toEqual([
    expect.stringContaining("Destructure snapshotTokenValue from storeToRefs"),
    expect.stringContaining("Destructure version from storeToRefs"),
  ]);
});

test("keeps live object reads in chaotic-art/app WalletAccountListItem.vue:19 and swingmx/webclient Progress.vue:29", async () => {
  const result = await run(pinia.noStoreDestructure, {
    "app/stores/wallet/index.ts": `import { defineStore } from 'pinia'
import { ref } from 'vue'
export const useWalletStore = defineStore('wallet', () => {
  const selectedAccounts = ref<Record<string, string>>({ SUB: '', EVM: '' })
  const wallets = ref([])
  function setSelectedAccount(vm: string, accountId: string) {
    selectedAccounts.value[vm] = accountId
  }
  function clearSelectedWallets() {
    wallets.value = wallets.value.map(wallet => ({ ...wallet, isSelected: false }))
  }
  return { selectedAccounts, wallets, setSelectedAccount, clearSelectedWallets }
})`,
    "app/components/WalletAccountListItem.vue": `<script setup lang="ts">
import { useWalletStore } from '../stores/wallet'
const { selectedAccounts, wallets } = useWalletStore()
</script>
<template><p>{{ selectedAccounts.SUB }} {{ wallets.length }}</p></template>`,
    "src/stores/queue.ts": `import { defineStore } from 'pinia'
export default defineStore('Queue', {
  state: () => ({ duration: { current: 0, full: 0 }, resettable: { value: 0 } }),
  actions: {
    setCurrentDuration(duration: number) { this.duration.current = duration },
  },
})`,
    "src/components/Progress.vue": `<script setup lang="ts">
import useQStore from '../stores/queue'
const q = useQStore()
const { duration: time, resettable } = q
</script>
<template><p>{{ time.current }} {{ resettable.value }}</p></template>`,
    "src/replace.ts": `import useQStore from './stores/queue'
const q = useQStore()
q.resettable = { value: 1 }`,
  });
  expect(result.diagnostics.map(({ suggestion }) => suggestion)).toEqual([
    expect.stringContaining("Destructure wallets from storeToRefs"),
    expect.stringContaining("Destructure resettable from storeToRefs"),
  ]);
});
