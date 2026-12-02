import { describe, expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { noRouteMiddlewareApiSecurity } from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

const RULE_ID = "nuxt/middleware/no-route-middleware-api-security";
const H3_V2 = { h3: "2.0.0", nitro: "3.0.0", nuxt: "5.0.0" };
const NUXT_SERVER_WITH_H3_V1 = { h3: "1.15.11", nitro: "3.0.0", nuxt: "4.7.0" };
const middleware = {
  "app/middleware/auth.ts": "export default defineNuxtRouteMiddleware(() => navigateTo('/login'))",
};

// Drop's identity utils: guards that throw h3 v2 HTTPErrors with 401 and 403.
const identity = `import { type H3Event, HTTPError } from "h3"
export async function identify(event: H3Event) { return event.context.user ?? null }
export async function requireIdentity(event: H3Event) {
  const who = await identify(event)
  if (who) return who
  event.res.headers.set("WWW-Authenticate", 'Bearer realm="drop"')
  throw new HTTPError({ status: 401, statusText: "Sign in." })
}
export async function requireAdmin(event: H3Event) {
  const who = await requireIdentity(event)
  if (who.role !== "admin") throw new HTTPError({ status: 403, statusText: "Admins only." })
  return who
}`;

async function reported(
  files: Record<string, string>,
  options: { dependencies?: Record<string, string>; guards?: string[] } = {},
) {
  const result = await runProjectFixture({
    framework: "nuxt",
    dependencies: options.dependencies ?? H3_V2,
    rules: [noRouteMiddlewareApiSecurity],
    config: options.guards
      ? { rules: { [RULE_ID]: ["warn", { guards: options.guards }] } }
      : undefined,
    files: { ...middleware, ...files },
  });
  return result.diagnostics
    .filter((diagnostic) => diagnostic.ruleId === RULE_ID)
    .map((diagnostic) => diagnostic.file?.replace(/^.*?(?=server\/)/, ""));
}

describe("H3 v2 and Nitro 3 handler factories", () => {
  test.each([
    "export default defineHandler(async (event) => { await requireUserSession(event); return {} })",
    "import { defineHandler } from 'h3'; export default defineHandler(async (event) => { const { user } = await requireUserSession(event); return user })",
    "import { defineHandler as handle } from 'h3'; export default handle(async (event) => { await requireUserSession(event); return {} })",
    "import { defineHandler as handle } from '#imports'; export default handle(async (event) => { await requireUserSession(event); return {} })",
    "export default defineHandler({ handler: async (event) => { await requireUserSession(event); return {} } })",
    "export default defineValidatedHandler({ validate: { body: Schema }, async handler(event) { await requireUserSession(event); return {} } })",
    "export default defineValidatedHandler({ validate: { body: Schema }, handler: async (event) => { await requireUserSession(event); return {} } })",
    "export default defineCachedHandler(async (event) => { await requireUserSession(event); return {} }, { maxAge: 60 })",
  ])("accepts a guarded handler: %s", async (handler) => {
    expect(await reported({ "server/api/admin/index.get.ts": handler })).toEqual([]);
  });

  test("does not trust defineHandler when the resolved H3 is v1", async () => {
    expect(
      await reported(
        {
          "server/api/admin/index.get.ts":
            "export default defineHandler(async (event) => { await requireUserSession(event); return {} })",
        },
        { dependencies: { h3: "1.15.0", nitropack: "2.12.0", nuxt: "4.0.0" } },
      ),
    ).toEqual(["server/api/admin/index.get.ts"]);
  });

  test("trusts nuxt/server defineHandler even when the resolved H3 is v1", async () => {
    expect(
      await reported(
        {
          "server/api/auth/discord/linked.get.ts": `import { defineHandler, sendRedirect } from 'nuxt/server'
export default defineHandler(async (event) => {
  const { user } = await requireUserSession(event)
  return sendRedirect(event, '/nuxters?discord=linked')
})`,
        },
        { dependencies: NUXT_SERVER_WITH_H3_V1 },
      ),
    ).toEqual([]);
  });

  test("does not trust a project defineHandler imported from #imports on H3 v1", async () => {
    expect(
      await reported(
        {
          "server/api/admin/index.get.ts": `import { defineHandler as handle } from '#imports'
export default handle(async (event) => { await requireUserSession(event); return {} })`,
          "server/utils/define-handler.ts":
            "export function defineHandler(_callback) { return () => ({}) }",
        },
        { dependencies: { h3: "1.15.11", nitropack: "2.14.0", nuxt: "4.0.0" } },
      ),
    ).toEqual(["server/api/admin/index.get.ts"]);
  });

  test("still reports an unguarded defineHandler imported from nuxt/server", async () => {
    expect(
      await reported(
        {
          "server/api/admin/index.get.ts":
            "import { defineHandler } from 'nuxt/server'; export default defineHandler(async () => ({}))",
        },
        { dependencies: NUXT_SERVER_WITH_H3_V1 },
      ),
    ).toEqual(["server/api/admin/index.get.ts"]);
  });

  test("still reports an unguarded defineValidatedHandler", async () => {
    expect(
      await reported({
        "server/api/admin/index.post.ts":
          "export default defineValidatedHandler({ validate: { body: Schema }, async handler(event) { return event.req.json() } })",
      }),
    ).toEqual(["server/api/admin/index.post.ts"]);
  });
});

describe("guards in route middleware", () => {
  const signedIn = `export const signedIn = onRequest(async (event) => {
  await requireUserSession(event)
})`;

  const file = "server/api/admin/index.get.ts";
  const denial = `async (event) => {
    const { user } = await getUserSession(event)
    if (!user) return new Response(null, { status: 401 })
  }`;
  const syncGuard = `onRequest((event) => {
    if (!event.context.user) throw createError({ statusCode: 401 })
  })`;

  test.each(["defineEventHandler", "eventHandler"])(
    "does not count middleware on H3 v1 %s",
    async (factory) => {
      expect(
        await reported(
          {
            [file]: `import { ${factory} as handle } from 'h3'; export default handle({ middleware: [requireUserSession], handler: () => ({}) })`,
          },
          { dependencies: { h3: "1.15.11", nitropack: "2.14.0", nuxt: "4.0.0" } },
        ),
      ).toEqual([file]);
    },
  );

  test.each([
    `import { defineEventHandler as handle } from 'h3'; export default handle({ middleware: [requireUserSession], handler: () => ({}) })`,
    `export default defineHandler({ middleware: [${denial}], handler: () => ({}) })`,
    `export default defineHandler({ ...options, middleware: [requireUserSession], handler: () => ({}) })`,
    `import { check } from '../../utils/session'; export default defineHandler((event) => check(event))`,
    `import { check as signedIn } from '#imports'; export default defineHandler({ middleware: [signedIn], handler: () => ({}) })`,
  ])("recognizes effective guards: %s", async (source) => {
    expect(
      await reported({
        [file]: source,
        "server/utils/session.ts": `export const check = ${syncGuard}`,
      }),
    ).toEqual([]);
  });

  test.each([
    `export default defineCachedHandler({ middleware: [requireUserSession], handler: () => ({}) })`,
    `import { defineHandler } from './shim'; export default defineHandler({ middleware: [requireUserSession], handler: () => ({}) })`,
    `export default defineHandler({ middleware: [onRequest(${denial})], handler: () => ({}) })`,
    `const deny = ${denial}; export default defineHandler({ middleware: [onRequest(deny)], handler: () => ({}) })`,
    `export default defineHandler({ middleware: [onRequest(async (event) => { const { user } = await getUserSession(event); if (!user) return forbiddenResponse })], handler: () => ({}) })`,
    `export default defineHandler({ middleware: [wrappedDenial], handler: () => ({}) })`,
    `import { check } from '../../utils/session'; export default defineHandler((event) => { check(event); return {} })`,
    `export default defineHandler({ middleware: [requireUserSession], ...options, handler: () => ({}) })`,
    `export default defineHandler({ middleware: [requireUserSession], [key]: [], handler: () => ({}) })`,
    `export default defineHandler({ middleware: [requireUserSession], middleware: [], handler: () => ({}) })`,
    `export default defineEndpoint({ get: { middleware: [requireUserSession], handler: () => ({}) }, ...operations })`,
    `const requireAuth = () => {}; export default defineHandler({ middleware: [requireAuth], handler: () => ({}) })`,
    `import { log as requireAuth } from 'audit'; export default defineHandler({ middleware: [requireAuth], handler: () => ({}) })`,
    `export default defineEndpoint({ get: { handler: requireAuth }, delete: { middleware: [requireUserSession], handler: () => ({}) } })`,
  ])("does not suppress the diagnostic without effective guard evidence: %s", async (source) => {
    expect(
      await reported({
        [file]: source,
        "server/utils/session.ts": `export const check = ${syncGuard}; export const wrappedDenial = onRequest(${denial}); export const requireAuth = () => {}`,
      }),
    ).toEqual([file]);
  });

  test.each([
    "export default defineValidatedHandler({ middleware: [signedIn], validate: { query: Query }, handler: async (event) => ({}) })",
    "export default defineValidatedHandler({ middleware: [requireAdmin], validate: { query: Query }, handler: async (event) => ({}) })",
    "export default defineValidatedHandler({ middleware: [onRequest(requireUserSession)], validate: { params: Params }, handler: async () => ({}) })",
    "export default defineHandler({ middleware: [async (event) => { await requireUserSession(event) }], handler: async () => ({}) })",
    "export default defineHandler({ middleware: [onRequest(async (event) => { await requireUserSession(event); return; })], handler: async () => ({}) })",
    "import { onRequest } from 'h3'; const adminsOnly = onRequest(requireAdmin); export default defineHandler({ middleware: [adminsOnly], handler: async () => ({}) })",
    "import { authMiddleware } from '@vite-hub/auth/server'; export default defineValidatedHandler({ middleware: [authMiddleware()], validate: { query: Query }, handler: async () => ({}) })",
    "export default defineValidatedHandler({ middleware: [authMiddleware(({ user }) => user.role === 'admin')], validate: { query: Query }, handler: async () => ({}) })",
    "const guests = authMiddleware(); export default defineHandler({ middleware: [guests], handler: async () => ({}) })",
    "import { defineEndpoint } from 'h3-route-tools'; export default defineEndpoint({ middleware: [signedIn], validate: { query: Query }, handler: async () => ({}) })",
    "export default defineEndpoint({ validate: { query: Query }, handler: async (event) => { await requireUserSession(event); return {} } })",
    "export default defineEndpoint({ validate: { params: Params }, get: { middleware: [signedIn], handler: () => ({}) }, delete: { handler: async (event) => { await requireAdmin(event); return {} } } })",
  ])("accepts a route guarded by its middleware: %s", async (handler) => {
    expect(
      await reported({
        "server/utils/identity.ts": identity,
        "server/utils/session.ts": signedIn,
        "server/api/admin/index.get.ts": handler,
      }),
    ).toEqual([]);
  });

  test.each([
    "export default defineValidatedHandler({ middleware: [logRequest], validate: { query: Query }, handler: async () => ({}) })",
    "export default defineHandler({ middleware: [onRequest(() => {})], handler: async () => ({}) })",
    "export default defineHandler({ middleware: [onRequest(async (event) => { if (event.method === 'HEAD') return; await requireUserSession(event); })], handler: async () => ({}) })",
    "function authMiddleware() { return () => {} }; export default defineHandler({ middleware: [authMiddleware()], handler: async () => ({}) })",
    "import { authMiddleware } from '~~/server/lib/log'; export default defineHandler({ middleware: [authMiddleware()], handler: async () => ({}) })",
    "export default defineEndpoint({ get: { middleware: [signedIn], handler: () => ({}) }, delete: { handler: () => ({}) } })",
    "function defineEndpoint(options) { return () => ({}) }; export default defineEndpoint({ handler: async (event) => { await requireUserSession(event); return {} } })",
  ])("still reports a route whose middleware does not guard it: %s", async (handler) => {
    expect(
      await reported({
        "server/utils/session.ts": signedIn,
        "server/utils/log.ts": "export function logRequest(event) { console.log(event.path) }",
        "server/api/admin/index.get.ts": handler,
      }),
    ).toEqual(["server/api/admin/index.get.ts"]);
  });

  test("does not trust authMiddleware when a server util defines it", async () => {
    expect(
      await reported({
        "server/utils/audit.ts": "export function authMiddleware() { return () => {} }",
        "server/api/admin/index.get.ts":
          "export default defineHandler({ middleware: [authMiddleware()], handler: async () => ({}) })",
      }),
    ).toEqual(["server/api/admin/index.get.ts"]);
  });
});

describe("app guards proven by their implementation", () => {
  test.each([
    `import { requireAdmin } from "../../../utils/identity"
export default defineHandler(async (event) => {
  await requireAdmin(event)
  return []
})`,
    `import { defineValidatedHandler } from "h3"
import { requireAdmin } from "../../../utils/identity"
export default defineValidatedHandler({
  validate: { body: Schema },
  async handler(event) {
    const who = await requireAdmin(event)
    return { by: who.userId }
  },
})`,
    `import { requireIdentity } from "~~/server/utils/identity"
export default defineHandler(async (event) => {
  const who = await requireIdentity(event)
  return who
})`,
    `export default defineHandler(async (event) => {
  await requireAdmin(event)
  return []
})`,
  ])("accepts an awaited guard that throws 401 or 403: %s", async (handler) => {
    expect(
      await reported({
        "server/utils/identity.ts": identity,
        "server/api/admin/reports/index.get.ts": handler,
      }),
    ).toEqual([]);
  });

  test("follows guards re-exported from another module", async () => {
    expect(
      await reported({
        "server/utils/identity.ts": identity,
        "server/utils/guards.ts": 'export { requireAdmin as adminOnly } from "./identity"',
        "server/api/admin/index.get.ts": `import { adminOnly } from "../../utils/guards"
export default defineHandler(async (event) => { await adminOnly(event); return [] })`,
      }),
    ).toEqual([]);
  });

  test("accepts a synchronous guard without await", async () => {
    expect(
      await reported({
        "server/utils/token.ts": `export function requireToken(event) {
  if (event.req.headers.get("authorization") !== "Bearer secret") throw createError({ statusCode: 401 })
  return true
}`,
        "server/api/admin/index.get.ts":
          "export default defineHandler((event) => { requireToken(event); return [] })",
      }),
    ).toEqual([]);
  });

  test.each([
    "const expected = useRuntimeConfig(event).adminSecret",
    "const { adminSecret: expected } = useRuntimeConfig(event)",
    "const config = useRuntimeConfig(event); const expected = config.adminSecret",
  ])("accepts a fail-closed runtime config credential check: %s", async (declaration) => {
    expect(
      await reported(
        {
          "server/api/admin/index.get.ts": `function requireAdmin(event) {
  ${declaration}
  if (!expected) throw createError({ statusCode: 500 })
  if (getRequestHeader(event, 'authorization') !== expected) throw createError({ statusCode: 401 })
}
export default defineEventHandler(event => { requireAdmin(event); return [] })`,
        },
        { dependencies: { nuxt: "4.0.0" } },
      ),
    ).toEqual([]);
  });

  test.each(["local", "imported"])(
    "accepts a JavaScript runtime config guard (%s)",
    async (location) => {
      const guard = `function requireAdmin(event) {
  const { adminSecret: expected } = useRuntimeConfig(event)
  if (!expected) throw createError({ statusCode: 500 })
  if (getRequestHeader(event, 'authorization') !== expected) throw createError({ statusCode: 401 })
}`;
      const handler =
        "export default defineEventHandler(event => { requireAdmin(event); return [] })";
      const file = "server/api/admin/index.get.js";
      const files: Record<string, string> =
        location === "local"
          ? { [file]: `${guard}\n${handler}` }
          : {
              [file]: `import { requireAdmin } from '../../utils/require-admin.js'\n${handler}`,
              "server/utils/require-admin.js": `export ${guard}`,
            };
      expect(await reported(files, { dependencies: { nuxt: "4.0.0" } })).toEqual([]);
    },
  );

  test.each([
    ['getRequestHeader(event, "x-api-key")', "if (!expected) throw new Error()"],
    ["useRuntimeConfig(event).public.adminSecret", "if (!expected) throw new Error()"],
    ["useRuntimeConfig(event).adminSecret", ""],
    ["useRuntimeConfig(event).adminSecret", "if (!expected) return null"],
  ])("does not prove a secret check from %s with %s", async (source, check) => {
    const file = "server/api/admin/index.get.ts";
    expect(
      await reported({
        [file]: `function requireAdmin(event) {
  const expected = ${source}
  ${check}
  if (getRequestHeader(event, 'authorization') !== expected) throw createError({ statusCode: 401 })
}
export default defineEventHandler(event => { requireAdmin(event); return [] })`,
      }),
    ).toEqual([file]);
  });

  test("requires the same private key that is compared to the credential", async () => {
    const file = "server/api/admin/index.get.ts";
    expect(
      await reported({
        [file]: `function requireAdmin(event) {
  const { primary, secondary } = useRuntimeConfig(event)
  if (!primary) throw new Error()
  if (getRequestHeader(event, 'authorization') !== secondary) throw createError({ statusCode: 401 })
}
export default defineEventHandler(event => { requireAdmin(event); return [] })`,
      }),
    ).toEqual([file]);
  });

  test.each([
    [
      "throws a non-auth status",
      "export async function requireAdmin(event) { if (!event.context.user) throw new HTTPError({ status: 400 }); return event.context.user }",
    ],
    [
      "can answer with no identity",
      "export async function requireAdmin(event) { if (event.context.banned) throw new HTTPError({ status: 403 }); if (!event.context.user) return null; return event.context.user }",
    ],
    [
      "catches its own auth error",
      "export async function requireAdmin(event) { try { if (!event.context.user) throw new HTTPError({ status: 401 }) } catch {} return event.context.user }",
    ],
    [
      "only throws inside a callback",
      "export async function requireAdmin(event) { [event].forEach(() => { throw new HTTPError({ status: 401 }) }); return event.context.user }",
    ],
  ])("does not accept a function that %s", async (_, implementation) => {
    expect(
      await reported({
        "server/utils/identity.ts": implementation,
        "server/api/admin/index.get.ts": `import { requireAdmin } from "../../utils/identity"
export default defineHandler(async (event) => { await requireAdmin(event); return [] })`,
      }),
    ).toEqual(["server/api/admin/index.get.ts"]);
  });

  test.each([
    "export default defineHandler(async (event) => { requireAdmin(event); return [] })",
    "export default defineHandler(async (event) => { if (event.method === 'GET') return []; await requireAdmin(event); return [] })",
    "export default defineHandler(async (event) => { await requireAdmin(other); return [] })",
    "export default defineHandler(async (event) => { const check = () => requireAdmin(event); return [] })",
  ])("does not accept a guard that may not run first: %s", async (handler) => {
    expect(
      await reported({
        "server/utils/identity.ts": identity,
        "server/api/admin/index.get.ts": `import { requireAdmin } from "../../utils/identity"\n${handler}`,
      }),
    ).toEqual(["server/api/admin/index.get.ts"]);
  });

  test("does not pick an auto-imported guard when two utils export the name", async () => {
    expect(
      await reported({
        "server/utils/identity.ts": identity,
        "server/utils/legacy.ts":
          "export async function requireAdmin(event) { return event.context.user }",
        "server/api/admin/index.get.ts":
          "export default defineHandler(async (event) => { await requireAdmin(event); return [] })",
      }),
    ).toEqual(["server/api/admin/index.get.ts"]);
  });

  test("does not trust a handler-local shadow of an imported guard", async () => {
    expect(
      await reported({
        "server/utils/identity.ts": identity,
        "server/api/admin/index.get.ts": `import { requireAdmin } from "../../utils/identity"
export default defineHandler(async (event) => {
  { const requireAdmin = () => undefined; await requireAdmin(event) }
  return []
})`,
      }),
    ).toEqual(["server/api/admin/index.get.ts"]);
  });
});

describe("guards option", () => {
  const handler = `import { requireAdmin } from "@acme/auth/server"
export default defineHandler(async (event) => {
  const who = await requireAdmin(event)
  return who
})`;

  test("reports a guard Doctor cannot follow", async () => {
    expect(await reported({ "server/api/admin/index.get.ts": handler })).toEqual([
      "server/api/admin/index.get.ts",
    ]);
  });

  test("accepts a configured guard name", async () => {
    expect(
      await reported({ "server/api/admin/index.get.ts": handler }, { guards: ["requireAdmin"] }),
    ).toEqual([]);
  });

  test.each<[string, Record<string, string>, string]>([
    [
      "local helper",
      {},
      "async function requireAdmin(event) { return policy.requireAdmin(event) }",
    ],
    [
      "imported project helper",
      {
        "server/utils/identity.ts":
          "export const requireAdmin = (event) => policy.requireAdmin(event)",
      },
      'import { requireAdmin } from "../../utils/identity"',
    ],
  ])("accepts an opaque %s only when configured and awaited", async (_, utils, declaration) => {
    const file = "server/api/admin/index.get.ts";
    const files = (call: string) => ({
      ...utils,
      [file]: `${declaration}\nexport default defineHandler(async (event) => { ${call}; return [] })`,
    });
    const options = { guards: ["requireAdmin"] };
    expect(await reported(files("await requireAdmin(event)"))).toEqual([file]);
    expect(await reported(files("await requireAdmin(event)"), options)).toEqual([]);
    expect(await reported(files("requireAdmin(event)"), options)).toEqual([file]);
    expect(await reported(files("await requireAdmin(other)"), options)).toEqual([file]);
  });

  test("still requires the configured guard to run first with the event", async () => {
    expect(
      await reported(
        {
          "server/api/admin/index.get.ts": `import { requireAdmin } from "@acme/auth/server"
export default defineHandler(async (event) => {
  if (event.method === "HEAD") return null
  return requireAdmin(event)
})`,
        },
        { guards: ["requireAdmin"] },
      ),
    ).toEqual(["server/api/admin/index.get.ts"]);
  });
});

describe("published guard imports", () => {
  test.each([
    ['import { requireAuth } from "@vite-hub/auth/server"', "requireAuth", true],
    ['import { requireAuth as signedIn } from "@vite-hub/auth/server"', "signedIn", true],
    ['import { log as requireAuth } from "@vite-hub/auth/server"', "requireAuth", false],
    ['import { requireAuth } from "@acme/log"', "requireAuth", false],
    ['import type { requireAuth } from "@vite-hub/auth/server"', "requireAuth", false],
  ])("checks the source and export of %s", async (declaration, name, guarded) => {
    const file = "server/api/admin/index.get.ts";
    expect(
      await reported({
        [file]: `${declaration}\nexport default defineHandler(async (event) => { await ${name}(event); return [] })`,
      }),
    ).toEqual(guarded ? [] : [file]);
  });
});

describe("auth provider mounts re-exported from a package", () => {
  const packages = {
    "node_modules/vite-hub/package.json": JSON.stringify({
      name: "vite-hub",
      dependencies: { "@vite-hub/auth": "0.0.4" },
    }),
    "node_modules/@vite-hub/auth/package.json": JSON.stringify({
      name: "@vite-hub/auth",
      dependencies: { "better-auth": "^1.7.7" },
    }),
  };

  test("accepts a Better Auth mount from a framework module", async () => {
    expect(
      await reported({
        ...packages,
        "server/api/auth/[...all].ts": 'export { default } from "vite-hub/auth/server"',
      }),
    ).toEqual([]);
  });

  test("accepts a mount straight from the auth package", async () => {
    expect(
      await reported({
        ...packages,
        "server/api/auth/[...all].ts": 'export { default } from "@vite-hub/auth/server"',
      }),
    ).toEqual([]);
  });

  test("accepts an npm alias whose installed manifest has another name", async () => {
    expect(
      await reported({
        "node_modules/my-auth/package.json": JSON.stringify({ name: "better-auth" }),
        "server/api/auth/[...all].ts": 'export { default } from "my-auth/server"',
      }),
    ).toEqual([]);
  });

  test.each([
    ["the package is not installed", 'export { default } from "vite-hub/auth/server"', {}],
    [
      "the package does not depend on Better Auth",
      'export { default } from "vite-hub/auth/server"',
      {
        "node_modules/vite-hub/package.json": JSON.stringify({ name: "vite-hub" }),
      },
    ],
    [
      "the specifier is not an auth entry",
      'export { default } from "vite-hub/database/server"',
      packages,
    ],
    [
      "the module adds its own exports",
      'export { default } from "vite-hub/auth/server"\nexport const debug = true',
      packages,
    ],
    ["the source is a local module", 'export { default } from "../../utils/auth"', packages],
  ])("reports it when %s", async (_, source, files) => {
    expect(await reported({ ...files, "server/api/auth/[...all].ts": source })).toEqual([
      "server/api/auth/[...all].ts",
    ]);
  });

  test("does not trust a package re-export outside the auth catch-all", async () => {
    expect(
      await reported({
        ...packages,
        "server/api/admin.ts": 'export { default } from "vite-hub/auth/server"',
      }),
    ).toEqual(["server/api/admin.ts"]);
  });
});

describe("handlers marked public on purpose", () => {
  test.each([
    "// nuxt-doctor: public-route\nexport default defineHandler(() => ({ count: 3 }))",
    "// nuxt-doctor: public-route -- the sign-in page shows the user count\nexport default defineHandler(() => ({ count: 3 }))",
    "/* nuxt-doctor: public-route */\nexport default defineHandler(() => ({ count: 3 }))",
    "/*\r\n  nuxt-doctor: public-route -- public count\r\n*/\r\nexport default defineHandler(() => ({ count: 3 }))",
    "/**\n * Lists the tools this visitor may use. Each tool checks access on its own routes.\n * nuxt-doctor: public-route\n */\nexport default defineHandler(() => ({ count: 3 }))",
  ])("accepts a marked handler: %s", async (handler) => {
    expect(
      await reported({
        "server/api/account/count.get.ts": handler,
        "server/api/account/index.get.ts": "export default defineHandler(() => [])",
      }),
    ).toEqual(["server/api/account/index.get.ts"]);
  });

  test.each([
    ["in a string", "export default defineHandler(() => 'nuxt-doctor: public-route')"],
    [
      "at the start of a template literal line",
      "export default defineHandler(() => `\n// nuxt-doctor: public-route\n`)",
    ],
    ["with another name", "// nuxt-doctor: public-routes\nexport default defineHandler(() => [])"],
    ["inside code", "export default defineHandler(() => [/* nuxt-doctor: public-route */])"],
    [
      "in a trailing line comment",
      "export default defineHandler(() => 'é😀') // nuxt-doctor: public-route",
    ],
  ])("reports a handler with the marker %s", async (_, handler) => {
    expect(await reported({ "server/api/account/count.get.ts": handler })).toEqual([
      "server/api/account/count.get.ts",
    ]);
  });

  test("accepts a marked handler that the manifest resolves to a route", async () => {
    const result = await runProjectFixture({
      framework: "nuxt",
      dependencies: H3_V2,
      rules: [noRouteMiddlewareApiSecurity],
      files: {
        ...middleware,
        "node_modules/tools/dist/session.mjs":
          "// nuxt-doctor: public-route\nexport default defineHandler(() => ({}))",
        "node_modules/tools/dist/account.mjs": "export default defineHandler(() => ({}))",
        ".nuxt/doctor.manifest.json": JSON.stringify({
          generatedAt: "2100-01-01T00:00:00.000Z",
          resolvedServerHandlers: [
            {
              file: "node_modules/tools/dist/session.mjs",
              route: "/_tools/session",
              method: "get",
            },
            {
              file: "node_modules/tools/dist/account.mjs",
              route: "/_tools/account",
              method: "get",
            },
          ],
        }),
      },
    });
    expect(
      result.diagnostics
        .filter((diagnostic) => diagnostic.ruleId === RULE_ID)
        .map((diagnostic) => diagnostic.file?.replace(/^.*?(?=node_modules\/)/, "")),
    ).toEqual(["node_modules/tools/dist/account.mjs"]);
  });
});

describe("project helpers that return a guarded handler", () => {
  const feedlog = (route: string) => ({
    "server/utils/auth.ts": `import type { H3Event } from 'h3'
export async function requireOrgPermission(event: H3Event, permissions: Record<string, string[]>) {
  const session = await requireAuth(event)
  const orgId = event.context.orgId
  if (!orgId) {
    throw createError({ statusCode: 500, message: 'orgId missing from request context' })
  }
  return { session, orgId }
}`,
    "server/lib/agent/runtime.ts": `import type { H3Event } from 'h3'
export async function withAgentRuntime<T>(event: H3Event, action: () => Promise<T>): Promise<T> {
  try { return await action() }
  finally { event.context.feedlogAgentRuntime?.close() }
}`,
    "server/lib/inbox/http.ts": `import { defineEventHandler, getRouterParam, setResponseHeader, type H3Event } from 'h3'
import { withAgentRuntime } from '../agent/runtime'
export function inboxRoute<T>(
  handler: (context: { event: H3Event; orgId: string; userId: string; id: string }) => Promise<T>,
) {
  return defineEventHandler((event) =>
    withAgentRuntime(event, async () => {
${route}
    }),
  )
}`,
    "server/api/admin/inbox/summary.get.ts": `import { inboxRoute } from '../../../lib/inbox/http'
import { inboxOpenActivity } from '../../../lib/inbox/unread'
export default inboxRoute(async ({ orgId }) => {
  const openConversations = await inboxOpenActivity(orgId)
  return { openCount: openConversations.length, openConversations }
})`,
    "server/api/admin/inbox/conversations/[id]/index.get.ts": `import { inboxRoute } from '../../../../../lib/inbox/http'
export default inboxRoute(({ event, orgId, id }) => readInbox(orgId, id, getQuery(event)))`,
  });

  test("linkcraftstudio/feedlog server/api/admin/inbox/summary.get.ts:3 and conversations/[id]/index.get.ts:1", async () => {
    expect(
      await reported(
        feedlog(`      const { orgId, session } = await requireOrgPermission(event, { feedlog: ['inbox'] })
      const parameter = getRouterParam(event, 'id')
      setResponseHeader(event, 'Cache-Control', 'no-store')
      return handler({ event, orgId, userId: session.user.id, id: parameter ?? '' })`),
      ),
    ).toEqual([]);
  });

  test("accepts a helper that guards in the handler it returns", async () => {
    expect(
      await reported({
        "server/utils/identity.ts": identity,
        "server/utils/admin-route.ts": `import { defineEventHandler } from 'h3'
export function adminRoute(run) {
  return defineEventHandler(async (event) => {
    const who = await requireAdmin(event)
    return run({ event, who })
  })
}`,
        "server/api/admin/reports.get.ts": `import { adminRoute } from '../../utils/admin-route'
export default adminRoute(async ({ who }) => who.reports)`,
      }),
    ).toEqual([]);
  });

  test.each([
    ["another factory return", "if (preview) return defineEventHandler(() => [])", "", false],
    ["a helper-local guard binding", "const requireUserSession = async () => ({})", "", false],
    [
      "a helper-local guard binding in a wrapper",
      "const requireUserSession = async () => ({})",
      "",
      true,
    ],
    ["a wrapper returning a cached response", "", "if (cached) return cached", true],
    [
      "a wrapper catching the guard error",
      "",
      "try { return await action() } catch { return [] }",
      true,
    ],
  ])("reports an unguarded path through %s", async (_, prefix, wrapperPrefix, wrapped) => {
    const body = "async () => { await requireUserSession(event); return run(event) }";
    expect(
      await reported({
        "server/api/admin/reports.get.ts": `import { adminRoute } from '../../utils/admin-route'
export default adminRoute(readReports)`,
        "server/utils/admin-route.ts": `async function withRuntime(event, action) {
  ${wrapperPrefix}
  return await action()
}
export function adminRoute(run) {
  ${prefix}
  return defineEventHandler(${wrapped ? `(event) => withRuntime(event, ${body})` : body.replace("()", "(event)")})
}`,
      }),
    ).toEqual(["server/api/admin/reports.get.ts"]);
  });

  test.each([
    [
      "runs the route before the guard",
      `      const result = await handler({ event, orgId: '', userId: '', id: '' })
      await requireOrgPermission(event, { feedlog: ['inbox'] })
      return result`,
    ],
    [
      "never guards",
      `      return handler({ event, orgId: event.context.orgId, userId: '', id: '' })`,
    ],
    [
      "guards after control flow",
      `      if (event.method === 'GET') return handler({ event, orgId: '', userId: '', id: '' })
      await requireOrgPermission(event, { feedlog: ['inbox'] })
      return handler({ event, orgId: '', userId: '', id: '' })`,
    ],
    [
      "passes the route's code into the guard",
      `      await requireOrgPermission(event, handler)
      return handler({ event, orgId: '', userId: '', id: '' })`,
    ],
  ])("reports routes when the helper %s", async (_, route) => {
    expect((await reported(feedlog(route))).sort()).toEqual([
      "server/api/admin/inbox/conversations/[id]/index.get.ts",
      "server/api/admin/inbox/summary.get.ts",
    ]);
  });

  test("reports a route whose helper hands the route to the wrapper", async () => {
    expect(
      await reported({
        "server/utils/identity.ts": identity,
        "server/utils/admin-route.ts": `import { defineEventHandler } from 'h3'
export function adminRoute(run) {
  return defineEventHandler((event) => withRuntime(event, run, async () => { await requireAdmin(event) }))
}`,
        "server/api/admin/reports.get.ts": `import { adminRoute } from '../../utils/admin-route'
export default adminRoute(async ({ who }) => who.reports)`,
      }),
    ).toEqual(["server/api/admin/reports.get.ts"]);
  });
});

describe("app guards with a compound condition", () => {
  const requireAdmin = (condition: string) => `import { createError, type H3Event } from 'h3'
export async function requireAdmin(event: H3Event): Promise<string> {
    const userId = getUserIdFromEvent(event);
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true } });
    if (${condition}) {
        throw createError({ statusCode: 403, message: 'Admin access required' });
    }
    return userId;
}`;
  const config = `import { requireAdmin } from '~~/server/utils/admin';
export default defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const adminId = await requireAdmin(event);
    if (event.method === 'GET') return await getAdminConfig();
    throw createError({ statusCode: 405, message: 'Method not allowed' });
});`;

  test("Ark-Aak/cp-oauth server/api/admin/config.ts:1", async () => {
    expect(
      await reported({
        "server/utils/admin.ts": requireAdmin("!user || user.role !== 'admin'"),
        "server/api/admin/config.ts": config,
      }),
    ).toEqual([]);
  });

  test.each(["user && user.role !== 'admin'", "!(user || allowGuest) || maintenance"])(
    "reports a guard whose condition lets a missing user through: %s",
    async (condition) => {
      expect(
        await reported({
          "server/utils/admin.ts": requireAdmin(condition),
          "server/api/admin/config.ts": config,
        }),
      ).toEqual(["server/api/admin/config.ts"]);
    },
  );
});

describe("routes that are public by design", () => {
  test.each([
    [
      "Ark-Aak/cp-oauth server/api/users/index.get.ts:1",
      "server/api/users/index.get.ts",
      `import prisma from '~/server/utils/prisma';
export default defineEventHandler(async event => {
    // No session required.
    const query = getQuery<{ limit?: string }>(event);
    const take = Math.min(50, Number.parseInt(query.limit ?? '50', 10));
    const cacheKey = \`public:users:session-free:\${take}\`;
    return prisma.user.findMany({ select: { id: true, username: true, avatarUrl: true }, take });
});`,
    ],
    [
      "Ark-Aak/cp-oauth server/api/users/[username].get.ts:1",
      "server/api/users/[username].get.ts",
      `import { defineEventHandler, getRouterParam, createError } from 'h3';
import { getPublicProfile } from '~/server/utils/public-profile';
export default defineEventHandler(async event => {
    const username = getRouterParam(event, 'username');
    if (!username) throw createError({ statusCode: 400, message: 'Username required' });
    return (await getPublicProfile(username)).profile;
});`,
    ],
    [
      "florianjs/nagare server/api/auth/logout.post.ts:1",
      "server/api/auth/logout.post.ts",
      `export default defineEventHandler(async (event) => {
  await clearUserSession(event)
  return { ok: true }
})`,
    ],
    [
      "NationalGenomicsInfrastructure/ngi-firn server/api/auth/token.post.ts:1",
      "server/api/auth/token.post.ts",
      `export default defineEventHandler(async (event: H3Event) => {
  const token = await tokenHandler.extractTokenFromHeader(event)
  const result = await tokenHandler.verifyFirnUserToken(token, 'User Login')
  if (result.error) return sendRedirect(event, '/', 403)
  await replaceUserSession(event, { user: result.user })
  return sendRedirect(event, '/')
})`,
    ],
    [
      "Ark-Aak/cp-oauth server/api/auth/password/reset.post.ts:31",
      "server/api/auth/password/reset.post.ts",
      `export default defineEventHandler(async event => {
    const body = await parseBody(event, passwordResetSchema);
    const user = await prisma.user.findUnique({ where: { passwordResetToken: hashToken(body.token) } });
    if (!user || !user.passwordResetExpiresAt || user.passwordResetExpiresAt <= new Date()) {
        throw createError(invalidResetToken);
    }
    return { success: true };
});`,
    ],
    [
      "Ark-Aak/cp-oauth server/api/auth/password/forgot.post.ts:1",
      "server/api/auth/password/forgot.post.ts",
      `export default defineEventHandler(async event => {
    const body = await parseBody(event, passwordForgotSchema);
    await enforceRateLimit(event, 'email', body.email);
    return { success: true };
});`,
    ],
    [
      "linkcraftstudio/feedlog server/api/auth-config.get.ts:1",
      "server/api/auth-config.get.ts",
      `// Public read-only summary of which sign-in methods are enabled for this install.
// Sits at /api/auth-config (not /api/auth/config) to avoid shadowing the
// better-auth catch-all route at /api/auth/[...all].
export default defineEventHandler(() => authConfig)`,
    ],
    [
      "Ark-Aak/cp-oauth server/api/users/[username]/card.svg.get.ts:1",
      "server/api/users/[username]/card.svg.get.ts",
      `import { getPublicProfile } from '~/server/utils/public-profile';
const CP_OAUTH_LOGO = '<text>CP</text>';
export default defineEventHandler(async event => {
    const profile = await getPublicProfile(getRouterParam(event, 'username'));
    setResponseHeader(event, 'Content-Type', 'image/svg+xml');
    return \`<svg>\${CP_OAUTH_LOGO}<text>CP OAuth</text>\${profile.username}</svg>\`;
});`,
    ],
  ])("does not report %s", async (_, file, handler) => {
    expect(await reported({ [file]: handler })).toEqual([]);
  });

  test.each([
    ["server/api/users/[id].patch.ts", "export default defineEventHandler(() => ({}))"],
    ["server/api/users.ts", "export default defineEventHandler(() => [])"],
    [
      "server/api/users/orders.get.ts",
      "export default defineEventHandler(event => listOrders(event.context.userId))",
    ],
    [
      "server/api/users/orders.get.ts",
      "export default defineEventHandler(event => listOrders(event.context?.['userId']))",
    ],
    [
      "server/api/users/orders.get.ts",
      "export default defineEventHandler(event => { const { userId } = event.context; return listOrders(userId) })",
    ],
    ["server/api/admin/auth/token.post.ts", "export default defineEventHandler(() => ({}))"],
    [
      "server/api/users/settings.get.ts",
      "export default defineEventHandler(async (event) => (await getUserSession(event)).user)",
    ],
    [
      "server/api/users/[id].get.ts",
      "export default defineEventHandler((event) => findUser(event.context.user.id))",
    ],
    ["server/api/user.get.ts", "export default defineEventHandler(() => currentUser())"],
    [
      "server/api/users/[id]/notes.get.ts",
      "export default defineEventHandler((event) => listNotes(authUserId(event)))",
    ],
    ["server/api/auth/password/change.post.ts", "export default defineEventHandler(() => ({}))"],
    ["server/api/auth/logout.get.ts", "export default defineEventHandler(() => ({}))"],
    ["server/api/auth/token.get.ts", "export default defineEventHandler(() => ({}))"],
    ["server/api/auth/config.get.ts", "export default defineEventHandler(() => authConfig)"],
    ["server/api/admin/users.get.ts", "export default defineEventHandler(() => [])"],
  ])("still reports %s", async (file, handler) => {
    expect(await reported({ [file]: handler })).toEqual([file]);
  });

  test.each([
    ["const { authorization: credential } = getRequestHeaders(event); return credential", true],
    ['return getHeaders(event)["x-api-key"]', true],
    ["const headers = getRequestHeaders(event); return headers.cookie", true],
    ["const { accept } = getRequestHeaders(event); return accept", false],
    ["return getHeaders(event).host", false],
  ])(
    "distinguishes caller credentials from other bulk header reads: %s",
    async (body, sensitive) => {
      const tsFile = "server/api/users/orders.get.ts";
      const jsFile = "server/api/users/index.get.js";
      const handler = `export default defineEventHandler(event => { ${body} })`;
      expect(
        await reported(
          { [tsFile]: handler, [jsFile]: handler },
          { dependencies: { h3: "1.15.0", nuxt: "4.0.0" } },
        ),
      ).toEqual(sensitive ? [jsFile, tsFile] : []);
    },
  );
});

describe("inline session checks in the handler", () => {
  test("nuxt/nuxt.com server/api/auth/discord/index.get.ts:13 accepts a redirect when the session has no user", async () => {
    expect(
      await reported(
        {
          "server/api/auth/discord/index.get.ts": `import { createError, defineHandler, sendRedirect } from 'nuxt/server'
export default defineHandler(async (event) => {
  if (!nuxtersDiscord.config().enabled) {
    throw createError({ status: 404, message: 'Discord is not configured' })
  }

  const { user } = await getUserSession(event)
  if (!user) {
    return sendRedirect(event, '/api/auth/github?redirect=/nuxters')
  }

  const auth = await useAuth()
  return linkDiscord(auth, user)
})`,
        },
        { dependencies: NUXT_SERVER_WITH_H3_V1 },
      ),
    ).toEqual([]);
  });

  test.each([
    "const session = await getUserSession(event); if (!session.user) throw createError({ statusCode: 401 }); return listInvoices(session.user.id)",
    "const { user, locale = 'en' } = await getUserSession(event, { refresh: false }); if (!user) return sendRedirect(event, '/login'); return {}",
    "const { user } = await getUserSession(event); if (!user) { const login = '/login'; return await sendRedirect(event, login) } return {}",
    "const { user } = await getUserSession(event); if (!user || user.role !== 'admin') return sendRedirect(event, '/login'); return {}",
    "const { user } = await getUserSession(event); if (user?.banned) throw createError({ statusCode: 403 }); if (!user) return sendRedirect(event, '/login'); return {}",
  ])("accepts an exit when the session read finds no user: %s", async (body) => {
    expect(
      await reported({
        "server/api/admin/index.get.ts": `export default defineEventHandler(async (event) => { ${body} })`,
      }),
    ).toEqual([]);
  });

  test.each([
    [
      "the check runs before the session read",
      "if (!user) return sendRedirect(event, '/login'); const { user } = await getUserSession(event); return user",
    ],
    [
      "the session check does not exit",
      "const { user } = await getUserSession(event); if (!user) console.warn('anonymous'); return listInvoices()",
    ],
    [
      "the check tests another value",
      "const { user } = await getUserSession(event); const body = await readBody(event); if (!body.user) return null; return listInvoices()",
    ],
    [
      "the value does not come from a session read",
      "const { user } = await readBody(event); if (!user) return sendRedirect(event, '/login'); return listInvoices()",
    ],
    [
      "an earlier branch returns",
      "if (getQuery(event).preview) return listInvoices(); const { user } = await getUserSession(event); if (!user) throw createError({ statusCode: 401 }); return {}",
    ],
    [
      "the exit returns nothing",
      "const { user } = await getUserSession(event); if (!user) return; return listInvoices()",
    ],
    [
      "the session check has an else branch",
      "const { user } = await getUserSession(event); if (!user) { return sendRedirect(event, '/login') } else { console.log(user) } return listInvoices()",
    ],
    [
      "a write runs before the session check",
      "await persistAdminChanges(event); const { user } = await getUserSession(event); if (!user) throw createError({ statusCode: 401 }); return { ok: true }",
    ],
    [
      "a declaration with a side effect runs before the session check",
      "const saved = await persistAdminChanges(event); const { user } = await getUserSession(event); if (!user) throw createError({ statusCode: 401 }); return saved",
    ],
    [
      "a session reader argument writes before the session check",
      "const { user } = await getUserSession(event, await persistAdminChanges(event)); if (!user) return sendRedirect(event, '/login'); return {}",
    ],
    [
      "a session binding default writes before the session check",
      "const { user, locale = await persistAdminChanges(event) } = await getUserSession(event); if (!user) return sendRedirect(event, '/login'); return {}",
    ],
    [
      "a computed destructuring key writes before the session check",
      "const { [await persistAdminChanges(event)]: saved } = event.context; const { user } = await getUserSession(event); if (!user) return sendRedirect(event, '/login'); return saved",
    ],
    [
      "the check tests a session field other than the user",
      "const session = await getUserSession(event); if (!session.locale) throw createError({ statusCode: 400 }); return await listAdminRecords()",
    ],
    [
      "the check tests a destructured session field other than the user",
      "const { locale } = await getUserSession(event); if (!locale) throw createError({ statusCode: 400 }); return await listAdminRecords()",
    ],
    [
      "the missing user comes from the query and the session is another operand",
      "const session = await getUserSession(event); const { user } = getQuery(event); if (!user || session.locale === 'unsupported') throw createError({ statusCode: 401 }); return await listAdminRecords()",
    ],
    [
      "the check compares the user strictly to null, which misses an absent user",
      "const { user } = await getUserSession(event); if (user === null) return sendRedirect(event, '/login'); return await listAdminRecords()",
    ],
    [
      "an earlier branch writes before it throws",
      "if (event.context.preview) { await persistAdminChanges(event); throw createError({ statusCode: 400 }) } const { user } = await getUserSession(event); if (!user) return sendRedirect(event, '/login'); return await listAdminRecords()",
    ],
    [
      "the condition of an earlier throw calls a write",
      "if (await persistAdminChanges(event)) throw createError({ statusCode: 400 }); const { user } = await getUserSession(event); if (!user) return sendRedirect(event, '/login'); return {}",
    ],
    [
      "the condition of an earlier throw mutates the event",
      "if ((event.context.preview = true)) throw createError({ statusCode: 400 }); const { user } = await getUserSession(event); if (!user) return sendRedirect(event, '/login'); return {}",
    ],
    [
      "the rejection block writes before redirecting",
      "const { user } = await getUserSession(event); if (!user) { await persistAdminChanges(event); return sendRedirect(event, '/login') } return {}",
    ],
    [
      "the rejection block writes before throwing",
      "const { user } = await getUserSession(event); if (!user) { const result = await persistAdminChanges(event); throw createError({ statusCode: 401, data: result }) } return {}",
    ],
    [
      "the rejection expression calls an unrelated helper",
      "const { user } = await getUserSession(event); if (!user) return await persistAdminChanges(event); return {}",
    ],
    [
      "a redirect argument writes",
      "const { user } = await getUserSession(event); if (!user) return sendRedirect(event, await persistAdminChanges(event)); return {}",
    ],
    [
      "an earlier throw constructs its error using a write",
      "if (event.context.preview) throw createError({ data: await persistAdminChanges(event) }); const { user } = await getUserSession(event); if (!user) return sendRedirect(event, '/login'); return {}",
    ],
    [
      "the session user check is mixed with an unrelated operand",
      "const { user } = await getUserSession(event); const query = getQuery(event); if (!user || query.preview) return sendRedirect(event, '/login'); return await listAdminRecords()",
    ],
    [
      "the session user check calls a method before testing for a missing user",
      "const { user } = await getUserSession(event); if (user?.recordActivity() || !user) return sendRedirect(event, '/login'); return {}",
    ],
  ])("still reports when %s", async (_, body) => {
    expect(
      await reported({
        "server/api/admin/index.get.ts": `export default defineEventHandler(async (event) => { ${body} })`,
      }),
    ).toEqual(["server/api/admin/index.get.ts"]);
  });

  test("does not treat an app helper that redirects a missing user as a guard", async () => {
    expect(
      await reported({
        "server/api/admin/index.get.ts":
          "export default defineEventHandler(async (event) => { await loginOrRedirect(event); return listInvoices() })",
        "server/utils/login.ts":
          "export async function loginOrRedirect(event) { const { user } = await getUserSession(event); if (!user) return sendRedirect(event, '/login'); return user }",
      }),
    ).toEqual(["server/api/admin/index.get.ts"]);
  });
});
