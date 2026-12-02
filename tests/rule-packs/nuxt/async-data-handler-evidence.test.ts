import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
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
    "hubDatabase().prepare()",
    `export default defineEventHandler(async (event) => {
  const { name } = await readBody(event)
  await hubDatabase().prepare('INSERT INTO renders (name) VALUES (?1)').bind(name).run()
  return { html: '' }
})`,
  ],
  [
    "useDrizzle().insert()",
    `export default defineEventHandler(async (event) => {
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
