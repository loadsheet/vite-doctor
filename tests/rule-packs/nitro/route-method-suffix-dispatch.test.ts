import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { preferRouteMethodSuffix } from "../../../src/rule-packs/nitro/rules/prefer-route-method-suffix.ts";

test.each([
  ["server/api/auth/me.ts", "PATCH", "return toMeResponse(user)"],
  [
    "server/api/oauth/clients/index.ts",
    "POST",
    "return prisma.oAuthClient.findMany({ where: { userId } })",
  ],
])("Ark-Aak/cp-oauth %s preserves the earlier GET branch", async (file, method, getResponse) => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: preferRouteMethodSuffix,
    files: {
      [file]: `export default defineEventHandler(async (event) => {
        if (event.method === 'GET') {
          ${getResponse}
        }
        if (event.method !== '${method}') {
          throw createError({ statusCode: 405, message: 'Method not allowed' })
        }
        return mutate(event)
      })`,
    },
  });
  const [, mutation] = result.diagnostics;
  expect(result.diagnostics).toHaveLength(2);
  expect(mutation?.suggestion).toContain(`Move the ${method}-specific branch`);
  expect(mutation?.suggestion).toContain(`.${method.toLowerCase()}.ts`);
});

test.each([
  [
    "preflight header",
    "event.method === 'OPTIONS' && setResponseHeader(event, 'X-Preflight-Policy', 'strict')",
  ],
  [
    "session initializer alongside a method alias",
    "const method = event.method, user = await requireUserSession(event)",
  ],
  ["destructuring initializer", "const { method } = event"],
  ["method read from another object", "const method = getRequest().method"],
])("preserves pre-guard work: %s", async (_label, prefix) => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: preferRouteMethodSuffix,
    files: {
      "server/api/auth/me.ts": `export default defineEventHandler(async (event) => {
        ${prefix}
        if (event.method !== 'PATCH') throw createError({ statusCode: 405 })
        return updateMe(event)
      })`,
    },
  });
  expect(result.diagnostics.map(({ suggestion }) => suggestion)).toEqual([
    "Move the PATCH-specific branch to server/api/auth/me.patch.ts and keep the remaining method behavior in this handler.",
  ]);
});

test("recommends moving the whole route when a leading guard limits every response", async () => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: preferRouteMethodSuffix,
    files: {
      "server/api/auth/me.ts": `export default defineEventHandler((event) => {
        const method = event.method
        if (method !== 'PATCH') throw createError({ statusCode: 405 })
        return updateMe(event)
      })`,
    },
  });
  expect(result.diagnostics.map(({ suggestion }) => suggestion)).toEqual([
    "Move this handler to server/api/auth/me.patch.ts and remove the manual method guard.",
  ]);
});
