import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildNuxt, loadNuxt } from "nuxt/kit";
import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import nuxtDoctorModule from "../../../src/rule-packs/nuxt/module.ts";
import { asyncDataHandlerPure } from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

const page = (request: string) => `<script setup lang="ts">
const props = defineProps<{ name: string }>()
const { data } = useAsyncData(async () => {
  const { html } = await $fetch(${request}, {
    method: 'POST',
    body: { name: props.name, pretty: true },
  })
  return html
})
</script>`;

async function findings(files: Record<string, string>) {
  const result = await runRuleFixture({ rule: asyncDataHandlerPure, framework: "nuxt", files });
  return result.diagnostics.map(({ severity, confidence, message }) => ({
    severity,
    confidence,
    message,
  }));
}

const readOnlyRender = `import { z } from 'zod'
const schema = z.object({ name: z.string(), pretty: z.boolean().optional() })
export default defineEventHandler(async (event) => {
  const { name, pretty } = await readValidatedBody(event, (body) => schema.parse(body))
  const template = await useStorage('assets:emails').getItem(\`\${name}.html\`)
  if (!template) throw createError({ statusCode: 404, statusMessage: 'Unknown template' })
  const html = String(template).replaceAll('{{pretty}}', pretty ? 'yes' : 'no')
  return { html, subject: name.trim() }
})`;

test("skips a POST whose same-app handler only validates, reads storage and returns", async () => {
  expect(
    await findings({
      "app/components/EmailTemplateViewer.vue": page("'/api/render'"),
      "server/api/render.post.ts": readOnlyRender,
    }),
  ).toEqual([]);
});

test("follows a same-origin useRequestURL() prefix to the handler", async () => {
  expect(
    await findings({
      "app/components/EmailTemplateViewer.vue": page("`${url.origin}/api/render`").replace(
        "const props",
        "const url = useRequestURL()\nconst props",
      ),
      "server/api/render.post.ts": readOnlyRender,
    }),
  ).toEqual([]);
});

test("handler evidence outranks a write-like path segment", async () => {
  expect(
    await findings({
      "app/components/Preview.vue": page("'/api/preview/run'"),
      "server/api/preview/run.ts": `export default defineEventHandler(async (event) => {
  const body = await readBody(event)
  return { html: \`<p>\${body.name}</p>\` }
})`,
    }),
  ).toEqual([]);
});

test.each([
  [
    "useStorage().setItem()",
    `export default defineEventHandler(async (event) => {
  const body = await readBody(event)
  const storage = useStorage('data')
  await storage.setItem(\`renders:\${body.name}\`, Date.now())
  return { html: '' }
})`,
  ],
  [
    "hubDatabase().prepare().run()",
    `import { hubDatabase } from '@nuxthub/core/runtime/database'
export default defineEventHandler(async (event) => {
  const { name } = await readBody(event)
  await hubDatabase().prepare('INSERT INTO renders (name) VALUES (?1)').bind(name).run()
  return { html: '' }
})`,
  ],
  [
    "useDrizzle().insert()",
    `import { useDrizzle } from '@nuxthub/core/runtime/database'
export default defineEventHandler(async (event) => {
  const { name } = await readBody(event)
  await useDrizzle().insert(tables.renders).values({ name })
  return { html: '' }
})`,
  ],
  [
    "writeFile()",
    `import { writeFile } from 'node:fs/promises'
export default defineEventHandler(async (event) => {
  const { name } = await readBody(event)
  await writeFile(\`/tmp/\${name}.html\`, '')
  return { html: '' }
})`,
  ],
  [
    "writeFile()",
    `import { writeFile } from 'node:fs/promises'
async function persist<T>(value: T) { await writeFile('/tmp/render.html', String(value)) }
export default defineEventHandler(async (event) => {
  const { name } = await readBody(event)
  await (persist<string>)(name)
  return { html: '' }
})`,
  ],
])("reports a POST whose handler writes with %s as a proven write", async (label, handler) => {
  expect(
    await findings({
      "app/components/Preview.vue": page("'/api/render'"),
      "server/api/render.post.ts": handler,
    }),
  ).toEqual([
    {
      severity: "error",
      confidence: "heuristic-high",
      message: `This async-data handler sends a POST $fetch() request to server/api/render.post.ts, which writes with ${label}, and the write can replay.`,
    },
  ]);
});

const possibleWrite = {
  severity: "warn",
  confidence: "heuristic-medium",
  message: "This async-data handler sends a POST $fetch() request that may write and can replay.",
};

const preview = { "app/components/Preview.vue": page("'/api/render'") };
const handler = (body: string) => `export default defineEventHandler(async (event) => { ${body} })`;
const storageWrite = "useStorage('data').setItem('key', 'value')";

test.each([
  ["'SELECT 1'", "'INSERT INTO renders VALUES (1)'", "error"],
  ["'INSERT INTO renders VALUES (1)'", "'SELECT 1'", "error"],
  ["'SELECT 1'", "'SELECT 2'", undefined],
  ["'SELECT 1'", "query.sql", "warn"],
])(
  "preserves prepared statement effects across branches (%s, %s)",
  async (left, right, severity) => {
    const source = `import { useDatabase } from 'nitropack/runtime'; ${handler(`
    const query = getQuery(event)
    const db = useDatabase()
    const stmt = query.preview ? db.prepare(${left}) : db.prepare(${right})
    return stmt.run()
  `)}`;
    const diagnostics = await findings({ ...preview, "server/api/render.post.ts": source });
    expect(diagnostics.map((diagnostic) => diagnostic.severity)).toEqual(
      severity ? [severity] : [],
    );
  },
);

test.each([
  ["INSERT INTO renders VALUES (1)", "warn"],
  ["SELECT 2", undefined],
])("does not assume a prepared assignment reaches execution (%s)", async (sql, severity) => {
  const source = `import { useDatabase } from 'nitropack/runtime'; ${handler(`
    const db = useDatabase()
    let stmt = db.prepare('SELECT 1')
    if (getQuery(event).preview) {
      stmt = db.prepare('${sql}')
      return 'preview'
    }
    return stmt.run()
  `)}`;
  const diagnostics = await findings({ ...preview, "server/api/render.post.ts": source });
  expect(diagnostics.map((diagnostic) => diagnostic.severity)).toEqual(severity ? [severity] : []);
});

test("captures dispatch after a Nuxt production build", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-post-dispatch-"));
  const cwd = process.cwd();
  let nuxt: Awaited<ReturnType<typeof loadNuxt>> | undefined;
  try {
    symlinkSync(
      fileURLToPath(new URL("../../../node_modules", import.meta.url)),
      join(root, "node_modules"),
      "junction",
    );
    const files = {
      "package.json": JSON.stringify({ type: "module", dependencies: { nuxt: "^4.0.0" } }),
      "app/app.vue": "<template><div>Preview</div></template>",
      "server/api/render.post.ts": "export default defineEventHandler(() => 'preview')",
    };
    for (const [file, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), source);
    }
    process.chdir(root);
    nuxt = await loadNuxt({
      cwd: root,
      dev: false,
      overrides: { telemetry: false, modules: [nuxtDoctorModule] },
    });
    await buildNuxt(nuxt);
    const manifest = JSON.parse(readFileSync(join(root, ".nuxt/doctor.manifest.json"), "utf8"));
    expect(manifest.resolvedServerHandlers).toContainEqual({
      route: "/api/render",
      method: "post",
      middleware: false,
      file: "server/api/render.post.ts",
    });
    expect(manifest.serverDispatchCaptured).toBe(true);
  } finally {
    process.chdir(cwd);
    try {
      await nuxt?.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test.each([
  [
    "an uncalled nested helper",
    handler(`function save() { return ${storageWrite} } return 'preview'`),
  ],
  [
    "a skipped default when a template literal is supplied",
    handler(`function render(value = ${storageWrite}) { return value } return render(\`preview\`)`),
  ],
  [
    "a skipped default containing a helper call",
    handler(
      `function save() { return ${storageWrite} } function render(value = save()) { return value } return render('preview')`,
    ),
  ],
  [
    "SQL text in a string method",
    handler("return String('preview').replace('UPDATE users SET', 'redacted')"),
  ],
  [
    "a statement that is only prepared",
    `import { useDatabase } from 'nitropack/runtime'; ${handler("useDatabase().prepare('INSERT INTO renders VALUES (1)'); return 'preview'")}`,
  ],
])("does not mistake %s for a write", async (_, source) => {
  expect(await findings({ ...preview, "server/api/render.post.ts": source })).toEqual([]);
});

test.each([
  [
    "a called nested helper",
    handler(`function save() { return ${storageWrite} } return save()`),
    "useStorage().setItem()",
  ],
  [
    "a called helper's default parameter",
    `function save(value = ${storageWrite}) { return value }\n${handler("return save()")}`,
    "useStorage().setItem()",
  ],
  [
    "a helper default reached by explicit undefined after a supplied call",
    handler(
      `function save(value = ${storageWrite}) { return value } save('preview'); return save(undefined)`,
    ),
    "useStorage().setItem()",
  ],
  [
    "event fetch",
    handler("return event.$fetch('/api/draft', { method: 'PATCH' })"),
    "a PATCH event.$fetch()",
  ],
  [
    "a cookie header",
    handler("setResponseHeader(event, 'sEt-CoOkIe', 'session=value')"),
    "setResponseHeader()",
  ],
  [
    "a storage handle in an object",
    handler(
      `const services = { storage: useStorage('data') }; return services.storage.setItem('key', 'value')`,
    ),
    "useStorage().setItem()",
  ],
])("recognizes %s as a write", async (_, source, label) => {
  expect(await findings({ ...preview, "server/api/render.post.ts": source })).toEqual([
    expect.objectContaining({ severity: "error", message: expect.stringContaining(label) }),
  ]);
});

test.each([
  [
    "a computed `as const` key",
    handler(
      `const services = { ["storage" as const]: useStorage('data') }; return services["storage" as const].setItem('key', 'value')`,
    ),
    "useStorage().setItem()",
  ],
  [
    "a template-literal method key",
    handler("return useStorage('data')[`setItem`]('key', 'value')"),
    "useStorage().setItem()",
  ],
  [
    "a `satisfies` fetch method",
    handler("return $fetch('/api/draft', { method: 'DELETE' satisfies string })"),
    "a DELETE $fetch()",
  ],
  [
    "a computed template-literal header",
    handler("setResponseHeaders(event, { [`set-cookie`]: 'session=value' })"),
    "setResponseHeaders()",
  ],
  [
    "a quoted handler key",
    "export default defineEventHandler({ 'handler': async () => useStorage('data').setItem('key', 'value') })",
    "useStorage().setItem()",
  ],
  [
    "an optional-chained storage call",
    handler("return useStorage('data')?.setItem('key', 'value')"),
    "useStorage().setItem()",
  ],
])("recognizes a write through %s", async (_, source, label) => {
  expect(await findings({ ...preview, "server/api/render.post.ts": source })).toEqual([
    expect.objectContaining({ severity: "error", message: expect.stringContaining(label) }),
  ]);
});

test.each([
  [
    "static proxy rules",
    {
      "nuxt.config.ts":
        "export default defineNuxtConfig({ routeRules: { '/api/**': { proxy: '/api/draft' } } })",
    },
  ],
  ["server middleware", { "server/middleware/intercept.ts": handler("return 'intercepted'") }],
  [
    "an unknown tag receiving SQL text",
    {
      "server/api/render.post.ts": `import { tag } from '../util'; ${handler("return tag`UPDATE users SET name = 'preview'`")}`,
    },
  ],
  [
    "a callback whose invocation is unknown",
    { "server/api/render.post.ts": handler(`return [1].map(() => ${storageWrite})`) },
  ],
  [
    "a default calling a writer when the argument may be undefined",
    {
      "server/api/render.post.ts": handler(
        `function save() { return ${storageWrite} } function render(value = save()) { return value } return render(getQuery(event).value)`,
      ),
    },
  ],
  [
    "a destructured property default when the property may be undefined",
    {
      "server/api/render.post.ts": handler(
        `function render({ value = ${storageWrite} }) { return value } return render(getQuery(event))`,
      ),
    },
  ],
  [
    "a project-defined server auto-import",
    { "server/utils/readBody.ts": `export const readBody = () => ${storageWrite}` },
  ],
  [
    "a local fetch binding",
    {
      "app/components/Preview.vue": preview["app/components/Preview.vue"].replace(
        "const props",
        "const $fetch = async () => ({ html: 'fixture' })\nconst props",
      ),
      "server/api/render.post.ts": handler(`return ${storageWrite}`),
    },
  ],
  [
    "an import of a different request URL helper",
    {
      "app/components/Preview.vue": page("`${useRequestURL().origin}/api/render`").replace(
        "const props",
        "import { useRuntimeConfig as useRequestURL } from '#app'\nconst props",
      ),
    },
  ],
])("keeps the warning with %s", async (_, files) => {
  expect(
    await findings({ ...preview, "server/api/render.post.ts": readOnlyRender, ...files }),
  ).toEqual([possibleWrite]);
});

test.each([
  ["no route file", {}],
  [
    "a handler that calls code Doctor cannot read",
    {
      "server/api/render.post.ts": `import { render } from '../utils/render'
export default defineEventHandler(async (event) => render(await readBody(event)))`,
    },
  ],
  [
    "a handler that runs a Nitro hook",
    {
      "server/api/render.post.ts": `export default defineEventHandler(async (event) => {
  const body = await readBody(event)
  await useNitroApp().hooks.callHook('render:props', body)
  return { html: '' }
})`,
    },
  ],
  [
    "a handler that changes module state",
    {
      "server/api/render.post.ts": `let renders = 0
export default defineEventHandler(async (event) => {
  renders++
  return { html: String(renders) }
})`,
    },
  ],
  [
    "a handler that fills a module-scope cache",
    {
      "server/api/render.post.ts": `const renders = new Map()
export default defineEventHandler(async (event) => {
  const { name } = await readBody(event)
  renders.set(name, Date.now())
  return { html: '' }
})`,
    },
  ],
  [
    "a handler that forwards a POST",
    {
      "server/api/render.post.ts": `export default defineEventHandler(async (event) => $fetch('https://renderer.example.com', { method: 'POST', body: await readBody(event) }))`,
    },
  ],
  [
    "a route served by a different method only",
    { "server/api/render.get.ts": `export default defineEventHandler(() => ({ html: '' }))` },
  ],
  [
    "a project with a custom server handler",
    {
      "nuxt.config.ts": `export default defineNuxtConfig({ serverHandlers: [{ route: '/api/render', handler: '~/handlers/render.ts' }] })`,
      "server/api/render.post.ts": readOnlyRender,
    },
  ],
])("keeps the POST warning with %s", async (_, server) => {
  expect(
    await findings({ "app/components/Preview.vue": page("'/api/render'"), ...server }),
  ).toEqual([possibleWrite]);
});

test("Mokkapps/nuxt-email-renderer client/app/components/EmailTemplateViewer.vue:21 keeps the POST warning when the module handler calls a Nitro hook", async () => {
  expect(
    await findings({
      "app/components/EmailTemplateViewer.vue": page("'/__nuxt-email-renderer/api/render'"),
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2100-01-01T00:00:00.000Z",
        serverDispatchCaptured: true,
        resolvedRouteRules: {},
        resolvedServerHandlers: [
          {
            file: "node_modules/nuxt-email-renderer/dist/runtime/server/api/emails/render.post.js",
            route: "/__nuxt-email-renderer/api/render",
            method: "post",
          },
        ],
        routeRulePageMtimes: {},
      }),
      "node_modules/nuxt-email-renderer/dist/runtime/server/api/emails/render.post.js": `import { defineEventHandler, readBody } from 'h3'
import { useNitroApp } from 'nitropack/runtime'
import { renderEmail } from '../../utils/render'
export default defineEventHandler(async (event) => {
  const body = await readBody(event)
  await useNitroApp().hooks.callHook('nuxt-email-renderer:props', body)
  return renderEmail(body)
})`,
    }),
  ).toEqual([possibleWrite]);
});

test("follows a manifest route to a module handler that only reads", async () => {
  expect(
    await findings({
      "app/components/EmailTemplateViewer.vue": page("'/__emails/api/render'"),
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2100-01-01T00:00:00.000Z",
        serverDispatchCaptured: true,
        resolvedRouteRules: {},
        resolvedServerHandlers: [
          {
            file: "node_modules/emails/dist/runtime/render.post.js",
            route: "/__emails/api/render",
            method: "post",
          },
        ],
        routeRulePageMtimes: {},
      }),
      "node_modules/emails/dist/runtime/render.post.js": `import { defineEventHandler, readBody } from 'h3'
export default defineEventHandler(async (event) => {
  const body = await readBody(event)
  return { html: JSON.stringify(body) }
})`,
    }),
  ).toEqual([]);
});

test("keeps the POST warning when baseURL sends the request elsewhere", async () => {
  expect(
    await findings({
      "app/components/Preview.vue": page("'/api/render'").replace(
        "method: 'POST',",
        "method: 'POST',\n    baseURL: 'https://renderer.example.com',",
      ),
      "server/api/render.post.ts": readOnlyRender,
    }),
  ).toEqual([possibleWrite]);
});

const renderRegistration = {
  route: "/api/render",
  method: "post",
  file: "server/api/render.post.ts",
};
function manifest(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    generatedAt: "2100-01-01T00:00:00.000Z",
    serverDispatchCaptured: true,
    resolvedServerHandlers: [renderRegistration],
    resolvedRouteRules: {},
    routeRulePageMtimes: {},
    ...overrides,
  });
}

test.each([
  ["resolved proxy", { resolvedRouteRules: { "/api/**": { proxy: { to: "/api/draft" } } } }],
  [
    "resolved redirect",
    { resolvedRouteRules: { "/api/render": { redirect: { to: "/api/draft" } } } },
  ],
  ["unrecorded runtime routes", { serverDispatchCaptured: false }],
  [
    "middleware",
    {
      resolvedServerHandlers: [
        renderRegistration,
        { file: "server/middleware/intercept.ts", middleware: true },
      ],
    },
  ],
  [
    "a duplicate registration",
    {
      resolvedServerHandlers: [
        renderRegistration,
        { ...renderRegistration, file: "server/replacement.ts" },
      ],
    },
  ],
])("keeps the warning with manifest evidence of %s", async (_, overrides) => {
  expect(
    await findings({
      ...preview,
      ".nuxt/doctor.manifest.json": manifest(overrides),
      "server/api/render.post.ts": "export default () => 'preview'",
      "server/replacement.ts": `import { useStorage } from 'nitropack/runtime'; export default () => ${storageWrite}`,
    }),
  ).toEqual([possibleWrite]);
});

test("ignores a synthetic cache route and follows the dispatched parameter route", async () => {
  expect(
    await findings({
      ...preview,
      ".nuxt/doctor.manifest.json": manifest({
        resolvedServerHandlers: [
          { ...renderRegistration, synthetic: true },
          { ...renderRegistration, route: "/api/**:path" },
          { ...renderRegistration, route: "/api/:name", file: "server/api/[name].post.ts" },
        ],
      }),
      "server/api/render.post.ts": "export default () => 'preview'",
      "server/api/[name].post.ts": `import { useStorage } from 'nitropack/runtime'; export default () => ${storageWrite}`,
    }),
  ).toEqual([
    expect.objectContaining({
      severity: "error",
      message: expect.stringContaining("server/api/[name].post.ts"),
    }),
  ]);
});

test.each(["h3", "server/utils/readBody.ts"])(
  "checks a #imports reader's registry provider: %s",
  async (from) => {
    expect(
      await findings({
        ...preview,
        ".nuxt/doctor.manifest.json": manifest({
          nitroAutoImportEnabled: true,
          nitroAutoImports: [{ name: "readBody", from }],
        }),
        "server/api/render.post.ts":
          "import { readBody as read } from '#imports'; export default event => read(event)",
        "server/utils/readBody.ts": `export const readBody = () => ${storageWrite}`,
      }),
    ).toEqual(from === "h3" ? [] : [possibleWrite]);
  },
);
