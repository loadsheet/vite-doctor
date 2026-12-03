import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import {
  preferRouteMethodSuffix,
  preferServerUtils,
  requireVariesForHeaderRead,
} from "../../../src/rule-packs/nitro/index.ts";

// Source shapes the report-diff corpora lack, pinned before the helpers below moved to core/ast.ts.

test.each([
  ["a quoted varies key", "{ 'varies': ['accept-language'] }", []],
  ["a varies list `as const`", "{ varies: ['accept-language'] as const }", []],
  ["a satisfies-wrapped options object", "{ varies: ['accept-language'] } satisfies object", []],
  ["a template-literal header name", "{ varies: [`accept-language`] }", []],
  ["a computed options key", "{ ['varies']: ['accept-language'] }", []],
  ["a spread in the options", "{ ...base }", []],
  ["a numeric options key", "{ 1: true }", []],
  ["a missing varies entry", "{ varies: ['cookie'] }", ["NITRO0029"]],
])("require-varies-for-header-read with %s", async (_label, options, expected) => {
  const result = await runRuleFixture({
    rule: requireVariesForHeaderRead,
    framework: "nuxt",
    files: {
      "server/api/locale.ts": `export default defineCachedEventHandler((event) => getHeader(event, ('accept-language' as string)), ${options})`,
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(expected);
});

test.each([
  ["event.headers.get with a computed `as` key", "event.headers['get' as 'get']('x-tenant')", 1],
  ["event.node.req.headers with a template key", "event.node.req.headers[`x-tenant`]", 1],
  ["event.node.req.headers with an `as` key", "event.node.req.headers['x-tenant' as string]", 1],
  [
    "event.req.headers.get through a wrapped event",
    "(event as any).req.headers.get('x-tenant')",
    1,
  ],
])("require-varies-for-header-read reads %s", async (_label, read, count) => {
  const result = await runRuleFixture({
    rule: requireVariesForHeaderRead,
    framework: "nuxt",
    files: {
      "server/api/tenant.ts": `export default defineCachedEventHandler((event) => ${read}, { maxAge: 60 })`,
    },
  });
  expect(result.diagnostics).toHaveLength(count);
});

test.each([
  ["an object-rest binding", "const { a, ...method } = other", 1],
  ["an array binding with a hole", "const [, method] = other", 1],
  ["a defaulted binding", "const { method = 'GET' } = other", 1],
  ["a catch parameter", "try { run() } catch (method) { log(method) }", 1],
])(
  "prefer-route-method-suffix follows a method alias past %s",
  async (_label, shadow, expected) => {
    const result = await runRuleFixture({
      framework: "nuxt",
      rule: preferRouteMethodSuffix,
      files: {
        "server/api/user.ts": `export default defineEventHandler((event) => {
  const method = event.method === 'POST'
  {
    ${shadow}
    if (method) return 'shadowed'
  }
  return method ? create(event) : list(event)
})`,
      },
    });
    expect(result.diagnostics).toHaveLength(expected);
  },
);

test.each([
  ["object rest", "export const { helper, ...rest } = make()", 1],
  ["array with hole and default", "export const [, helper = 1] = make()", 1],
  ["nested pattern", "export const { a: { helper } } = make()", 1],
  ["declared const", "export declare const helper: () => void", 0],
])("prefer-server-utils sees a runtime export from %s", async (_label, source, count) => {
  const result = await runRuleFixture({
    rule: preferServerUtils,
    framework: "nuxt",
    files: {
      "server/lib/helper.ts": `${source}\n`,
      "server/api/users.ts":
        "import { helper } from '../lib/helper'\nexport default defineEventHandler(() => helper())\n",
    },
  });
  expect(result.diagnostics).toHaveLength(count);
});
