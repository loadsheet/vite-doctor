import { runInNewContext } from "node:vm";
import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../../src/core/testkit.js";
import {
  noCrossRealmBuiltinInstanceof,
  noCrossRealmPrototypeIdentity,
  noCrossRealmWebInstanceof,
} from "../../../src/rule-packs/typescript/index.js";

const app = createProjectFixture({
  framework: "vite",
  files: {
    "tsconfig.json": "{}",
    "package.json": JSON.stringify({
      name: "app",
      private: true,
      main: "./dist/index.js",
      dependencies: { vite: "^8.0.0" },
    }),
  },
});
const library = createProjectFixture({
  framework: "vite",
  files: {
    "tsconfig.json": "{}",
    "package.json": JSON.stringify({
      name: "library",
      type: "module",
      exports: "./dist/index.mjs",
      dependencies: { vite: "^8.0.0" },
    }),
  },
});
afterAll(() => Promise.all([app.dispose(), library.dispose()]));

const rules = {
  TS0013: noCrossRealmWebInstanceof,
  TS0014: noCrossRealmPrototypeIdentity,
  TS0016: noCrossRealmBuiltinInstanceof,
};

async function findings(project: typeof app, path: string, source: string) {
  const found: { code: string; line?: number; message: string; fix: string }[] = [];
  for (const [code, rule] of Object.entries(rules)) {
    const result = await project.run({ rule, files: { [path]: source } });
    for (const item of result.diagnostics)
      found.push({
        code,
        line: item.range?.line,
        message: item.message,
        fix: JSON.stringify(item),
      });
  }
  return found;
}

test.each([
  [
    "a fetch the component started (coollabsio/coolify-docs src/components/data/sponsors-list.tsx:94)",
    "src/components/data/sponsors-list.tsx",
    `export function loadSponsors(setData: (value: unknown) => void, setError: (message: string) => void) {
  const controller = new AbortController();
  fetch('https://example.com/sponsors.json', { signal: controller.signal })
    .then((response) => {
      if (!response.ok) throw new Error(\`Failed to fetch sponsors: \${response.status}\`);
      return response.json();
    })
    .then(setData)
    .catch((fetchError: unknown) => {
      if (fetchError instanceof DOMException && fetchError.name === 'AbortError') return;
      setError(fetchError instanceof Error ? fetchError.message : 'Failed to fetch sponsors');
    });
  return () => controller.abort();
}`,
  ],
  [
    "a Nitro error handler (alexanderop/second-brain-nuxt server/utils/handleApiError.ts:15)",
    "server/utils/handleApiError.ts",
    `declare function isH3Error(error: unknown): boolean
declare function createError(input: { statusCode: number; message: string }): Error
export function handleApiError(error: unknown): never {
  if (isH3Error(error)) throw error;
  const message = error instanceof Error ? error.message : "Internal server error";
  throw createError({ statusCode: 500, message });
}`,
  ],
  [
    "an error toast composable (vercel-labs/knowledge-agent-template apps/app/app/composables/useErrorToast.ts:12)",
    "app/composables/useErrorToast.ts",
    `function extractMessage(error: unknown): string {
  if (error && typeof error === 'object') {
    const e = error as Record<string, any>
    if (e.data?.message) return e.data.message
    if (e.message) return e.message
  }
  if (error instanceof Error) return error.message
  return ''
}
export function showError(error: unknown, fallback = 'Something went wrong') {
  return extractMessage(error) || fallback
}`,
  ],
  [
    "a parser error in a page component (nuxt/nuxt.com app/components/templates/TemplatesLivePreview.vue:134)",
    "app/components/templates/TemplatesLivePreview.vue",
    `<script setup lang="ts">
const frameEls = new Map<string, HTMLIFrameElement>()
function navigate(id: string, path: string, url: string) {
  frameEls.get(id)?.contentWindow?.postMessage({ source: 'nuxt.com', type: 'navigate', value: path }, new URL(url).origin)
}
function onMessage(event: MessageEvent, id: string) {
  return frameEls.get(id)?.contentWindow === event.source
}
function visitorMessage(err: any, fallback: string) {
  return err instanceof SyntaxError ? fallback : err?.message || fallback
}
defineExpose({ navigate, onMessage, visitorMessage })
</script>`,
  ],
  [
    "a plain object check in app code",
    "app/utils/isPlainObject.ts",
    `export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}`,
  ],
])("does not report app code, which runs in one realm: %s", async (_name, path, source) => {
  expect(await findings(app, path, source)).toEqual([]);
});

test("does not report a library's playground page (sfxcode/nuxt-ui-formkit playground/app/pages/e2e/value-fidelity.vue:16)", async () => {
  expect(
    await findings(
      library,
      "playground/app/pages/e2e/value-fidelity.vue",
      `<script setup lang="ts">
function serialise(value: unknown): unknown {
  if (typeof File !== 'undefined' && value instanceof File)
    return \`File:\${value.name}\`
  if (Array.isArray(value))
    return value.map(serialise)
  return value
}
defineExpose({ serialise })
</script>`,
    ),
  ).toEqual([]);
});

test("reports the shipped source of a published library (sfxcode/nuxt-ui-formkit src/runtime/utils/formValue.ts:30)", async () => {
  const found = await findings(
    library,
    "src/runtime/utils/formValue.ts",
    `export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null)
    return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
export function instant(value: unknown): number | undefined {
  if (value instanceof Date)
    return value.getTime()
  return undefined
}`,
  );
  expect(found.map(({ code, line }) => [code, line])).toEqual([
    ["TS0014", 5],
    ["TS0016", 8],
  ]);
  expect(found[0]!.message).not.toMatch(/Vite module runner/);
  expect(found[1]!.fix).toContain("Date.prototype.getTime.call(value)");
  expect(found[1]!.fix).not.toContain("Object.prototype.toString.call(value) === '[object Date]'");
});

test("reports app code that opens another realm", async () => {
  const found = await findings(
    app,
    "src/sandbox.ts",
    `import vm from 'node:vm'
export const evaluate = (code: string): unknown => vm.runInNewContext(code)
export const failed = (value: unknown) => value instanceof Error`,
  );
  expect(found.map(({ code, line }) => [code, line])).toEqual([["TS0016", 3]]);
});

test("a second fetch implementation brings other web classes but not other built-ins", async () => {
  const found = await findings(
    app,
    "src/proxy.ts",
    `import { Miniflare } from 'miniflare'
export const mf = new Miniflare({ script: '' })
export const isResponse = (value: unknown) => value instanceof Response
export const isDate = (value: unknown) => value instanceof Date`,
  );
  expect(found.map(({ code, line }) => [code, line])).toEqual([["TS0013", 3]]);
});

test("second fetch implementations affect only web class identity checks", async () => {
  const found = await findings(
    app,
    "src/response.ts",
    `import { Response as UndiciResponse } from 'undici'
export const isResponse = (value: unknown) => value instanceof Response
export const matchPrototype = (value: unknown) => Object.getPrototypeOf(value) === Response.prototype
export const matchConstructor = (value: any) => value.constructor === Response
export const matchDate = (value: unknown) => Object.getPrototypeOf(value) === Date.prototype
export const isDate = (value: unknown) => value instanceof Date
matchPrototype(new UndiciResponse('ok'))`,
  );
  expect(found.map(({ code, line }) => [code, line])).toEqual([
    ["TS0013", 2],
    ["TS0014", 3],
    ["TS0014", 4],
  ]);
  expect(found[1]!.message).toContain("another implementation");
});

test.each([
  "import type { Context } from 'node:vm'",
  "import { type Context } from 'node:vm'",
  "import type vm = require('node:vm')",
  "export type Context = import('node:vm').Context",
  "import { type Response as UndiciResponse } from 'undici'",
  "export const count = (animation: { frames: unknown[] }) => animation.frames.length",
  "export type Realm = ShadowRealm",
  "export const lookUp = (require: (name: string) => unknown) => require('node:vm')",
  "export const create = (ShadowRealm: new () => object) => new ShadowRealm()",
  "export const open = (window: { open(): void }) => window.open()",
  "export const send = (frame: HTMLIFrameElement) => frame.contentWindow?.postMessage('ping', '*')",
  "export const same = (frame: HTMLIFrameElement, event: MessageEvent) => frame.contentWindow === event.source",
])("does not infer runtime reachability from %s", async (source) => {
  expect(
    await findings(
      app,
      "src/evidence.ts",
      `${source}
export const isDate = (value: unknown) => value instanceof Date
export const isResponse = (value: unknown) => value instanceof Response
export const matchPrototype = (value: unknown) => Object.getPrototypeOf(value) === Response.prototype`,
    ),
  ).toEqual([]);
});

test("the RegExp fix excludes the prototype without rejecting foreign instances", async () => {
  const [diagnostic] = await findings(
    library,
    "src/regexp.ts",
    "export const isRegExp = (value: unknown) => value instanceof RegExp",
  );
  expect(diagnostic?.fix).toContain(
    "typeof Object.getOwnPropertyDescriptor(RegExp.prototype, 'global')!.get!.call(value) === 'boolean'",
  );
  const isRegExp = (value: unknown) => {
    try {
      return (
        typeof Object.getOwnPropertyDescriptor(RegExp.prototype, "global")!.get!.call(value) ===
        "boolean"
      );
    } catch {
      return false;
    }
  };
  expect(isRegExp(RegExp.prototype)).toBe(false);
  expect(isRegExp({ [Symbol.toStringTag]: "RegExp" })).toBe(false);
  expect(isRegExp(/local/)).toBe(true);
  expect(isRegExp(runInNewContext("/foreign/g"))).toBe(true);
});

test.each([
  "export const state = (frame: HTMLIFrameElement) => frame.contentWindow?.history.state",
  "export const state = document.createElement('iframe').contentDocument",
  "export const state = window.frames[0]?.history.state",
  "export const state = window.opener?.history.state",
  "export const popup = window.open('/preview')",
  "export const realm = new ShadowRealm()",
  "export const vm = import('node:vm')",
  "export const vm = require('node:vm')",
])("accepts runtime realm evidence from %s", async (source) => {
  const found = await findings(
    app,
    "src/frame.ts",
    `${source}
export const isDate = (value: unknown) => value instanceof Date`,
  );
  expect(found.map(({ code, line }) => [code, line])).toEqual([["TS0016", 2]]);
});
