import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noRuntimeEnvInBuildOptions } from "../../../src/rule-packs/nuxt/rules/nuxt/no-runtime-env-in-build-options.ts";

async function run(config: string, file = "nuxt.config.ts") {
  return runRuleFixture({
    framework: "nuxt",
    rule: noRuntimeEnvInBuildOptions,
    files: { [file]: config },
  });
}

test("reports a tenant variable frozen into a module option through a top-level binding", async () => {
  const result = await run(`
const defaultOrganizationCode = process.env.NUXT_PUBLIC_ORGANIZATION_CODE
  || process.env.NUXT_PUBLIC_DEMO_ORGANIZATION
  || ''

export default defineNuxtConfig({
  runtimeConfig: { public: { organizationCode: defaultOrganizationCode } },
  piniaPluginPersistedstate: { key: \`\${defaultOrganizationCode}:%id\` },
})
`);

  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.code).toBe("NUXT0090");
  expect(result.diagnostics[0]?.why).toContain("piniaPluginPersistedstate.key");
  expect(result.diagnostics[0]?.why).toContain("runtimeConfig.public.organizationCode");
});

test.each([
  [
    "a direct read",
    `runtimeConfig: { public: { directusUrl: '' } },
  apollo: { clients: { default: { httpEndpoint: process.env.NUXT_PUBLIC_DIRECTUS_URL + '/graphql' } } },`,
  ],
  [
    "a computed member read",
    `runtimeConfig: { public: { directusUrl: '' } },
  apollo: { clients: { default: { httpEndpoint: process.env['NUXT_PUBLIC_DIRECTUS_URL'] } } },`,
  ],
  [
    "a NITRO_ variable declared by Nitro",
    `nitro: { runtimeConfig: { apiSecret: '' } },
  myModule: { secret: process.env.NITRO_API_SECRET },`,
  ],
  [
    "an option inside an array",
    `runtimeConfig: { public: { siteUrl: '' } },
  modules: [['some-module', { url: process.env.NUXT_PUBLIC_SITE_URL }]],`,
  ],
])("reports %s", async (_name, properties) => {
  const result = await run(`export default defineNuxtConfig({
  ${properties}
})`);

  expect(result.diagnostics).toHaveLength(1);
});

test("does not report a Nitro variable for root Nuxt runtimeConfig", async () => {
  const result = await run(`export default defineNuxtConfig({
  runtimeConfig: { apiSecret: '' },
  myModule: { secret: process.env.NITRO_API_SECRET },
})`);

  expect(result.diagnostics).toHaveLength(0);
});

test.each([
  [
    "reads inside runtimeConfig",
    `runtimeConfig: { public: { directusUrl: process.env.NUXT_PUBLIC_DIRECTUS_URL } },
  $production: { runtimeConfig: { public: { directusUrl: process.env.NUXT_PUBLIC_DIRECTUS_URL } } },
  nitro: { runtimeConfig: { directusUrl: process.env.NUXT_DIRECTUS_URL } },`,
  ],
  [
    "a fallback to a build-time variable",
    `runtimeConfig: { public: { appVersion: '' } },
  mcp: { version: process.env.NUXT_PUBLIC_APP_VERSION || process.env.APP_VERSION || '0.0.0' },`,
  ],
  [
    "a NUXT_ variable that no runtimeConfig key declares",
    `runtimeConfig: { public: { apiBase: '' } },
  uiPro: { license: process.env.NUXT_UI_PRO_LICENSE },`,
  ],
  [
    "process.env passed as a whole",
    `runtimeConfig: { public: { directusUrl: '' } },
  apollo: { endpoint: resolveEndpoint(process.env, process.env.NUXT_PUBLIC_DIRECTUS_URL) },`,
  ],
  [
    "reads inside hook functions",
    `runtimeConfig: { public: { directusUrl: '' } },
  hooks: { 'nitro:config'(config) { config.url = process.env.NUXT_PUBLIC_DIRECTUS_URL } },`,
  ],
  [
    "non-runtime variables",
    `runtimeConfig: { public: { directusUrl: '' } },
  nitro: { preset: process.env.NITRO_PRESET_NAME_UNUSED ?? process.env.DEPLOY_PRESET },
  devtools: { enabled: process.env.NODE_ENV !== 'production' },`,
  ],
  [
    "a Nitro variable unrelated to Nuxt runtimeConfig",
    `runtimeConfig: { apiSecret: '' },
  myModule: { secret: process.env.NITRO_OTHER_SECRET },`,
  ],
])("does not report %s", async (_name, properties) => {
  const result = await run(`export default defineNuxtConfig({
  ${properties}
})`);

  expect(result.diagnostics).toHaveLength(0);
});

test.each([
  `import { env as process } from "node:process"`,
  `import * as process from "node:process"`,
])("does not treat a non-default node:process import as global", async (statement) => {
  const result = await run(`${statement}
export default defineNuxtConfig({
  runtimeConfig: { public: { apiBase: '' } },
  module: { endpoint: process.env.NUXT_PUBLIC_API_BASE },
})`);

  expect(result.diagnostics).toHaveLength(0);
});

test("allows the default node:process import", async () => {
  const result = await run(`import process from "node:process"
export default defineNuxtConfig({
  runtimeConfig: { public: { apiBase: '' } },
  module: { endpoint: process.env.NUXT_PUBLIC_API_BASE },
})`);

  expect(result.diagnostics).toHaveLength(1);
});

test("does not report a fallback through a top-level binding", async () => {
  const result = await run(`
const engineUrl = process.env.NUXT_PUBLIC_ENGINE_URL
  || process.env.QUIVER_ENGINE_URL
  || ''

export default defineNuxtConfig({
  runtimeConfig: { public: { engineUrl } },
  openFetch: { clients: { api: { baseURL: engineUrl } } },
})
`);

  expect(result.diagnostics).toHaveLength(0);
});

test("only checks nuxt.config files", async () => {
  const result = await run(
    `export default defineNuxtConfig({
  runtimeConfig: { public: { directusUrl: '' } },
  apollo: { endpoint: process.env.NUXT_PUBLIC_DIRECTUS_URL },
})`,
    "config/other.config.ts",
  );

  expect(result.diagnostics).toHaveLength(0);
});

test("does not treat a module option named runtimeConfig as Nuxt runtime config", async () => {
  const result = await run(`export default defineNuxtConfig({
  myModule: { runtimeConfig: { foo: '' } },
  other: { value: process.env.NUXT_FOO },
})`);

  expect(result.diagnostics).toHaveLength(0);
});

test.each([
  ["$production", `$production: { runtimeConfig: { foo: '' } },`],
  ["$staging", `$staging: { runtimeConfig: { foo: '' } },`],
  ["$env", `$env: { staging: { runtimeConfig: { foo: '' } } },`],
  ["nitro", `nitro: { runtimeConfig: { foo: '' } },`],
])("reads runtime config keys declared under %s", async (_name, declaration) => {
  const result = await run(`export default defineNuxtConfig({
  ${declaration}
  other: { value: process.env.${_name === "nitro" ? "NITRO" : "NUXT"}_FOO },
})`);

  expect(result.diagnostics).toHaveLength(1);
});

test("does not report a callback binding that reads the variable when it runs", async () => {
  const result = await run(`
const configure = () => process.env.NUXT_PUBLIC_API_BASE
function onReady() { return process.env.NUXT_PUBLIC_API_BASE }

export default defineNuxtConfig({
  runtimeConfig: { public: { apiBase: '' } },
  hooks: { ready: configure, 'app:resolve': onReady },
  myModule: { resolve: [configure] },
})
`);

  expect(result.diagnostics).toHaveLength(0);
});

test("reports a function binding called while nuxt.config loads", async () => {
  const result = await run(`
function apiBase() { return process.env.NUXT_PUBLIC_API_BASE }

export default defineNuxtConfig({
  runtimeConfig: { public: { apiBase: '' } },
  myModule: { endpoint: apiBase() + '/graphql' },
})
`);

  expect(result.diagnostics).toHaveLength(1);
});

test("reports through a config bound to a variable before export", async () => {
  const result = await run(`
const config = defineNuxtConfig({
  runtimeConfig: { public: { apiBase: '' } },
  myModule: { endpoint: process.env.NUXT_PUBLIC_API_BASE },
})
export default config
`);

  expect(result.diagnostics).toHaveLength(1);
});

test("reports a read spread into a build option", async () => {
  const result = await run(`
const opts = { endpoint: process.env.NUXT_PUBLIC_API_URL }

export default defineNuxtConfig({
  runtimeConfig: { public: { apiUrl: '' } },
  apollo: { ...opts },
})
`);

  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.why).toContain("apollo.endpoint");
});

test.each([
  [
    "a shadowing declaration inside an inline function",
    `endpoint: (() => { const apiBase = 'fixed'; return apiBase })(),`,
  ],
  ["a callback returned from a called function", `endpoint: deferred(),`],
  ["a parameter that shadows a top-level binding", `endpoint: withBase('fixed'),`],
  ["a callback nested in a bound object", `hooks: handlers,`],
])("does not report %s", async (_name, option) => {
  const result = await run(`
const apiBase = process.env.NUXT_PUBLIC_API_BASE
function deferred() { return () => process.env.NUXT_PUBLIC_API_BASE }
function withBase(apiBase) { return apiBase + '/graphql' }
const handlers = { ready: () => process.env.NUXT_PUBLIC_API_BASE }

export default defineNuxtConfig({
  runtimeConfig: { public: { apiBase: '' } },
  myModule: { ${option} },
})
`);

  expect(result.diagnostics).toHaveLength(0);
});

test("reports a module option that is itself named runtimeConfig", async () => {
  const result = await run(`export default defineNuxtConfig({
  runtimeConfig: { foo: '' },
  myModule: { runtimeConfig: { endpoint: process.env.NUXT_FOO } },
})`);

  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.why).toContain("myModule.runtimeConfig.endpoint");
});

test("does not report reads from a local process binding", async () => {
  const result = await run(`
const process = { env: { NUXT_PUBLIC_API_BASE: 'fixed' } }

export default defineNuxtConfig({
  runtimeConfig: { public: { apiBase: '' } },
  myModule: { endpoint: process.env.NUXT_PUBLIC_API_BASE },
})
`);

  expect(result.diagnostics).toHaveLength(0);
});

test("reads runtime config keys introduced through a spread", async () => {
  const result = await run(`
const defaults = { public: { apiBase: '' } }

export default defineNuxtConfig({
  runtimeConfig: { ...defaults },
  myModule: { endpoint: process.env.NUXT_PUBLIC_API_BASE },
})
`);

  expect(result.diagnostics).toHaveLength(1);
});

test("reports a read inside an array spread into a build option", async () => {
  const result = await run(`
const extra = [['some-module', { url: process.env.NUXT_PUBLIC_SITE_URL }]]

export default defineNuxtConfig({
  runtimeConfig: { public: { siteUrl: '' } },
  modules: ['other', ...extra],
})
`);

  expect(result.diagnostics).toHaveLength(1);
});

test.each([
  ["a module shim", `import process from './process-shim'`, 0],
  ["node:process", `import process from 'node:process'`, 1],
])("handles process imported from %s", async (_name, importLine, count) => {
  const result = await run(`${importLine}

export default defineNuxtConfig({
  runtimeConfig: { public: { apiBase: '' } },
  myModule: { endpoint: process.env.NUXT_PUBLIC_API_BASE },
})
`);

  expect(result.diagnostics).toHaveLength(count);
});

test.each([
  ["version2URL", "NUXT_VERSION2URL"],
  ["siteURL", "NUXT_SITE_URL"],
  ["oauth2ClientId", "NUXT_OAUTH2_CLIENT_ID"],
])("maps runtimeConfig.%s to %s like Nitro", async (key, name) => {
  const result = await run(`export default defineNuxtConfig({
  runtimeConfig: { ${key}: '' },
  myModule: { value: process.env.${name} },
})`);

  expect(result.diagnostics).toHaveLength(1);
});

test("wolfstar-project/wolfstar.rocks nuxt.config.ts:555 proxies only in development", async () => {
  const result = await run(`export default defineNuxtConfig({
  runtimeConfig: { public: { apiBaseUrl: '' } },
  nitro: {
    devProxy: { '/__bot-api': { target: process.env.NUXT_PUBLIC_API_BASE_URL || 'http://localhost:8282', changeOrigin: true } },
    routeRules: { '/__bot-api': { proxy: process.env.NUXT_PUBLIC_API_BASE_URL } },
  },
  devServer: { host: process.env.NUXT_PUBLIC_API_BASE_URL },
  vite: { server: { origin: process.env.NUXT_PUBLIC_API_BASE_URL } },
})`);
  expect(result.diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining("nitro.routeRules./__bot-api.proxy"),
  ]);
});

test("Rule-34/App nuxt.config.ts:111 spreads conditional resource hints", async () => {
  const result = await run(`
function getExternalOrigin(value) {
  const url = value ? URL.parse(value) : null
  return url?.origin
}
const externalApiOrigin = getExternalOrigin(process.env.NUXT_PUBLIC_API_URL)
const resourceHints = [
  ...(externalApiOrigin
    ? [{ rel: 'preconnect', href: externalApiOrigin }, { rel: 'dns-prefetch', href: externalApiOrigin }]
    : [])
]
export default defineNuxtConfig({
  app: { head: { link: [{ rel: 'icon', href: '/favicon.ico' }, ...resourceHints] } },
  runtimeConfig: { public: { apiUrl: undefined } },
})`);
  expect(result.diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining("app.head.link reads NUXT_PUBLIC_API_URL"),
  ]);
});

test("harlan-zw/requestindexing.com nuxt.config.ts:325 sets a Worker runtime variable", async () => {
  const result = await run(`export default defineNuxtConfig({
  runtimeConfig: { googleIndexing: { clientId: '' } },
  $production: {
    nitro: { cloudflare: { wrangler: {
      vars: { NUXT_GOOGLE_INDEXING_CLIENT_ID: process.env.NUXT_GOOGLE_INDEXING_CLIENT_ID || '' },
      name: process.env.NUXT_GOOGLE_INDEXING_CLIENT_ID,
    } } },
  },
})`);
  expect(result.diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining("wrangler.name reads NUXT_GOOGLE_INDEXING_CLIENT_ID"),
  ]);
});

test.each([
  ["top-level", "vars: workerVars"],
  ["named", "env: { 'staging.eu': { vars: workerVars } }"],
])("matches the destination binding in %s Wrangler vars", async (_scope, vars) => {
  const result = await run(`
const workerVars = {
  NUXT_PUBLIC_API_URL: process.env.NUXT_PUBLIC_API_URL || '',
  UPSTREAM_URL: process.env.NUXT_PUBLIC_API_URL || '',
  NUXT_PUBLIC_OTHER_URL: process.env.NUXT_PUBLIC_OTHER_URL || process.env.NUXT_PUBLIC_API_URL,
}
export default defineNuxtConfig({
  runtimeConfig: { public: { apiUrl: '', otherUrl: '' } },
  nitro: { cloudflare: { wrangler: {
    ${vars},
    name: process.env.NUXT_PUBLIC_API_URL,
  } } },
})`);
  expect(result.diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining("UPSTREAM_URL reads NUXT_PUBLIC_API_URL"),
    expect.stringContaining("NUXT_PUBLIC_OTHER_URL reads NUXT_PUBLIC_API_URL"),
    expect.stringContaining("wrangler.name reads NUXT_PUBLIC_API_URL"),
  ]);
});

test("skips development options inside direct custom overrides", async () => {
  const result = await run(`export default defineNuxtConfig({
  runtimeConfig: { public: { apiUrl: '' } },
  $staging: {
    nitro: { devProxy: { '/api': { target: process.env.NUXT_PUBLIC_API_URL } } },
    app: { cdnURL: process.env.NUXT_PUBLIC_API_URL },
  },
})`);
  expect(result.diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining("$staging.app.cdnURL reads NUXT_PUBLIC_API_URL"),
  ]);
});

test.each([
  ["$staging", "$production"],
  ["$env.staging", "$production"],
  ["$staging", "$env.production"],
])("does not match runtime config in %s with build options in %s", async (declaration, option) => {
  const result = await run(`export default defineNuxtConfig({
  ${environmentOverride(declaration, "runtimeConfig: { public: { cdn: '' } }")},
  ${environmentOverride(option, "app: { cdnURL: process.env.NUXT_PUBLIC_CDN }")},
})`);

  expect(result.diagnostics).toHaveLength(0);
});

test.each([
  ["$staging", "$staging"],
  ["$env.staging", "$staging"],
  ["$staging", "$env.staging"],
])("matches runtime config in %s with build options in %s", async (declaration, option) => {
  const config = "nitro: { runtimeConfig: { cdn: '' } }";
  const buildOption = "app: { cdnURL: process.env.NITRO_CDN }";
  const properties =
    declaration === option
      ? environmentOverride(declaration, `${config}, ${buildOption}`)
      : `${environmentOverride(declaration, config)}, ${environmentOverride(option, buildOption)}`;
  const result = await run(`export default defineNuxtConfig({ ${properties} })`);

  expect(result.diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining(`${option}.app.cdnURL reads NITRO_CDN`),
  ]);
});

function environmentOverride(path: string, properties: string): string {
  return path.startsWith("$env.")
    ? `$env: { ${path.slice("$env.".length)}: { ${properties} } }`
    : `${path}: { ${properties} }`;
}

test.each([true, false])("only checks the reachable branch of a %s spread", async (condition) => {
  const result = await run(`export default defineNuxtConfig({
  runtimeConfig: { public: { apiUrl: '', otherUrl: '' } },
  app: { head: { link: [...(${condition}
    ? [{ href: process.env.NUXT_PUBLIC_API_URL }]
    : [{ href: process.env.NUXT_PUBLIC_OTHER_URL }])] } },
})`);
  expect(result.diagnostics.map(({ why }) => why)).toEqual([
    expect.stringContaining(
      `app.head.link.href reads ${condition ? "NUXT_PUBLIC_API_URL" : "NUXT_PUBLIC_OTHER_URL"}`,
    ),
  ]);
});
