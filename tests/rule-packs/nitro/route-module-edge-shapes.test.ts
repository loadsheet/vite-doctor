import { expect, test } from "vite-plus/test";
import { runProjectFixture, runRuleFixture } from "../../../src/core/testkit.ts";
import {
  noRequestDataInModuleState,
  requireDefaultHandler,
} from "../../../src/rule-packs/nitro/rules/index.ts";

async function defaultHandlerCodes(source: string) {
  const result = await runRuleFixture({
    rule: requireDefaultHandler,
    framework: "nuxt",
    files: { "server/api/item.ts": source },
  });
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

test.each([
  ["parenthesised array", "export default ([1, 2])", ["NITRO0019"]],
  ["array `as const`", "export default [1, 2] as const", ["NITRO0019"]],
  ["object `satisfies`", "export default ({ a: 1 }) satisfies object", ["NITRO0019"]],
  ["non-null template literal", "export default `x`!", ["NITRO0019"]],
  ["`<T>` assertion", "export default <object>{ a: 1 }", ["NITRO0019"]],
  ["computed handler key", "export default { ['handler']: () => 'ok' }", []],
  ["template handler key", "export default { [`handler`]: 1 }", []],
  ["zero-parameter arrow", "export default () => 'ok'", []],
])("require-default-handler reads a default export through %s", async (_, source, expected) => {
  expect(await defaultHandlerCodes(source)).toEqual(expected);
});

async function moduleStateCodes(handler: string) {
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [noRequestDataInModuleState],
    files: { "server/api/state.ts": `let last\nexport default defineEventHandler(${handler})` },
  });
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

test.each([
  ["a plain callback", "(event) => { last = event }", 1],
  ["a `handler` method", "{ handler(event) { last = event } }", 1],
  ["a quoted `handler` key", "{ 'handler': (event) => { last = event } }", 1],
  ["a computed `handler` key", "{ ['handler']: (event) => { last = event } }", 0],
  ["a parenthesised callback", "((event) => { last = event })", 0],
])("no-request-data-in-module-state finds the event of %s", async (_, handler, count) => {
  expect(await moduleStateCodes(handler)).toHaveLength(count);
});
