import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "pathe";
import { createLogger, createServer } from "vite";
import { expect, test, vi } from "vite-plus/test";
import { runProjectFixture } from "../../src/core/testkit.ts";
import { runViteDoctor } from "../../src/doctor.ts";
import { doctor } from "../../src/plugin.ts";
import { noCircularImportAtHmrBoundary, viteRulePack } from "../../src/rules.ts";

const ruleId = "vite/hmr/no-circular-import-at-hmr-boundary";

const page = `<script setup lang="ts">
import { router } from "./router";
const go = () => router.push("/");
</script>

<template><button @click="go">Home</button></template>
`;

const app = {
  "src/main.ts": 'import { router } from "./router";\nrouter.start();\n',
  "src/router.ts":
    'export const before = 1;\nimport Page from "./Page.vue";\nexport const router = { routes: [{ path: "/", component: Page }], push(path: string) {}, start() {} };\n',
  "src/Page.vue": page,
};

async function run(
  files: Record<string, string>,
  resolvedHmr?: boolean,
  unrelatedHost = false,
  framework: "vue" | "nuxt" = "vue",
) {
  const result = await runProjectFixture({
    framework,
    rules: [noCircularImportAtHmrBoundary],
    files,
    extensions:
      resolvedHmr === undefined
        ? []
        : [
            {
              name: "fixture/vite-dev-config",
              setup(api) {
                api.registerRuntimeEvidenceContributor({
                  name: "vite",
                  contribute: ({ root }) => ({
                    clientHmr: {
                      root: unrelatedHost ? `${root}-other` : root,
                      enabled: resolvedHmr,
                    },
                  }),
                });
              },
            },
          ],
  });
  return result.diagnostics
    .filter((item) => item.ruleId === ruleId)
    .map((item) => ({
      code: item.code,
      severity: item.severity,
      file: relative(result.project.root, item.file),
      line: item.range?.line,
      message: item.message,
      fix: item.diagnostic.fix,
      evidence: item.evidence?.map((entry) => entry.summary),
      related: item.related?.map((entry) => ({
        file: relative(result.project.root, entry.file),
        line: entry.range?.line,
        message: entry.message,
      })),
    }));
}

test("reports a static cycle through a Vue SFC at the import into the SFC", async () => {
  const diagnostics = await run(app);
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toMatchObject({
    code: "VITE0029",
    severity: "info",
    file: "src/router.ts",
    line: 2,
    related: [
      { file: "src/router.ts", line: 2, message: "imports './Page.vue' → src/Page.vue" },
      { file: "src/Page.vue", line: 2, message: "imports './router' → src/router.ts" },
    ],
  });
  expect(diagnostics[0]!.message).toContain("src/router.ts → src/Page.vue → src/router.ts");
  expect(diagnostics[0]!.message).toContain("reloads the whole page");
});

test("reports a cycle through a module that calls import.meta.hot.accept", async () => {
  const diagnostics = await run({
    "src/store.ts": 'import { render } from "./view";\nexport const state = { render };\n',
    "src/view.ts":
      'import { state } from "./store";\nexport const render = () => state;\nif (import.meta.hot) import.meta.hot.accept();\n',
  });
  expect(diagnostics).toMatchObject([{ file: "src/store.ts", line: 1 }]);
});

test("a lazy route component still forms a cycle in Vite's HMR importer graph", async () => {
  const diagnostics = await run({
    ...app,
    "src/router.ts":
      'export const router = { routes: [{ path: "/", component: () => import("./Page.vue") }], push(path: string) {}, start() {} };\n',
  });
  expect(diagnostics).toMatchObject([
    {
      code: "VITE0029",
      file: "src/router.ts",
      line: 1,
      related: [
        { file: "src/router.ts", line: 1, message: "lazily imports './Page.vue' → src/Page.vue" },
        { file: "src/Page.vue", line: 2, message: "imports './router' → src/router.ts" },
      ],
    },
  ]);
  expect(diagnostics[0]!.fix).toContain("src/Page.vue:2 imports './router'");
  expect(diagnostics[0]!.fix).not.toContain("component: () => import");
});

const plainCycle = {
  "src/a.js": 'import { b } from "./b.js";\nexport const a = () => b;\n',
  "src/b.js": 'import { a } from "./a.js";\nexport const b = () => a;\n',
};

test("import.meta.hot.accept in a comment or string is not an HMR boundary", async () => {
  expect(
    await run({
      ...plainCycle,
      "src/b.js": `${plainCycle["src/b.js"]}// import.meta.hot.accept()\nexport const note = "import.meta.hot.accept()";\n`,
    }),
  ).toEqual([]);
});

test("accepting a dependency does not make the module a self-accepting boundary", async () => {
  expect(
    await run({
      ...plainCycle,
      "src/other.js": "export const other = 1;\n",
      "src/b.js": `${plainCycle["src/b.js"]}import "./other.js";\nif (import.meta.hot) import.meta.hot.accept("./other.js", () => {});\n`,
    }),
  ).toEqual([]);
});

test("a callback-only accept call makes the module a boundary", async () => {
  expect(
    await run({
      ...plainCycle,
      "src/b.js": `${plainCycle["src/b.js"]}import.meta.hot?.accept((mod) => {});\n`,
    }),
  ).toMatchObject([{ file: "src/a.js", line: 1 }]);
});

test.each([false, true])("scoped serve runs honor resolved HMR enabled=%s", async (enabled) => {
  const root = mkdtempSync(join(tmpdir(), "doctor-hmr-serve-"));
  try {
    for (const [file, text] of Object.entries(app)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    const logger = createLogger("silent");
    const reports: string[] = [];
    logger.info =
      logger.warn =
      logger.error =
        (message) => {
          if (message.startsWith("{")) reports.push(message);
        };
    const server = await createServer({
      root,
      configFile: false,
      customLogger: logger,
      plugins: [
        doctor({
          run: "serve",
          root: "src",
          framework: "vue",
          extends: ["auto", "vite/strict"],
          rules: ruleId,
          cache: false,
          format: "json",
        }),
      ],
      server: { hmr: enabled, middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true },
    });
    try {
      await vi.waitFor(() => expect(reports).toHaveLength(1), { timeout: 15_000 });
      if (enabled) {
        expect(reports[0]).toContain("VITE0029");
        expect(reports[0]).toContain("Resolved Vite dev config has client HMR enabled");
      } else {
        expect(reports[0]).not.toContain("VITE0029");
      }
    } finally {
      await server.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ignores resolved HMR evidence from a sibling root", async () => {
  const diagnostics = await run(app, false, true);
  expect(diagnostics).toMatchObject([{ code: "VITE0029" }]);
  expect(diagnostics[0]!.evidence?.[0]).toContain("assumes client HMR is on");
});

test.each<[string, Record<string, string>]>([
  ["static false", { "vite.config.ts": "export default { server: { hmr: false } };" }],
  [
    "a plugin config hook can override static false",
    {
      "vite.config.ts":
        'export default { server: { hmr: false }, plugins: [{ name: "enable-hmr", config: () => ({ server: { hmr: true } }) }] };',
    },
  ],
  [
    "build-only setting",
    {
      "vite.config.ts":
        "export default ({ command }) => command === 'serve' ? {} : { server: { hmr: false } };",
    },
  ],
  [
    "unused object",
    { "vite.config.ts": "const buildOnly = { server: { hmr: false } }; export default {};" },
  ],
  [
    "later spread",
    {
      "vite.config.ts":
        "const overrides = { hmr: true }; export default { server: { hmr: false, ...overrides } };",
    },
  ],
  [
    "computed key",
    {
      "vite.config.ts":
        "const key = 'hmr'; export default { server: { hmr: false, [key]: true } };",
    },
  ],
  [
    "shadowed config",
    {
      "vite.config.js": "export default {};",
      "vite.config.ts": "export default { server: { hmr: false } };",
    },
  ],
  ["Nuxt config", { "nuxt.config.ts": "export default { vite: { server: { hmr: false } } };" }],
])("still reports the Vue boundary: %s", async (_label, configs) => {
  const diagnostics = await run({ ...app, ...configs });
  expect(diagnostics).toMatchObject([{ code: "VITE0029" }]);
  expect(diagnostics[0]!.evidence?.[0]).toContain("assumes client HMR is on");
});

test("prefers resolved Vite dev evidence over the default config file", async () => {
  expect(await run(app, false)).toEqual([]);
  const diagnostics = await run(
    {
      ...app,
      "vite.config.ts": "export default { server: { hmr: false } };",
    },
    true,
  );
  expect(diagnostics).toMatchObject([{ code: "VITE0029" }]);
  expect(diagnostics[0]!.evidence?.[0]).toContain("Resolved Vite dev config");
});

test("a cycle between plain modules with no HMR boundary is left to DOC0001", async () => {
  expect(
    await run({
      "src/a.ts": 'import { b } from "./b";\nexport const a = () => b;\n',
      "src/b.ts": 'import { a } from "./a";\nexport const b = () => a;\n',
      "src/Page.vue": '<script setup lang="ts">\nimport { a } from "./a";\n</script>\n',
    }),
  ).toEqual([]);
});

test("a type-only back edge does not form a cycle", async () => {
  expect(
    await run({
      ...app,
      "src/Page.vue": page.replace(
        'import { router } from "./router";\nconst go = () => router.push("/");',
        'import type { router } from "./router";\nconst go = (r: typeof router) => r.push("/");',
      ),
    }),
  ).toEqual([]);
});

test("is Strict-only and reports nothing under the Recommended Preset", async () => {
  expect(viteRulePack.presets?.recommended).not.toContain(ruleId);
  expect(viteRulePack.presets?.strict).toContain(ruleId);
  const root = mkdtempSync(join(tmpdir(), "doctor-hmr-cycle-"));
  try {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ type: "module", dependencies: { vite: "^8.0.0", vue: "^3.5.0" } }),
    );
    for (const [file, text] of Object.entries(app)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    const codes = async (extend?: string[]) =>
      (await runViteDoctor({ root, framework: "vite", cache: false, extends: extend })).diagnostics
        .map((item) => item.code)
        .filter((code) => code === "VITE0029");
    expect(await codes()).toEqual([]);
    expect(await codes(["auto", "vite/strict"])).toEqual(["VITE0029"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["", "import { computed, defineAsyncComponent } from 'vue'"])(
  "Meiliweb's Nuxt components render each other (Vue imports: %j)",
  async (vueImports) => {
    const diagnostics = await run(
      {
        ...app,
        "app/components/documents/ArrayValueRenderer.vue": `<template>
  <ValueRenderer v-for="value in values" :value="value" />
</template>
<script setup lang="ts">
import ValueRenderer from './ValueRenderer.vue'
defineProps<{ values: unknown[] }>()
</script>`,
        "app/components/documents/ValueRenderer.vue": `<template><component :is="component" :values="value" /></template>
<script setup lang="ts">
${vueImports}
const props = defineProps<{ value: unknown }>()
const ArrayValueRenderer = defineAsyncComponent(() => import('./ArrayValueRenderer.vue'))
const component = computed(() => {
  if (Array.isArray(props.value)) return ArrayValueRenderer
  return 'span'
})
</script>`,
        "app/components/settings/embedder/CompositeEmbedderForm.vue": `<template><EmbedderSourceForm v-model="embedder[part]" :part /></template>
<script setup lang="ts">
import EmbedderSourceForm from './EmbedderSourceForm.vue'
</script>`,
        "app/components/settings/embedder/EmbedderSourceForm.vue": `<template><CompositeEmbedderForm v-if="embedder.source === 'composite'" v-model="embedder" /></template>
<script setup lang="ts">
import CompositeEmbedderForm from './CompositeEmbedderForm.vue'
</script>`,
      },
      undefined,
      false,
      "nuxt",
    );

    expect(diagnostics).toHaveLength(3);
    const componentCycles = diagnostics.filter(({ file }) => file.startsWith("app/"));
    expect(componentCycles.map(({ fix }) => fix)).toEqual([
      expect.stringContaining("Preserve the recursive render"),
      expect.stringContaining("Preserve the recursive render"),
    ]);
    expect(diagnostics.find(({ file }) => file === "src/router.ts")?.fix).toContain(
      "Remove the import",
    );
  },
);

test("an async component used only in script does not prove a recursive render", async () => {
  const diagnostics = await run({
    "src/Parent.vue": `<template><Child /></template>
<script setup>import Child from './Child.vue'</script>`,
    "src/Child.vue": `<template><component :is="element" /></template>
<script setup>
import { defineAsyncComponent } from 'vue'
const Parent = defineAsyncComponent(() => import('./Parent.vue'))
const element = 'span'
console.log(Parent)
</script>`,
  });

  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]!.fix).toContain("Check how the component imported");
  expect(diagnostics[0]!.fix).not.toContain("Remove the import");
});

test("a competing template binding is not evidence that the cycle renders", async () => {
  const diagnostics = await run({
    "src/Parent.vue": `<template><Child /></template>
<script setup>import Child from './Child.vue'</script>`,
    "src/Child.vue": `<template><parent-view /></template>
<script setup>
import ParentView from './Parent.vue'
import parentView from './Other.vue'
console.log(ParentView)
</script>`,
    "src/Other.vue": `<template><span /></template>`,
  });

  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]!.fix).toContain("Check how the component imported");
  expect(diagnostics[0]!.fix).not.toContain("Preserve the recursive render");
});

test.each([
  ["a local computed", "const computed = (getter) => 'span'", ""],
  ["a shadowed return value", "", "const Parent = 'span'"],
])("%s is not evidence that the cycle renders", async (_, localHelper, localReturn) => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [noCircularImportAtHmrBoundary],
    files: {
      "app/components/Parent.vue": `<template><Child /></template>
<script setup>import Child from './Child.vue'</script>`,
      "app/components/Child.vue": `<template><component :is="element" /></template>
<script setup>
import Parent from './Parent.vue'
${localHelper}
const element = computed(() => {
  ${localReturn}
  return Parent
})
</script>`,
    },
  });

  const diagnostics = result.diagnostics.filter((item) => item.ruleId === ruleId);
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]!.diagnostic.fix).toContain("Check how the component imported");
});

test("recursive render advice in Nuxt avoids adding an auto-import back into the cycle", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [noCircularImportAtHmrBoundary],
    files: {
      "app/components/Parent.vue": `<template><Child /></template>
<script setup>import Child from './Child.vue'</script>`,
      "app/components/Child.vue": `<template><Parent v-if="nested" /></template>
<script setup>
import Parent from './Parent.vue'
defineProps(['nested'])
</script>`,
    },
  });

  const diagnostics = result.diagnostics.filter((item) => item.ruleId === ruleId);
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]!.diagnostic.fix).toContain("a name Nuxt does not auto-import");
});

test("a statically imported component rendered via :is can close the recursive render", async () => {
  const diagnostics = await run({
    "src/Parent.vue": `<template><Child /></template>
<script setup>import Child from './Child.vue'</script>`,
    "src/Child.vue": `<template><component :is="Parent" /></template>
<script setup>import Parent from './Parent.vue'</script>`,
  });

  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]!.fix).toContain("Preserve the recursive render");
});

test("a computed render choice can close a static component cycle", async () => {
  const diagnostics = await run({
    "src/Parent.vue": `<template><Child /></template>
<script setup>import Child from './Child.vue'</script>`,
    "src/Child.vue": `<template><component :is="element" /></template>
<script setup>
import { computed } from 'vue'
import Parent from './Parent.vue'
const props = defineProps(['nested'])
const element = computed(() => props.nested ? Parent : 'span')
</script>`,
  });

  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]!.fix).toContain("Preserve the recursive render");
});
