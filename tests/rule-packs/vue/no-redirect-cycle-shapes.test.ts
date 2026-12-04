import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noRedirectCycle } from "../../../src/rule-packs/vue/rules/vue/no-redirect-cycle.ts";

const IMPORT = "import { createRouter } from 'vue-router'";
const TEMPLATE_WITH_EXPRESSION = "path: `/a${x}`, redirect: '/b'";
const cycle = (a: string, b: string) => `[{ ${a} }, { ${b} }]`;

async function count(source: string) {
  const result = await runRuleFixture({
    rule: noRedirectCycle,
    files: { "src/router.ts": source },
  });
  return result.diagnostics.length;
}

test.each([
  [
    `${IMPORT}; createRouter({ routes: ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")} })`,
    1,
  ],
  [
    `${IMPORT}; createRouter({ routes: ${cycle("'path': '/a', 'redirect': '/b'", "path: '/b', redirect: '/a'")} })`,
    1,
  ],
  [
    `${IMPORT}; createRouter({ routes: ${cycle("['path']: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")} })`,
    1,
  ],
  [
    `${IMPORT}; createRouter({ routes: ${cycle("path: `/a`, redirect: `/b`", "path: '/b', redirect: '/a'")} })`,
    1,
  ],
  [
    `${IMPORT}; createRouter({ routes: ${cycle(TEMPLATE_WITH_EXPRESSION, "path: '/b', redirect: '/a'")} })`,
    0,
  ],
  [
    `${IMPORT}; createRouter({ routes: ${cycle("path: '/a', redirect: ('/b' as const)", "path: '/b', redirect: ('/a' satisfies string)")} })`,
    1,
  ],
  [
    `${IMPORT}; createRouter({ routes: ${cycle("path: '/a', redirect: { name: 'b' }", "path: '/b', name: 'b', redirect: { path: '/a' }")} })`,
    1,
  ],
  [
    `${IMPORT}; createRouter({ routes: ${cycle("path: '/a', redirect: { name: 'b', path: '/b' }", "path: '/b', name: 'b', redirect: '/a'")} })`,
    0,
  ],
  [
    `${IMPORT}; createRouter({ routes: ${cycle("path: '/a', redirect: { name: x }", "path: '/b', name: 'b', redirect: '/a'")} })`,
    0,
  ],
  [
    `${IMPORT}; createRouter({ routes: ${cycle("path: '/a', name: x, redirect: '/b'", "path: '/b', redirect: '/a'")} })`,
    0,
  ],
  [
    `${IMPORT}; createRouter({ routes: ${cycle("path: '/a', ...rest, redirect: '/b'", "path: '/b', redirect: '/a'")} })`,
    0,
  ],
  [
    `${IMPORT}; createRouter({ routes: [{ path: '/a', redirect: '/b' }, ...more, { path: '/b', redirect: '/a' }] })`,
    0,
  ],
  [
    `${IMPORT}; createRouter({ routes: [{ path: '/a', redirect: '/b' }, , { path: '/b', redirect: '/a' }] })`,
    0,
  ],
  [
    `${IMPORT}; createRouter(({ routes: ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")} } as any))`,
    1,
  ],
  [`${IMPORT}; createRouter()`, 0],
  [
    `${IMPORT}; createRouter({ routes: [], routes: ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")} })`,
    1,
  ],
  [
    `${IMPORT}; createRouter({ routes: ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")}, ...opts })`,
    0,
  ],
  [
    `${IMPORT}; createRouter({ ...opts, routes: ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")} })`,
    1,
  ],
  [
    `${IMPORT}; createRouter({ routes: ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")}, ['routes']: [] })`,
    0,
  ],
  [
    `import { createRouter as make } from 'vue-router'; make({ routes: ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")} })`,
    1,
  ],
  [
    `import { 'createRouter' as make } from 'vue-router'; make({ routes: ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")} })`,
    1,
  ],
  [
    `import type { createRouter } from 'vue-router'; createRouter({ routes: ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")} })`,
    1,
  ],
  [
    `import { createRouter } from 'other'; createRouter({ routes: ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")} })`,
    0,
  ],
  [
    `${IMPORT}; const routes = ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")}; createRouter({ routes })`,
    1,
  ],
  [
    `${IMPORT}; const routes = (${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")} as const); createRouter({ routes: routes as any })`,
    1,
  ],
  [
    `${IMPORT}; const routes = ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")}; log(routes); createRouter({ routes })`,
    0,
  ],
  [
    `${IMPORT}; let routes = ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")}; createRouter({ routes })`,
    0,
  ],
  [
    `${IMPORT}; const routes = ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")}; function f() { const routes = []; } createRouter({ routes })`,
    0,
  ],
  [
    `${IMPORT}; const routes = ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")}; function f() { const routes = []; } function g() { const routes = []; } createRouter({ routes })`,
    0,
  ],
  [
    `${IMPORT}; const o = { routes: ${cycle("path: '/a', redirect: '/b'", "path: '/b', redirect: '/a'")} }; createRouter(o)`,
    0,
  ],
  [
    `${IMPORT}; createRouter({ routes: [{ path: '/p', children: [{ path: 'a', redirect: '/p/b' }, { path: 'b', redirect: '/p/a' }] }] })`,
    1,
  ],
  [
    `${IMPORT}; createRouter({ routes: [{ path: '/p', children: [{ path: 'a', redirect: '/p/b' }, { path: 'b', redirect: '/p/a' }], alias: '/q' }] })`,
    0,
  ],
  [`${IMPORT}; createRouter({ routes: [{ path: '/p', children: other }] })`, 0],
])("redirect cycle shape %#: %s", async (source, expected) => {
  expect(await count(source)).toBe(expected);
});
