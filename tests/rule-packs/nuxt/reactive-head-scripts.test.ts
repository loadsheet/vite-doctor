import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture, runProjectFixture } from "../../../src/core/testkit.ts";
import { noUnsafeUseHeadScript } from "../../../src/rule-packs/nuxt/rules/nuxt/no-unsafe-use-head-script.ts";

const nuxtProject = createProjectFixture({ framework: "nuxt", files: { "app/.gitkeep": "" } });
afterAll(() => nuxtProject.dispose());

test.each([
  [true, `useHead(computed(() => ({ script: [{ src: config.public.widgetUrl }] })))`],
  [true, `const head = ref({ script: [{ src: config.public.widgetUrl }] }); useHead(head)`],
  [true, `useHead({ script: reactive([{ src: config.public.widgetUrl }]) })`],
  [
    true,
    `useHead({ script: computed({ get() { return [{ src: config.public.widgetUrl }] }, set(_) {} }) })`,
  ],
  [true, `useHead({ script: [computed(() => ({ src: ref(config.public.widgetUrl) }))] })`],
  [
    false,
    `const url = ref('/fixed.js'); false && (url.value = config.public.widgetUrl); useHead({ script: [{ src: url }] })`,
  ],
  [
    false,
    `const type = ref('module'); type.value = 'application/json'; useHead({ script: [{ type: type.value, innerHTML: JSON.stringify(data) }] })`,
  ],
  [
    false,
    `const url = ref('/fixed.js'); if (enabled) url.value = config.public.widgetUrl; else useHead({ script: [{ src: url }] })`,
  ],
  [
    true,
    `const url = ref('/initial.js'); const getHead = () => ({ script: [{ src: url }] }); url.value = config.public.widgetUrl; useHead(getHead)`,
  ],
  [
    true,
    `const attrs = { src: '/fixed.js' }; delete attrs.src; useHead({ script: [{ src: config.public.widgetUrl, ...attrs }] })`,
  ],
  [
    true,
    `const type = ref('application/json'); type.value += suffix; useHead({ script: [{ type, innerHTML: JSON.stringify(data) }] })`,
  ],
  [
    true,
    `const url = ref('/initial.js'); url.value = config.public.widgetUrl; useHead({ script: [{ src: url }] })`,
  ],
  [
    false,
    `const url = ref(config.public.widgetUrl); url.value = '/fixed.js'; useHead({ script: [{ src: url }] })`,
  ],
  [
    true,
    `const type = ref('application/json'); type.value = 'module'; useHead({ script: [{ type, innerHTML: JSON.stringify(data) }] })`,
  ],
  [
    false,
    `const type = ref('module'); type.value = 'application/json'; useHead({ script: [{ type, innerHTML: JSON.stringify(data) }] })`,
  ],
  [
    true,
    `const type = ref('application/json'); if (enabled) type.value = 'module'; useHead({ script: [{ type, innerHTML: JSON.stringify(data) }] })`,
  ],
  [
    true,
    `const entry = { src: '/initial.js' }; entry.src = config.public.widgetUrl; useHead({ script: [entry] })`,
  ],
  [
    true,
    `const head = reactive({ script: [] }); head.script = [{ src: config.public.widgetUrl }]; useHead(head)`,
  ],
  [
    true,
    `const head = { script: [] }; head.script.push({ src: config.public.widgetUrl }); useHead(head)`,
  ],
  [
    true,
    `const attrs = { src: '/initial.js' }; attrs.src = config.public.widgetUrl; useHead({ script: [{ ...attrs }] })`,
  ],
  [
    false,
    `const attrs = { src: '/fixed.js' }; const entry = { ...attrs }; attrs.src = config.public.widgetUrl; useHead({ script: [entry] })`,
  ],
  [
    true,
    `const url = ref('/fixed.js'); useHead({ script: [{ src: url }] }); url.value = config.public.widgetUrl`,
  ],
  [
    false,
    `const url = ref('/fixed.js'); useHead({ script: [{ src: url.value }] }); url.value = config.public.widgetUrl`,
  ],
  [
    false,
    `const url = ref('/fixed.js'); useHead({ script: [{ src: unref(url) }] }); url.value = config.public.widgetUrl`,
  ],
  [
    true,
    `const url = ref('/fixed.js'); useHead({ script: [{ src: unref(() => url.value) }] }); url.value = config.public.widgetUrl`,
  ],
  [
    true,
    `const url = ref('/fixed.js'); const getUrl = () => url.value; useHead({ script: [{ src: unref(getUrl) }] }); url.value = config.public.widgetUrl`,
  ],
  [
    true,
    `const url = ref('/fixed.js'); useHead(unref(() => ({ script: [{ src: url.value }] }))); url.value = config.public.widgetUrl`,
  ],
  ...[
    "toValue(() => url.value)",
    "computed(() => url.value).value",
    "unref(computed(() => url.value))",
  ].flatMap((source): [boolean, string][] => [
    [
      true,
      `const url = ref(config.public.widgetUrl); useHead({ script: [{ src: ${source} }] }); url.value = '/fixed.js'`,
    ],
    [
      false,
      `const url = ref('/fixed.js'); const captured = ${source}; url.value = config.public.widgetUrl; useHead({ script: [{ src: captured }] })`,
    ],
    [
      true,
      `const url = ref('/fixed.js'); useHead(() => ({ script: [{ src: ${source} }] })); url.value = config.public.widgetUrl`,
    ],
  ]),
  [
    true,
    `const scripts = [{ src: () => config.public.widgetUrl }]; useHead({ script: scripts }); scripts.splice(0, 1, { src: () => '/fixed.js' })`,
  ],
  [
    true,
    `defineNuxtPlugin(() => { const url = ref('/fixed.js'); useHead({ script: [{ src: url }] }); url.value = config.public.widgetUrl; if (enabled) return; url.value = '/fixed.js' })`,
  ],
  [
    true,
    `defineNuxtPlugin(() => { const url = ref('/fixed.js'); try { useHead({ script: [{ src: url }] }); return } finally { url.value = config.public.widgetUrl } })`,
  ],
  [
    false,
    `defineNuxtPlugin(() => { const url = ref('/fixed.js'); useHead({ script: [{ src: url }] }); return; url.value = config.public.widgetUrl })`,
  ],
  [
    false,
    `const url = ref('/fixed.js'); const captured = url.value; url.value = config.public.widgetUrl; useHead({ script: [{ src: captured }] })`,
  ],
  [
    true,
    `const url = ref('/fixed.js'); useHead(() => ({ script: [{ src: url.value }] })); url.value = config.public.widgetUrl`,
  ],
  [
    true,
    `const url = computed({ get: () => config.public.widgetUrl, set: value => console.log(value) }); url.value = '/fixed.js'; useHead({ script: [{ src: url }] })`,
  ],
  [
    false,
    `const url = computed({ get: () => '/fixed.js', set: value => console.log(value) }); url.value = config.public.widgetUrl; useHead({ script: [{ src: url.value }] })`,
  ],
  [
    true,
    `const type = computed({ get: () => 'module', set() {} }); type.value = 'application/json'; useHead({ script: [{ type: type.value, innerHTML: JSON.stringify(data) }] })`,
  ],
  [
    false,
    `const type = computed({ get: () => 'application/json', set() {} }); type.value = 'module'; useHead({ script: [{ type, innerHTML: JSON.stringify(data) }] })`,
  ],
  [
    true,
    `const type = computed({ get: () => options.type, set(value) { updateType(value) } }); type.value = 'application/json'; useHead({ script: [{ type, innerHTML: JSON.stringify(data) }] })`,
  ],
  [
    true,
    `const scripts = [{ src: config.public.widgetUrl }]; scripts.splice(scripts.length, 0, { src: '/fixed.js' }); useHead({ script: scripts })`,
  ],
  [
    true,
    `const scripts = [{ src: '/fixed.js' }]; scripts.splice(0, 1, { src: config.public.widgetUrl }); useHead({ script: scripts })`,
  ],
  [
    false,
    `const scripts = [{ src: config.public.widgetUrl }]; scripts.splice(0, 1, { src: '/fixed.js' }); useHead({ script: scripts })`,
  ],
  [
    true,
    `const scripts = [{ src: config.public.widgetUrl }, { src: '/fixed.js' }]; scripts.fill({ src: '/replacement.js' }, 1); scripts.copyWithin(1, 0); scripts.note = 'ready'; useHead({ script: scripts })`,
  ],
  [
    true,
    `const scripts = [{ src: config.public.widgetUrl }, { src: '/fixed.js' }]; if (enabled) scripts.reverse(); scripts.pop(); useHead({ script: scripts })`,
  ],
  [
    true,
    `const base = [{ src: config.public.widgetUrl }, { src: '/first.js' }]; const scripts = [...base, { src: '/last.js' }]; scripts.shift(); scripts.pop(); scripts.push({ src: config.public.widgetUrl }); useHead({ script: scripts })`,
  ],
  [
    false,
    `const base = [{ src: config.public.widgetUrl }, { src: '/first.js' }]; const scripts = [...base, { src: '/last.js' }]; scripts.shift(); useHead({ script: scripts })`,
  ],
  [
    true,
    `const base = enabled ? [{ src: config.public.widgetUrl }] : []; useHead({ script: [...base] })`,
  ],
  [true, `useHead({ script: [...widgets.map(widget => ({ src: widget.url }))] })`],
  [
    true,
    `const scripts = [...unknownScripts, { src: config.public.widgetUrl }]; scripts.splice(scripts.length, 0, { src: '/fixed.js' }); scripts.pop(); useHead({ script: scripts })`,
  ],
  [
    true,
    `const scripts = [{ src: '/fixed.js' }, { src: config.public.widgetUrl }]; scripts.sort(compare); scripts.push({ src: '/last.js' }); scripts.pop(); useHead({ script: scripts })`,
  ],
  [
    false,
    `const scripts = ['window.ready = true', config.public.widgetSnippet]; scripts.sort((a, b) => a === 'window.ready = true' ? -1 : 1); scripts.pop(); useHead({ script: scripts })`,
  ],
  [
    true,
    `const scripts = [{ src: config.public.widgetUrl }, ...unknownScripts]; scripts.fill({ src: '/fixed.js' }, 1); useHead({ script: scripts })`,
  ],
  [
    false,
    `const url = ref('/fixed.js'); function unused() { url.value = config.public.widgetUrl }; useHead({ script: [{ src: url }] })`,
  ],
  [
    false,
    `const url = ref('/fixed.js'); if (false) url.value = config.public.widgetUrl; useHead({ script: [{ src: url }] })`,
  ],
  [
    true,
    `useHead(() => { const url = ref('/initial.js'); url.value = config.public.widgetUrl; return { script: [{ src: url }] } })`,
  ],
  [
    false,
    `useHead({ script: [{ src: ref('/widget.js') }, { src: computed(() => '/widget.js') }] })`,
  ],
  [true, `useHead({ script: [config.public.widgetSnippet] })`],
  [
    true,
    `const snippet = computed(() => config.public.widgetSnippet); useHead({ script: [snippet] })`,
  ],
  [false, `const snippet = 'window.ready = true'; useHead({ script: [snippet] })`],
  [false, `useHead(wrap({ script: [config.public.widgetSnippet] }))`],
  [false, `useHead({ script: [wrap({ src: config.public.widgetUrl })] })`],
  [
    true,
    `const head = { script: [{ ...{ src: config.public.widgetUrl }, defer: true }] }; useHead({ ...head })`,
  ],
  [false, `useHead({ script: [{ src: config.public.widgetUrl }], ...{ script: [] } })`],
  [
    false,
    `const fixed = { src: '/widget.js' }; useHead({ script: [{ src: config.public.widgetUrl, ...fixed }] })`,
  ],
  [false, `useHead({ script: [{ src: config.public.widgetUrl, ...unknown }] })`],
  [true, `useHead({ script: [{ ...unknown, src: config.public.widgetUrl }] })`],
  [
    true,
    `useHead({ script: [{ type: 'application/json', ...{ type: 'module' }, innerHTML: config.public.widgetSnippet }] })`,
  ],
  [true, `useHead({ script: [{ SRC: config.public.widgetUrl }] })`],
  [false, `useHead({ script: [{ src: config.public.widgetUrl, SRC: '/widget.js' }] })`],
  [true, `useHead({ script: [{ src: config.public.widgetUrl, SRC: undefined }] })`],
  [false, `useHead({ script: [{ src: config.public.widgetUrl, SRC: null }] })`],
  [
    true,
    `useHead({ script: [{ src: config.public.widgetUrl, SRC: config.public.widgets?.enabled && '/fixed.js' }] })`,
  ],
  [
    true,
    `useHead({ script: [{ type: 'module', TYPE: config.public.widgets?.enabled && 'application/json', innerHTML: config.public.widgetSnippet }] })`,
  ],
  [
    false,
    `const enabled = null; useHead({ script: [{ src: config.public.widgetUrl, SRC: enabled && '/fixed.js' }] })`,
  ],
  [
    true,
    `const enabled = undefined; useHead({ script: [{ src: config.public.widgetUrl, SRC: enabled && '/fixed.js' }] })`,
  ],
  [
    false,
    `useHead({ script: [{ src: config.public.widgetUrl, SRC: (config.public.widgets?.enabled && '/fixed.js') ?? '/fallback.js' }] })`,
  ],
  [
    false,
    `const enabled = Boolean(config.public.enabled); useHead({ script: [{ src: config.public.widgetUrl, SRC: enabled && '/fixed.js' }] })`,
  ],
  [
    true,
    `const enabled = Boolean(config.public.enabled); useHead({ script: [{ type: 'application/json', TYPE: enabled && 'application/ld+json', innerHTML: config.public.widgetSnippet }] })`,
  ],
  [
    true,
    `const enabled = Boolean(config.public.enabled); useHead({ script: [{ src: config.public.widgetUrl, SRC: enabled ? undefined : '/fixed.js' }] })`,
  ],
  [true, `useHead({ script: [{ src: config.public.widgetUrl, SRC: undefined && '/fixed.js' }] })`],
  [
    false,
    `useHead({ script: [{ type: 'application/json', TYPE: undefined, innerHTML: config.public.widgetSnippet }] })`,
  ],
  [
    true,
    `useHead({ script: [{ type: 'module', TYPE: computed(() => enabled ? undefined : 'application/json'), innerHTML: config.public.widgetSnippet }] })`,
  ],
  [
    false,
    `useHead({ script: [{ type: 'application/ld+json', TYPE: computed(() => enabled ? undefined : 'application/json'), innerHTML: config.public.widgetSnippet }] })`,
  ],
  [
    false,
    `useHead({ script: [{ src: '/first.js', SRC: '/last.js', ...{ src: config.public.widgetUrl } }] })`,
  ],
  [
    false,
    `const jsonType = 'application/ld+json'; useHead({ script: [{ type: jsonType, innerHTML: JSON.stringify(data) }] })`,
  ],
  [false, "useHead({ script: [{ type: `application/json`, innerHTML: JSON.stringify(data) }] })"],
  [
    false,
    `useHead({ script: [{ type: () => null ?? 'application/json', innerHTML: JSON.stringify(data) }] })`,
  ],
  [
    false,
    `useHead({ script: [{ type: () => (enabled && 'application/json') || 'application/ld+json', innerHTML: JSON.stringify(data) }] })`,
  ],
  [
    true,
    `useHead({ script: [{ type: () => '' ?? 'application/json', innerHTML: config.public.widgetSnippet }] })`,
  ],
  [
    true,
    `useHead({ script: [{ type: () => 'module' || 'application/json', innerHTML: config.public.widgetSnippet }] })`,
  ],
  [
    false,
    `useHead({ script: [{ type: () => 'application/json', innerHTML: JSON.stringify(data) }] })`,
  ],
  [
    true,
    `useHead({ script: [{ type: () => enabled ? 'application/json' : 'module', innerHTML: config.public.widgetSnippet }] })`,
  ],
  [
    true,
    `useHead({ script: [{ type: () => { if (enabled) return 'application/json' }, innerHTML: config.public.widgetSnippet }] })`,
  ],
])("classifies effective script inputs (%s): %s", async (reports, source) => {
  const result = await nuxtProject.run({
    rule: noUnsafeUseHeadScript,
    files: {
      "app/pages/head.vue": `<script setup lang="ts">
      const config = useRuntimeConfig();
      ${source}
    </script>`,
    },
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(reports ? ["NUXT0055"] : []);
});

test.each([
  ["widget.server.ts", "url", "", false],
  ["widget.server.ts", "url.value", "", true],
  ["widget.server.ts", "unref(() => url.value)", "", false],
  ["widget.server.ts", "toValue(() => url.value)", "", true],
  ["widget.server.ts", "url", "if (enabled) return;", true],
  ["widget.ts", "url", "", false],
])("classifies %s with source %s and exit %s", async (file, source, exit, reports) => {
  const result = await nuxtProject.run({
    rule: noUnsafeUseHeadScript,
    files: {
      [`app/plugins/${file}`]: `export default defineNuxtPlugin(() => {
        const config = useRuntimeConfig();
        const url = ref(config.public.widgetUrl);
        useHead({ script: [{ src: ${source} }] });
        ${exit}
        url.value = '/fixed.js';
      });`,
    },
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(reports ? ["NUXT0055"] : []);
});

test.each([
  [
    false,
    `const url = ref(config.public.widgetUrl);
    useHead({ script: [{ src: url }] });
    await 0;
    url.value = '/fixed.js';`,
  ],
  [
    false,
    `const url = ref(config.public.widgetUrl);
    useHead({ script: [{ src: url }] });
    try { await loadWidget() } catch {}
    url.value = '/fixed.js';`,
  ],
  [
    true,
    `const type = ref('application/json');
    const entry = { type, src: '/fixed.js' };
    useHead({ script: [entry] });
    entry.src = config.public.widgetUrl;
    type.value = 'module';`,
  ],
  [
    false,
    `const type = ref('application/json');
    const entry = { type, src: '/fixed.js' };
    useHead({ script: [entry] });
    entry.src = config.public.widgetUrl;
    type.value = 'application/json';`,
  ],
  [
    true,
    `const entry = { src: '/fixed.js' };
    useHead({ script: [entry] });
    entry.src = config.public.widgetUrl;`,
  ],
  [
    true,
    `const url = ref(config.public.widgetUrl);
    useHead({ script: [{ src: url }] });
    showError('startup failed');
    await new Promise(resolve => setTimeout(resolve, 100));
    url.value = '/fixed.js';`,
  ],
  [
    true,
    `const url = ref(config.public.widgetUrl);
    useHead({ script: [{ src: url }] });
    await loadWidget();
    url.value = '/fixed.js';`,
  ],
  [
    false,
    `const type = ref('application/json');
    const entry = shallowReactive({ type, src: config.public.widgetUrl });
    useHead({ script: [entry] });
    entry.src = '/fixed.js';
    type.value = 'module';`,
  ],
  [
    false,
    `const type = ref('application/json');
    const scripts = shallowReactive([{ type, src: config.public.widgetUrl }]);
    useHead({ script: scripts });
    scripts.splice(0, 1, { type, src: '/fixed.js' });
    type.value = 'module';`,
  ],
  [
    true,
    `const type = ref('application/json');
    const entry = shallowReactive({ type, src: '/fixed.js' });
    useHead({ script: [entry] });
    entry.src = config.public.widgetUrl;
    type.value = 'module';`,
  ],
])("reads startup scripts at a consistent render point (%#)", async (reports, body) => {
  const result = await nuxtProject.run({
    rule: noUnsafeUseHeadScript,
    files: {
      "app/plugins/widget.client.ts": `export default defineNuxtPlugin(async () => {
        const config = useRuntimeConfig();
        ${body}
      });`,
    },
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(reports ? ["NUXT0055"] : []);
});

test.each([
  ["widget.server.ts", "client", "ready", "url", true],
  ["widget.server.ts", "all", "ready", "url", true],
  ["widget.client.ts", "server", "ready", "url", false],
  ["widget.server.ts", "client", "startup", "url", false],
  ["widget.server.ts", "all", "startup", "() => url.value", false],
  ["widget.server.ts", "client", "startup", "url.value", true],
  ["widget.server.ts", "client", "object setup", "url", false],
  ["widget.server.ts", "client", "object setup", "unref(url)", true],
])(
  "uses the resolved mode of %s (%s) during %s with %s",
  async (file, mode, phase, source, reports) => {
    const path = `app/plugins/${file}`;
    const body = `
    const config = useRuntimeConfig();
    const url = ref(config.public.widgetUrl);
    useHead({ script: [{ src: ${source} }] });
    await new Promise(resolve => setTimeout(resolve, 100));
    url.value = '/fixed.js';
  `;
    const pluginInput =
      phase === "ready"
        ? `() => { onNuxtReady(async () => { ${body} }); }`
        : phase === "object setup"
          ? `{ async setup() { ${body} } }`
          : `async () => { ${body} }`;
    const result = await runProjectFixture({
      framework: "nuxt",
      rules: [noUnsafeUseHeadScript],
      files: {
        [path]: `import { ref, unref } from 'vue';
      export default defineNuxtPlugin(${pluginInput});`,
        ".nuxt/doctor.manifest.json": JSON.stringify({
          generatedAt: new Date(Date.now() + 10_000).toISOString(),
          appDir: "app",
          autoImportEnabled: true,
          autoImports: [{ name: "onNuxtReady", from: "#app/composables/ready" }],
          appRegistrationIgnore: { patterns: [], layerRoots: ["."], fileHash: null },
          appRegistration: {
            plugins: {
              directories: [{ path: "app/plugins", patterns: ["*.ts"], entries: [file] }],
              files: [],
            },
          },
          resolvedPlugins: [{ file: path, mode }],
        }),
      },
    });
    expect(result.project.nuxt?.manifest?.resolvedPlugins).toEqual([
      { file: expect.stringContaining(path), mode },
    ]);
    expect(result.diagnostics.map(({ code }) => code)).toEqual(reports ? ["NUXT0055"] : []);
  },
);

test.each([
  ["", "onNuxtReady", false],
  ["import { onNuxtReady as ready } from '#app';", "ready", false],
  ["import { onNuxtReady } from '#app/composables/ready';", "onNuxtReady", false],
  ["import { onNuxtReady } from '#app/composables/ready.js';", "onNuxtReady", false],
  ["import { onNuxtReady } from './widget-helper';", "onNuxtReady", true],
])("checks server callback reachability (%#)", async (imports, callee, reports) => {
  const result = await nuxtProject.run({
    rule: noUnsafeUseHeadScript,
    files: {
      "app/plugins/widget.server.ts": `${imports}
        export default defineNuxtPlugin(() => {
          ${callee}(() => useHead({ script: [{ src: useRuntimeConfig().public.widgetUrl }] }));
        });`,
      "app/plugins/widget-helper.ts": "export const onNuxtReady = (fn: () => void) => fn();",
    },
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(reports ? ["NUXT0055"] : []);
});

test("inspects a server callback when a local helper shadows Nuxt's onNuxtReady", async () => {
  const result = await nuxtProject.run({
    rule: noUnsafeUseHeadScript,
    files: {
      "app/plugins/widget.server.ts": `import { onNuxtReady } from '#app';
        export default defineNuxtPlugin(() => {
          const onNuxtReady = (fn: () => void) => fn();
          onNuxtReady(() => useHead({ script: [{ src: useRuntimeConfig().public.widgetUrl }] }));
        });`,
    },
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(["NUXT0055"]);
});

test.each([true, false])("only trusts a current saved plugin mode (%s)", async (current) => {
  const file = "app/runtime/widget.ts";
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [noUnsafeUseHeadScript],
    files: {
      [file]: `import { ref } from 'vue';
      export default defineNuxtPlugin(() => {
        onNuxtReady(async () => {
          const url = ref(useRuntimeConfig().public.widgetUrl);
          useHead({ script: [{ src: url }] });
          await 0;
          url.value = '/fixed.js';
        });
      });`,
      "modules/widget.ts": `export default defineNuxtModule(() => {
        addPlugin({ src: '~/runtime/widget', mode: '${current ? "server" : "client"}' });
      });`,
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: new Date(Date.now() + (current ? 10_000 : -10_000)).toISOString(),
        appDir: "app",
        autoImportEnabled: true,
        autoImports: [{ name: "onNuxtReady", from: "#app/composables/ready" }],
        appRegistrationIgnore: { patterns: [], layerRoots: ["."], fileHash: null },
        appRegistration: { plugins: { directories: [], files: [file] } },
        resolvedPlugins: [{ file, mode: "server" }],
      }),
    },
  });
  expect(result.project.nuxt?.manifest?.resolvedPlugins?.[0]?.mode).toBe(
    current ? "server" : undefined,
  );
  expect(result.diagnostics.map(({ code }) => code)).toEqual(current ? [] : ["NUXT0055"]);
});

test.each([
  "() => ({ script: [{ innerHTML: route.query.script }] })",
  "() => { try { return { script: [{ innerHTML: route.query.script }] } } finally {} }",
  '() => { try { throw new Error("failed") } catch { return { script: [{ innerHTML: route.query.script }] } } }',
  '() => { try { return { title: "Ready" } } finally { return { script: [{ innerHTML: route.query.script }] } } }',
  "() => ({ script: [{ src: route.query.src }] })",
  "function () { return { script: [{ innerHTML: route.query.script }] } }",
  '() => { if (enabled) return { script: [{ innerHTML: route.query.script }] }; return { title: "Ready" } }',
  '() => enabled ? { script: [{ innerHTML: route.query.script }] } : { title: "Ready" }',
  '() => enabled && { title: "Ready" } || { script: [{ innerHTML: route.query.script }] }',
  "() => ({ script: [{ innerHTML: route.query.script }] } as const)",
  "() => { if (enabled) { return { script: [{ innerHTML: route.query.script }] } } }",
  '() => { if (enabled) return { title: "Ready" }; return { script: [{ innerHTML: route.query.script }] } }',
  '() => { for (const item of items) { return { script: [{ innerHTML: route.query.script }] } } return { title: "Ready" } }',
  "() => { while (enabled) { return { script: [{ innerHTML: route.query.script }] } } }",
  "() => { do { return { script: [{ innerHTML: route.query.script }] } } while (enabled) }",
  '() => { switch (mode) { case "ready": return { script: [{ innerHTML: route.query.script }] }; default: return { title: "Ready" } } }',
  "() => { label: { return { script: [{ innerHTML: route.query.script }] } } }",
  "() => { label: { break label } return { script: [{ innerHTML: route.query.script }] } }",
  '() => { try { work(); return { title: "Ready" } } catch { return { script: [{ innerHTML: route.query.script }] } } }',
  "() => enabled && { script: [{ innerHTML: route.query.script }] }",
  '() => { for (const item of items) { return { title: "Ready" } } return { script: [{ innerHTML: route.query.script }] } }',
  "() => ({ script: computed(() => { if (!enabled) return []; return [{ children: route.query.script }] }) })",
  "() => ({ script: ref([{ textContent: route.query.script }]) })",
])("reports executable script entries returned by reactive head getters: %s", async (getter) => {
  const result = await nuxtProject.run({
    rule: noUnsafeUseHeadScript,
    files: { "app/pages/head.vue": `<script setup lang="ts">useHead(${getter})</script>` },
  });
  expect(result.diagnostics).toMatchObject([
    { code: "NUXT0055", suggestion: expect.stringContaining("Use fixed code") },
  ]);
  expect(result.diagnostics[0]?.suggestion).not.toContain("useHeadSafe");
});

test.each([
  '() => ({ script: ref([{ type: "application/ld+json", children: data }]) })',
  '() => ({ script: toValue(() => [{ type: "application/ld+json", children: data }]) })',
  "() => ({ script: buildScripts() })",
  '() => { const leading = "window.ready"; const script = leading + " = true"; return { script: [{ innerHTML: script }] } }',
  '() => ({ title: "Ready" })',
  '() => { try { return { title: "Ready" } } finally {}; return { script: [{ innerHTML: "window.ready = true" }] } }',
  '() => { try { return { script: [{ innerHTML: "window.ready = true" }] } } finally { return { title: "Ready" } } }',
  '() => { try { return { script: [{ innerHTML: "window.ready = true" }] } } finally { throw new Error("failed") } }',
  '() => { try { return { title: "Ready" } } catch { return { title: "Failed" } }; return { script: [{ innerHTML: "window.ready = true" }] } }',
  '() => ({ script: [{ type: "application/ld+json", innerHTML: "{}" }] })',
  '() => ({ script: [{ type: "application/json", innerHTML: "{}" }] })',
  '() => ({ script: [{ type: "importmap", innerHTML: "{}" }] })',
  '() => { const unused = () => ({ script: [{ innerHTML: "window.ready = true" }] }); return { title: "Ready" } }',
  '() => { function unused() { return { script: [{ innerHTML: "window.ready = true" }] } }; return { title: "Ready" } }',
  '() => false ? { script: [{ innerHTML: "window.ready = true" }] } : { title: "Ready" }',
  '() => 0 ? { script: [{ innerHTML: "window.ready = true" }] } : { title: "Ready" }',
  '() => "" ? { script: [{ innerHTML: "window.ready = true" }] } : { title: "Ready" }',
  '() => null ? { script: [{ innerHTML: "window.ready = true" }] } : { title: "Ready" }',
  '() => { if (false) return { script: [{ innerHTML: "window.ready = true" }] }; return { title: "Ready" } }',
  '() => { return { title: "Ready" }; return { script: [{ innerHTML: "window.ready = true" }] } }',
  '() => { throw new Error("stop"); return { script: [{ innerHTML: "window.ready = true" }] } }',
  '() => { if (enabled) return { title: "Ready" }; else return { title: "Done" }; return { script: [{ innerHTML: "window.ready = true" }] } }',
  '() => { if (true) return { title: "Ready" }; return { script: [{ innerHTML: "window.ready = true" }] } }',
  '() => { try { return { title: "Ready" } } catch { return { script: [{ innerHTML: "window.ready = true" }] } } }',
  '() => { if (0) return { script: [{ innerHTML: "code" }] }; return { title: "Ready" } }',
  '() => false && { script: [{ innerHTML: "code" }] }',
  '() => ({ title: "Ready" }) || { script: [{ innerHTML: "code" }] }',
  '() => { while (false) { return { script: [{ innerHTML: "code" }] } } return { title: "Ready" } }',
  '() => { switch (mode) { case "ready": break; return { script: [{ innerHTML: "code" }] } } return { title: "Ready" } }',
])("preserves safe head getters and ignores unreturned nested values: %s", async (getter) => {
  const result = await nuxtProject.run({
    rule: noUnsafeUseHeadScript,
    files: { "app/pages/head.vue": `<script setup lang="ts">useHead(${getter})</script>` },
  });
  expect(result.diagnostics).toEqual([]);
});

test.each([
  [
    "debs-obrien/debbie.codes pages/blog/[slug].vue:140",
    "pages/blog/[slug].vue",
    `<script setup lang="ts">
      useHead({
        script: computed(() => {
          if (!articleJsonLd.value) return []
          return [{
            key: 'article-json-ld',
            type: 'application/ld+json',
            children: JSON.stringify(articleJsonLd.value),
          }]
        }),
      })
    </script>`,
  ],
  [
    "linkcraftstudio/feedlog app/app.vue:93",
    "app/app.vue",
    `<script setup lang="ts">
      useHead(() => ({
        script: themed.value && mode.value === 'system'
          ? [{ key: 'portal-system-theme', innerHTML: "try{document.documentElement.classList.toggle('dark',window.matchMedia('(prefers-color-scheme: dark)').matches)}catch(e){}" }]
          : [],
      }))
    </script>`,
  ],
  [
    "linkcraftstudio/feedlog app/pages/widget/embed.vue:58",
    "app/pages/widget/embed.vue",
    `<script setup lang="ts">
      useHead(() => ({
        script: themeParam.value === 'auto'
          ? [{ key: 'widget-embed-auto-theme', innerHTML: "try{document.documentElement.classList.toggle('dark',window.matchMedia('(prefers-color-scheme: dark)').matches)}catch(e){}" }]
          : [],
      }))
    </script>`,
  ],
  [
    "wolfstar-project/wolfstar.rocks app/app.vue:65",
    "app/app.vue",
    `<script setup lang="ts">
      useHead({
        script: [
          { innerHTML: AUTH_HINT_SCRIPT, key: "auth-hint", tagPosition: "head" },
          { innerHTML: THEME_SHADE_SCRIPT, key: "theme-shade", tagPosition: "head" },
        ],
      })
    </script>`,
  ],
  [
    "debs-obrien/debbie.codes plugins/cloudflare-web-analytics.ts:9",
    "plugins/cloudflare-web-analytics.ts",
    `export default defineNuxtPlugin(() => {
      const config = useRuntimeConfig()
      if (String(config.public.cfWebAnalytics) !== '1') return
      useHead({
        script: [{
          'src': 'https://static.cloudflareinsights.com/beacon.min.js',
          'defer': true,
          'data-cf-beacon': '{"token":"public-token"}',
        }],
      })
    })`,
  ],
])("accepts fixed and JSON-LD head scripts in %s", async (name, file, source) => {
  const files: Record<string, string> = { [file]: source };
  if (name.startsWith("wolfstar-project/")) {
    files["app/utils/auth-hint.ts"] = `const AUTH_HINT_STORAGE_KEY = "wolfstar-auth-hint";
      export const AUTH_HINT_SCRIPT = \`(function(){try{var h=JSON.parse(localStorage.getItem("\${AUTH_HINT_STORAGE_KEY}")||"null");if(h&&typeof h.name==="string"){var r=document.documentElement;r.setAttribute("data-auth","user");r.style.setProperty("--auth-name",JSON.stringify(h.name));}}catch(e){}})();\`;`;
    files["app/utils/theme-shade.ts"] =
      `export const THEME_SHADE_SCRIPT = \`(function(){try{var s=JSON.parse(localStorage.getItem("wolfstar-settings")||"null");if(s&&s.colorMode==="dark"&&s.darkShade==="dark"){document.documentElement.setAttribute("data-shade","dark");}}catch(e){}})();\`;`;
  }
  const result = await nuxtProject.run({ rule: noUnsafeUseHeadScript, files });
  expect(result.diagnostics).toEqual([]);
});
