import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { preferGetRequestIp } from "../../../src/rule-packs/h3/rules/prefer-get-request-ip.ts";
import { preferValidatedBody } from "../../../src/rule-packs/h3/rules/prefer-validated-body.ts";
import { preferValidatedQuery } from "../../../src/rule-packs/h3/rules/prefer-validated-query.ts";

test.each([
  [
    "chaotic-art/app server/utils/endpoint.ts:31",
    "server/utils/endpoint.ts",
    `import { parse } from 'valibot'
    export function vValidateQuery<T>(event: any, schema: BaseSchema<any, T, any>): T {
      const query = getQuery(event)
      const validatedQuery = parse(schema, query)
      return validatedQuery
    }`,
  ],
  [
    "harlan-zw/requestindexing.com proxyQuery:42",
    "layers/pro-gsc/server/api/_gscdump/[surface]/v1/[...path].ts",
    `import { getQuery } from 'h3'
    function proxyQuery(event: H3Event, descriptor: HttpV1OperationDefinition): URLSearchParams {
      const raw = getQuery(event)
      const schema = descriptor.request.query
      if (!schema) return new URLSearchParams()
      const parsed = schema.safeParse(raw)
      if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'invalid_request' })
      return new URLSearchParams(parsed.data)
    }`,
  ],
  [
    "a default-exported Nuxt utility",
    "server/utils/readSearch.ts",
    `export default function readSearch(event: H3Event): Search {
      return SearchSchema.parse(getQuery(event))
    }`,
  ],
  [
    "an async function's default parameter",
    "server/utils/readSearch.ts",
    `export async function readSearch(event: H3Event, search = SearchSchema.parse(getQuery(event))) {
      return search
    }`,
  ],
])("preserves the synchronous query utility in %s", async (_reference, file, source) => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: preferValidatedQuery,
    files: { [file]: source },
  });
  expect(result.diagnostics).toEqual([]);
});

test("taovc/pr-cockpit [pid].post.ts:16 gets informational body advice", async () => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: preferValidatedBody,
    files: {
      "server/api/runs/[id]/prompts/[pid].post.ts": `import { z } from 'zod'
      const Body = z.object({ behavior: z.string() })
      export default defineEventHandler(async (event) => {
        const parsed = Body.safeParse(await readBody(event))
        if (!parsed.success) throw createError({ statusCode: 400, statusMessage: parsed.error.issues.map((i) => i.message).join('; ') })
        return parsed.data
      })`,
    },
  });
  expect(result.diagnostics.map(({ code, severity }) => [code, severity])).toEqual([
    ["H30007", "info"],
  ]);
});

test.each([
  [
    "server/api/items.get.ts",
    "export default defineEventHandler(event => parse(QuerySchema, getQuery(event)))",
  ],
  ["server/routes/items.ts", "export default event => parse(QuerySchema, getQuery(event))"],
  [
    "server/middleware/search.ts",
    "export default function (event) { return parse(QuerySchema, getQuery(event)) }",
  ],
  [
    "server/utils/search.ts",
    "export async function search(event) { return parse(QuerySchema, getQuery(event)) }",
  ],
])("keeps informational query advice in %s", async (file, source) => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: preferValidatedQuery,
    files: {
      [file]: `import { parse } from 'valibot'\n${source}`,
    },
  });
  expect(result.diagnostics.map(({ code, severity }) => [code, severity])).toEqual([
    ["H30008", "info"],
  ]);
});

test.each([
  ["reserveFixed", "H3Event", true],
  ["reserveSliding", "H3Event", true],
  ["reserveFixed", "HeadersContainer", false],
  ["rateLimit", "H3Event", true],
])("traces a %s key with a literal IP fallback on %s", async (operation, type, reports) => {
  const reserve = operation === "rateLimit" ? operation : `storage.${operation}`;
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: preferGetRequestIp,
    files: {
      "server/utils/wrappedEventHandler.ts": `import type { H3Event } from "nitro/h3"
      import { getRequestIP } from "nuxt/server"
      function getIdentifier(event: ${type}, session: AppSession | null, ipHeader?: string) {
        if (session) return session.user.id
        if (ipHeader) {
          const customIp = event.headers.get(ipHeader)
          if (customIp) return customIp
        }
        return getRequestIP(event, { xForwardedFor: true }) ??
          getRequestIP(event) ??
          event.headers.get("X-Real-IP") ??
          event.headers.get("X-Cluster-Client-IP") ??
          "unknown"
      }
      async function applyWrappedHandlerLogic(event: H3Event, options: HandlerOptions) {
        const session = await resolveHandlerSession(options, event)
        const id = getIdentifier(event, session, options.rateLimit?.ipHeader)
        const key = \`wrapped-handler:\${id}\`
        return ${reserve}(key)
      }`,
    },
  });
  expect(result.diagnostics.map(({ code, range }) => [code, range?.line])).toEqual(
    reports ? [["H30006", 11]] : [],
  );
});

test.each([
  [
    "logged helper result",
    `
    function readForwardedIp(event) { return getRequestHeader(event, 'X-Real-IP') }
    export default defineEventHandler(event => {
      logger.info(readForwardedIp(event))
      return rateLimit(getRequestIP(event))
    })`,
  ],
  [
    "header consumed by logger inside a return",
    `
    function readForwardedIp(event) { return logger.info(getRequestHeader(event, 'X-Real-IP')) }
    export default defineEventHandler(event => rateLimit(readForwardedIp(event)))`,
  ],
  [
    "logged header in the handler itself",
    `
    export default defineEventHandler(event => {
      logger.info(getRequestHeader(event, 'X-Real-IP'))
      return rateLimit(getRequestIP(event))
    })`,
  ],
  [
    "logged header alongside a reservation key",
    `
    export default defineEventHandler(event => {
      const forwarded = getRequestHeader(event, 'X-Real-IP')
      logger.info(\`forwarded IP: \${forwarded}\`)
      const id = getRequestIP(event)
      return storage.reserveFixed(\`wrapped-handler:\${id}\`)
    })`,
  ],
  [
    "outbound request",
    `
    export default defineEventHandler(event => {
      const upstream = { req: new Request('https://example.com') }
      rateLimit(upstream['req']['headers']['get']('X-Real-IP'))
      return rateLimit(getRequestIP(event))
    })`,
  ],
])("does not report unrelated header use: %s", async (_label, source) => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: preferGetRequestIp,
    files: { "server/api/items.get.ts": source },
  });
  expect(result.diagnostics).toEqual([]);
});
