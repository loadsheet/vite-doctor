import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noProcessEnvInServer } from "../../../src/rule-packs/nitro/rules/no-process-env-in-server.ts";

test("reports process.env reads in server routes", async () => {
  const result = await runRuleFixture({
    framework: "nitro",
    rule: noProcessEnvInServer,
    files: {
      "server/api/mail.post.ts": `export default defineEventHandler(() => ({ from: process.env.MAIL_FROM, all: process.env }))`,
    },
  });

  expect(result.diagnostics.map((diagnostic) => diagnostic.why)).toEqual([
    "process.env.MAIL_FROM is read directly in Nitro server code.",
    "process.env is read directly in Nitro server code.",
  ]);
});

test.each(["node:process", "process"])(
  "reports environment reads through default and namespace imports from %s",
  async (source) => {
    const result = await runRuleFixture({
      framework: "nitro",
      rule: noProcessEnvInServer,
      files: {
        "server/utils/default.ts": `import process from '${source}'
export const from = process.env.MAIL_FROM
export function format(process: { env: string }) { return process.env.toUpperCase() }`,
        "server/utils/namespace.ts": `import * as process from '${source}'
export const from = process.env.MAIL_FROM
{ const process = { env: { MAIL_FROM: 'local' } }; console.log(process.env.MAIL_FROM) }`,
      },
    });

    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "NITRO0026",
      "NITRO0026",
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.why)).toEqual([
      "process.env.MAIL_FROM is read directly in Nitro server code.",
      "process.env.MAIL_FROM is read directly in Nitro server code.",
    ]);
  },
);

test("allows NODE_ENV and code outside the server", async () => {
  const result = await runRuleFixture({
    framework: "nitro",
    rule: noProcessEnvInServer,
    files: {
      "server/api/mode.get.ts": `export default defineEventHandler(() => process.env.NODE_ENV)`,
      "scripts/seed.ts": `console.log(process.env.DATABASE_URL)`,
    },
  });

  expect(result.diagnostics).toHaveLength(0);
});

test.each(["utils", "server/utils", "plugins", "server/plugins"])(
  "reports standalone Nitro environment reads in %s",
  async (directory) => {
    const result = await runRuleFixture({
      framework: "nitro",
      rule: noProcessEnvInServer,
      files: { [`${directory}/mail.ts`]: `export const from = process.env.MAIL_FROM` },
    });
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["NITRO0026"]);
  },
);

test("allows pure environment writes and deletions but reports read-modify-write access", async () => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: noProcessEnvInServer,
    files: {
      "server/plugins/timezone.ts": `process.env.TZ = 'Etc/UTC'
delete process.env.OLD_SETTING
process.env = {}
process.env.COUNT += '1'
process.env.COUNT++
process.env.TZ = process.env.DEFAULT_TZ`,
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.why)).toEqual([
    "process.env.COUNT is read directly in Nitro server code.",
    "process.env.COUNT is read directly in Nitro server code.",
    "process.env.DEFAULT_TZ is read directly in Nitro server code.",
  ]);
});

test("ignores shadowed process identifiers and build-time files", async () => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: noProcessEnvInServer,
    files: {
      "server/utils/format.ts": `export function format(process: { env: string }) { return process.env.toUpperCase() }`,
      "server/utils/imported.ts": `import process from './settings'; export const from = process.env.MAIL_FROM`,
      "server/utils/namespace.ts": `import * as process from './settings'; export const from = process.env.MAIL_FROM`,
      "nuxt.config.ts": `export default defineNuxtConfig({ runtimeConfig: { mailFrom: process.env.MAIL_FROM } })`,
      "scripts/seed.ts": `console.log(process.env.DATABASE_URL)`,
    },
  });
  expect(result.diagnostics).toHaveLength(0);
});

test("exempts only statically named NODE_ENV reads", async () => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: noProcessEnvInServer,
    files: {
      "server/utils/mode.ts": `const NODE_ENV = 'MAIL_FROM'
console.log(process.env.NODE_ENV, process.env['NODE_ENV'])
console.log(process.env[NODE_ENV], process.env['MAIL_FROM'])`,
    },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.why)).toEqual([
    "process.env is read directly in Nitro server code.",
    "process.env.MAIL_FROM is read directly in Nitro server code.",
  ]);
});

test.each<{ name: string; files: Record<string, string>; expected?: string[] }>([
  {
    name: "chronosis/kanji-map server/utils/db.ts:24",
    files: {
      "server/utils/db.ts": `export function getDatabasePath(): string {
  try {
    const config = useRuntimeConfig()
    return String(config.databasePath || './data/kanji-map.sqlite')
  } catch {
    return process.env.DATABASE_PATH || './data/kanji-map.sqlite'
  }
}`,
    },
  },
  {
    name: "taovc/pr-cockpit server/plugins/automation.ts:21",
    files: {
      "nuxt.config.ts": `export default defineNuxtConfig({
  runtimeConfig: { automationEnabled: process.env.AUTOMATION_ENABLED !== 'false' }
})`,
      "server/plugins/automation.ts": `export default defineNitroPlugin((nitroApp) => {
  const cfg = useRuntimeConfig()
  if ((cfg.automationEnabled as any) === false || process.env.AUTOMATION_ENABLED === 'false') return
})`,
    },
  },
  {
    name: "nuxt/nuxt.com server/utils/team.ts:43",
    files: {
      "server/utils/team.ts": `export async function getExtraAdminLogins() {
  const fromEnv = process.env.VERCEL_ENV === 'production'
    ? []
    : parseGithubLogins(process.env.NUXT_ADMIN_GITHUB_LOGINS)
  return fromEnv
}`,
    },
    expected: ["process.env.NUXT_ADMIN_GITHUB_LOGINS is read directly in Nitro server code."],
  },
  {
    name: "NeoTamia/docs server/utils/docs-search/embeddings.ts:12",
    files: {
      "package.json": JSON.stringify({
        dependencies: { nuxt: "^4.0.0" },
        scripts: {
          "docs:index": "tsx --tsconfig scripts/tsconfig.json scripts/build-docs-index.ts",
        },
      }),
      "scripts/build-docs-index.ts": `import { resolveModelCacheDirectory } from '../server/utils/docs-search/embeddings'
console.log(resolveModelCacheDirectory(process.cwd()))`,
      "server/utils/docs-search/embeddings.ts": `import { resolve } from 'node:path'
export function resolveModelCacheDirectory(root = process.cwd()): string {
  if (process.env.DOCS_SEARCH_MODEL_CACHE) return resolve(process.env.DOCS_SEARCH_MODEL_CACHE)
  return resolve(root, '.model-cache')
}
export function readServerSetting() { return process.env.MAIL_FROM }`,
    },
    expected: ["process.env.MAIL_FROM is read directly in Nitro server code."],
  },
  {
    name: "wolfstar-project/wolfstar.rocks server/database/prisma.ts:79",
    files: {
      "server/database/prisma.ts": `import { runtime } from "std-env";
export const db: Database =
  runtime === "workerd"
    ? requestScopedDatabase()
    : createDatabase(process.env.DATABASE_URL || undefined);
export function createOtherDatabase() {
  const runtime = readRuntime();
  return runtime === "workerd" ? requestScopedDatabase() : createDatabase(process.env.OTHER_DB);
}`,
    },
    expected: ["process.env.OTHER_DB is read directly in Nitro server code."],
  },
  {
    name: "thunfisch987/otaku-dashboard server/routes/dev/login.get.ts:70",
    files: {
      "server/routes/dev/login.get.ts": `export default defineEventHandler(async (event) => {
  const siteUrl = process.env.NUXT_PUBLIC_SITE_URL ?? process.env.SITE_URL;
  if (!import.meta.dev || process.env.ENABLE_DEV_TOOLS !== 'true' || isProductionSite(siteUrl)) {
    throw createError({ statusCode: 404, statusMessage: 'Not Found' });
  }
  const email = process.env.DEV_AUTH_EMAIL?.trim();
  const password = process.env.DEV_AUTH_PASSWORD;
  return lookupUser(email, password);
});`,
    },
    expected: [
      "process.env.NUXT_PUBLIC_SITE_URL is read directly in Nitro server code.",
      "process.env.SITE_URL is read directly in Nitro server code.",
    ],
  },
  {
    name: "abeldotam/bmad-viewer server/utils/session.ts:13",
    files: {
      "server/plugins/session.ts": `import { ensureSessionPassword } from '../utils/session'
export default defineNitroPlugin(() => ensureSessionPassword())`,
      "server/utils/session.ts": `import { randomBytes } from 'node:crypto'
export function ensureSessionPassword(): void {
  if (!process.env.NUXT_SESSION_PASSWORD) {
    process.env.NUXT_SESSION_PASSWORD = randomBytes(32).toString('base64')
  }
}
export function needsAlternatePassword() {
  if (!process.env.NUXT_SESSION_PASSWORD) {
    process.env.SESSION_PASSWORD_MISSING = '1'
  }
}`,
    },
    expected: ["process.env.NUXT_SESSION_PASSWORD is read directly in Nitro server code."],
  },
])(
  "$name keeps runtime-config advice for application settings",
  async ({ files, expected = [] }) => {
    const { diagnostics } = await runRuleFixture({
      framework: "nuxt",
      rule: noProcessEnvInServer,
      files,
    });
    expect(diagnostics.map((diagnostic) => diagnostic.why)).toEqual(expected);
  },
);

test("EuphoriaDevelopmentOrg/NitroCraft src/routes/index.get.ts:8 honors Nitro srcDir", async () => {
  const { diagnostics } = await runRuleFixture({
    framework: "nitro",
    rule: noProcessEnvInServer,
    files: {
      "nitro.config.ts": `import { defineNitroConfig } from "nitropack/config";
export default defineNitroConfig({ preset: "node-server", srcDir: "src" });`,
      "src/routes/index.get.ts": `function resolveSiteUpdatedAt(): string {
  const raw = String(process.env.SITE_UPDATED_AT || "").trim();
  if (!raw) return new Date().toISOString();
  return new Date(raw).toISOString();
}
export default defineEventHandler(() => resolveSiteUpdatedAt());`,
      "routes/stale.get.ts": `export default defineEventHandler(() => process.env.STALE_SETTING)`,
    },
  });
  expect(diagnostics.map((diagnostic) => diagnostic.why)).toEqual([
    "process.env.SITE_UPDATED_AT is read directly in Nitro server code.",
  ]);
});
