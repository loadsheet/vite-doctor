import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { noGuardAfterValidation } from "../../../src/rule-packs/h3/rules/no-guard-after-validation.ts";

const RULE_ID = noGuardAfterValidation.meta.id;

async function diagnose(
  source: string,
  { h3 = "2.0.8", guards }: { h3?: string; guards?: string[] } = {},
) {
  const result = await runProjectFixture({
    framework: "vite",
    dependencies: { h3 },
    files: { "src/server.ts": source },
    rules: [noGuardAfterValidation],
    config: guards ? { rules: { [RULE_ID]: ["warn", { guards }] } } : undefined,
    run: { runtimeTarget: { h3 } },
  });
  return result.diagnostics.filter((diagnostic) => diagnostic.ruleId === RULE_ID);
}

async function diagnoseNitroRoute(source: string) {
  const result = await runProjectFixture({
    framework: "nitro",
    dependencies: { h3: "2.0.8", nitro: "3.0.0" },
    files: { "server/api/inbox.get.ts": source },
    rules: [noGuardAfterValidation],
  });
  return result.diagnostics.filter((diagnostic) => diagnostic.ruleId === RULE_ID);
}

test.each([
  [
    'import { defineValidatedHandler } from "h3"; export default defineValidatedHandler({ validate: { query: Query }, handler: async (event) => { const { user } = await requireUserSession(event); return user } })',
    "validate.query",
  ],
  [
    'import { defineValidatedHandler } from "h3"; export default defineValidatedHandler({ validate: { headers: Headers, body: Body }, async handler(event) { await requireAuth(event); return {} } })',
    "validate.headers",
  ],
  [
    'import { defineEndpoint } from "h3-route-tools"; export default defineEndpoint({ validate: { params: Params }, handler: async (event) => { await requireAuthorization(event, isAdmin); return {} } })',
    "validate.params",
  ],
  [
    'import { defineEndpoint as endpoint } from "h3-route-tools"; export default endpoint({ validate: { params: Params }, get: { handler: async (event) => { await requireAuth(event); return {} } } })',
    "validate.params",
  ],
  [
    'import { defineEndpoint } from "h3-route-tools"; export default defineEndpoint({ get: { validate: { query: Query }, handler: async (event) => { await requireAuth(event); return {} } } })',
    "validate.query",
  ],
])("reports a guard that runs after validation: %s", async (source, part) => {
  const diagnostics = await diagnose(source);
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]).toMatchObject({ code: "H30021", severity: "warn" });
  expect(diagnostics[0]!.diagnostic.why).toContain(part);
  expect(diagnostics[0]!.suggestion ?? diagnostics[0]!.diagnostic.fix).toContain("onRequest(");
});

test("reports a configured app guard", async () => {
  const source =
    'import { defineValidatedHandler } from "h3"; export default defineValidatedHandler({ validate: { query: Query }, handler: async (event) => { await requireAdmin(event); return {} } })';
  expect(await diagnose(source)).toHaveLength(0);
  expect(await diagnose(source, { guards: ["requireAdmin"] })).toHaveLength(1);
});

test("keeps the guard's policy argument and targets the individual method", async () => {
  const [diagnostic] = await diagnose(`import { defineEndpoint } from 'h3-route-tools';
    export default defineEndpoint({
      get: { validate: { params: Params }, async handler(request) { await requireAuthorization(request, isAdmin); return {} } },
      post: { handler: () => ({}) }
    })`);
  expect(diagnostic?.diagnostic.why).toContain("400 by default");
  const fix = diagnostic?.suggestion ?? diagnostic?.diagnostic.fix;
  expect(fix).toContain("get operation");
  expect(fix).toContain(
    "onRequest(async (request) => { await requireAuthorization(request, isAdmin); })",
  );
});

test("treats explicitly empty middleware and schemas as absent", async () => {
  const source = (query: string) => `import { defineValidatedHandler } from 'h3';
    export default defineValidatedHandler({ middleware: [], validate: { query: ${query} },
      async handler(event) { await requireAuth(event); return {} }
    })`;
  expect(await diagnose(source("Query"))).toHaveLength(1);
  expect(await diagnose(source("undefined"))).toHaveLength(0);
});

test("reports auto-imported definers in a Nitro route", async () => {
  expect(
    await diagnoseNitroRoute(
      "export default defineValidatedHandler({ validate: { query: Query }, handler: async (event) => { await requireUserSession(event); return [] } })",
    ),
  ).toHaveLength(1);
  expect(
    await diagnoseNitroRoute(
      "export default defineEndpoint({ validate: { query: Query }, handler: async (event) => { await requireUserSession(event); return [] } })",
    ),
  ).toHaveLength(1);
});

test.each([
  'import { defineValidatedHandler, onRequest } from "h3"; export default defineValidatedHandler({ middleware: [onRequest(requireUserSession)], validate: { query: Query }, handler: async (event) => { await requireUserSession(event); return {} } })',
  'import { defineValidatedHandler } from "h3"; export default defineValidatedHandler({ validate: { body: Body }, handler: async (event) => { await requireAuth(event); return event.req.json() } })',
  'import { defineValidatedHandler } from "h3"; export default defineValidatedHandler({ validate: { params: Params }, handler: async (event) => { await requireAuth(event); return {} } })',
  'import { defineValidatedHandler } from "h3"; export default defineValidatedHandler({ validate: { query: Query }, handler: async (event) => { const flags = readFlags(); await requireAuth(event); return flags } })',
  'import { defineValidatedHandler } from "h3"; export default defineValidatedHandler({ validate: { query: Query }, handler: async (event) => { if (event.context.preview) await requireAuth(event); return {} } })',
  'import { defineValidatedHandler } from "h3"; export default defineValidatedHandler({ ...shared, validate: { query: Query }, handler: async (event) => { await requireAuth(event); return {} } })',
  'import { defineHandler } from "h3"; export default defineHandler({ handler: async (event) => { await requireAuth(event); return {} } })',
  'import { defineEndpoint } from "h3-route-tools"; export default defineEndpoint({ middleware: [signedIn], validate: { params: Params }, get: { handler: async (event) => { await requireAuth(event); return {} } } })',
  'import { defineEndpoint } from "h3-route-tools"; export default defineEndpoint({ get: { middleware: [signedIn], validate: { query: Query }, handler: async (event) => { await requireAuth(event); return {} } } })',
  'import { defineEndpoint } from "./endpoints"; export default defineEndpoint({ validate: { query: Query }, handler: async (event) => { await requireAuth(event); return {} } })',
  "function defineValidatedHandler(options) { return options } export default defineValidatedHandler({ validate: { query: Query }, handler: async (event) => { await requireAuth(event); return {} } })",
])("does not report: %s", async (source) => {
  expect(await diagnose(source)).toEqual([]);
});

test("does not run on H3 v1", async () => {
  expect(
    await diagnose(
      'import { defineValidatedHandler } from "h3"; export default defineValidatedHandler({ validate: { query: Query }, handler: async (event) => { await requireAuth(event); return {} } })',
      { h3: "1.15.11" },
    ),
  ).toEqual([]);
});
