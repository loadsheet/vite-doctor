import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { requireEventRuntimeConfigInServer } from "../../../src/rule-packs/nitro/rules/require-event-runtime-config-in-server.ts";

test.each([
  [
    "srcdev/nuxt-components server/api/google-reviews.get.ts:8",
    "server/api/google-reviews.get.ts",
    `export default defineCachedEventHandler(
      (event) => fetchGoogleReviews(useRuntimeConfig(event).googleReviews),
      { maxAge: Number(useRuntimeConfig().googleReviews?.cacheMaxAge) || 3600 },
    )`,
  ],
  [
    "L33Z22L11/blog-v3 server/routes/atom.xml.get.ts:9",
    "server/routes/atom.xml.get.ts",
    `const runtimeConfig = useRuntimeConfig()
    export default defineEventHandler(() => feed(runtimeConfig))`,
  ],
  [
    "taovc/pr-cockpit server/utils/db.ts:5",
    "server/utils/db.ts",
    `export function db() {
      const cfg = useRuntimeConfig()
      return getDb(cfg.dbPath as string)
    }`,
  ],
  [
    "HugoRCD/f1-league server/services/resend.ts:9",
    "server/services/resend.ts",
    `let _resend: Resend | null = null
    function getResend() {
      if (_resend) return _resend
      const config = useRuntimeConfig()
      return _resend = new Resend(config.resendApiKey)
    }`,
  ],
  [
    "nuxt/nuxt.com server/utils/content/refs.ts:35",
    "server/utils/content/refs.ts",
    `export function contentGithubToken(): string | undefined {
      return useRuntimeConfig().github.token || process.env.GITHUB_TOKEN || undefined
    }`,
  ],
])("allows shared runtime config in %s", async (_reference, file, source) => {
  const result = await runRuleFixture({
    rule: requireEventRuntimeConfigInServer,
    framework: "nuxt",
    files: { [file]: source },
  });
  expect(result.diagnostics).toEqual([]);
});

test("names the event binding in the runtime config suggestion", async () => {
  const result = await runRuleFixture({
    rule: requireEventRuntimeConfigInServer,
    framework: "nuxt",
    files: {
      "server/api/google-reviews.get.ts": `export default defineCachedEventHandler(
        (request) => fetchGoogleReviews(useRuntimeConfig().googleReviews),
        { maxAge: 3600 },
      )`,
    },
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.suggestion).toContain("useRuntimeConfig(request)");
});

test.each([
  [
    "export default defineEventHandler(req => [1].map(event => useRuntimeConfig().limit + req.path.length))",
    "req",
  ],
  [
    "import { defineCachedEventHandler as cached } from 'nitropack/runtime'; export default cached(req => useRuntimeConfig().label)",
    "req",
  ],
  [
    "const handler = req => useRuntimeConfig().label; export default cachedEventHandler(handler)",
    "req",
  ],
  [
    "import { defineEventHandler as handler } from '#imports'; export default handler(req => useRuntimeConfig().label)",
    "req",
  ],
  [
    "import { useRuntimeConfig } from 'nitropack/runtime/config'; export default defineEventHandler(req => useRuntimeConfig().limit)",
    "req",
  ],
  [
    "export default defineEventHandler(() => { const event = 'local'; return [event].map(event2 => useRuntimeConfig().label) })",
    "event3",
  ],
])("suggests the request binding in %s", async (source, event) => {
  const result = await runRuleFixture({
    rule: requireEventRuntimeConfigInServer,
    framework: "nuxt",
    files: { "server/api/config.ts": source },
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.suggestion).toContain(`useRuntimeConfig(${event})`);
});

test.each([
  [
    "server/utils/limits.ts",
    "export default function resolveLimit(options) { return useRuntimeConfig().limit ?? options.limit }",
  ],
  [
    "server/api/config.ts",
    "export default defineEventHandler(request => { { const request = 'shadow'; return useRuntimeConfig().limit + request } })",
  ],
  [
    "server/api/config.ts",
    "import { defineEventHandler } from './unrelated'; export default defineEventHandler(event => useRuntimeConfig())",
  ],
  [
    "server/api/config.ts",
    "import { useRuntimeConfig } from './unrelated'; export default defineEventHandler(event => useRuntimeConfig())",
  ],
  [
    "server/api/config.ts",
    "export default defineEventHandler(req => ['start'].map(req => useRuntimeConfig().limit + req.length))",
  ],
])("does not suggest an unrelated value in %s: %s", async (file, source) => {
  const result = await runRuleFixture({
    rule: requireEventRuntimeConfigInServer,
    framework: "nuxt",
    files: { [file]: source },
  });
  expect(result.diagnostics).toEqual([]);
});

test.each([
  "export default defineNitroPlugin(() => { console.log(useRuntimeConfig()) })",
  "export default defineNitroPlugin(() => { (() => useRuntimeConfig())() })",
  "export default defineNitroPlugin(async () => { await initialize(); configure(useRuntimeConfig()) })",
  "export default defineNitroPlugin(function configure(app) { initialize(useRuntimeConfig()) })",
  "import { defineNitroPlugin as plugin } from 'nitropack/runtime'; export default plugin(() => initialize(useRuntimeConfig()))",
  "export default () => initialize(useRuntimeConfig())",
  "export default function plugin(app) { initialize(useRuntimeConfig()) }",
])("does not invent a request event in a Nitro plugin initializer: %s", async (source) => {
  const result = await runRuleFixture({
    rule: requireEventRuntimeConfigInServer,
    framework: "nitro",
    files: { "server/plugins/config.ts": source },
  });
  expect(result.diagnostics).toEqual([]);
});

test.each([
  ["server/api/config.ts", "export default defineEventHandler(event => useRuntimeConfig())"],
  ["server/api/config.ts", "export default event => useRuntimeConfig()"],
  [
    "server/plugins/config.ts",
    "export default defineNitroPlugin(app => { app.hooks.hook('request', event => useRuntimeConfig()) })",
  ],
  [
    "server/plugins/config.ts",
    "export default defineNitroPlugin(app => { defineEventHandler(event => useRuntimeConfig()) })",
  ],
  [
    "server/utils/config.ts",
    "import type { H3Event } from 'h3'; export function readConfig(event: H3Event) { return useRuntimeConfig() }",
  ],
])("retains event-aware advice outside proven initialization: %s", async (file, source) => {
  const result = await runRuleFixture({
    rule: requireEventRuntimeConfigInServer,
    framework: "nitro",
    files: { [file]: source },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.ruleId)).toEqual([
    requireEventRuntimeConfigInServer.meta.id,
  ]);
});

test.each([
  ["nitro", "server/plugins/config.ts"],
  ["nitro", "plugins/config.ts"],
  ["nuxt", "app/server/plugins/config.ts"],
] as const)(
  "keeps startup and request-hook reads separate in a %s plugin: %s",
  async (framework, file) => {
    const source =
      "export default defineNitroPlugin(app => { configure(useRuntimeConfig()); app.hooks.hook('request', event => configure(useRuntimeConfig())) })";
    const result = await runRuleFixture({
      rule: requireEventRuntimeConfigInServer,
      framework,
      files: { [file]: source },
    });
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.range!.start).toBe(source.lastIndexOf("useRuntimeConfig()"));
  },
);

test("retains the Nitro 2 runtime gate", async () => {
  const result = await runRuleFixture({
    rule: requireEventRuntimeConfigInServer,
    framework: "nitro",
    dependencies: { nitro: "3.0.0-beta.1" },
    files: {
      "server/api/config.ts": "export default defineEventHandler(() => useRuntimeConfig())",
    },
  });
  expect(result.diagnostics).toEqual([]);
});

test.each(["plugins/config.ts", "server/plugins/config.ts"])(
  "recognizes plain Nitro plugin startup exports: %s",
  async (file) => {
    const result = await runRuleFixture({
      rule: requireEventRuntimeConfigInServer,
      framework: "nitro",
      files: { [file]: "export default function startup(app) { initialize(useRuntimeConfig()) }" },
    });
    expect(result.diagnostics).toEqual([]);
  },
);

test.each(["utils/config.ts", "server/utils/config.ts"])(
  "keeps request-aware config advice in Nitro utilities: %s",
  async (file) => {
    const result = await runRuleFixture({
      rule: requireEventRuntimeConfigInServer,
      framework: "nitro",
      files: {
        [file]:
          "import type { H3Event as RequestEvent } from 'h3'; export function readConfig(request: RequestEvent) { return useRuntimeConfig() }",
      },
    });
    expect(result.diagnostics.map((d) => d.ruleId)).toEqual([
      requireEventRuntimeConfigInServer.meta.id,
    ]);
  },
);

test.each([
  "app/server/plugins/config.ts",
  "server/scripts/config.ts",
  "server/components/config.ts",
])("does not classify unrelated standalone Nitro paths: %s", async (file) => {
  const result = await runRuleFixture({
    rule: requireEventRuntimeConfigInServer,
    framework: "nitro",
    files: {
      [file]:
        "import type { H3Event } from 'h3'; export function readConfig(event: H3Event) { return useRuntimeConfig() }",
    },
  });
  expect(result.diagnostics).toEqual([]);
});
