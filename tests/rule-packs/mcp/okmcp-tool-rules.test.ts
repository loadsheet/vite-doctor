import { describe, expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import {
  noArgsWithoutInputSchema,
  noHttpErrorInTool,
  noRawStandardSchema,
  objectOutputSchema,
  outputSchemaNeedsStructuredContent,
  uniqueName,
  validName,
} from "../../../src/rule-packs/mcp/index.ts";

const nitroToolkit = { "nitro-mcp-toolkit": "^0.4.0", h3: "^2.0.0" };
const nuxtToolkit = { "@nuxtjs/mcp-toolkit": "^0.24.0", nuxt: "^4.0.0" };
const okmcp = { "h3-mcp": "^0.2.0", h3: "^2.0.0" };
const sdk = { "@modelcontextprotocol/sdk": "^1.32.0" };
const rules = [
  validName,
  uniqueName,
  outputSchemaNeedsStructuredContent,
  noRawStandardSchema,
  objectOutputSchema,
  noHttpErrorInTool,
  noArgsWithoutInputSchema,
];

async function run(files: Record<string, string>, dependencies: Record<string, string>) {
  const result = await runProjectFixture({ dependencies, rules, files });
  return result.diagnostics.filter((diagnostic) => diagnostic.code.startsWith("MCP"));
}

async function found(
  code: string,
  files: Record<string, string>,
  dependencies: Record<string, string>,
) {
  return (await run(files, dependencies))
    .filter((diagnostic) => diagnostic.code === code)
    .map((diagnostic) => `${diagnostic.code} ${relativePath(diagnostic.file)}`)
    .sort();
}

const nitroTool = (options: string) =>
  `import { defineMcpTool } from 'nitro-mcp-toolkit'\nexport default defineMcpTool(${options})\n`;
const h3Handler =
  "import { defineMcpHandler } from 'h3-mcp'\nimport { tools } from './tools'\nexport default defineMcpHandler({ name: 's', version: '1', tools: () => tools })\n";

describe("MCP0011 unique tool names", () => {
  test("reports file-discovered toolkit tools that share a file name", async () => {
    const files = {
      "server/mcp/tools/orders/list.ts": nitroTool("{ handler: () => 'orders' }"),
      "server/mcp/tools/users/list.ts": nitroTool("{ handler: () => 'users' }"),
      "server/mcp/tools/users/get.ts": nitroTool("{ name: 'list', handler: () => 'user' }"),
    };
    const diagnostics = await run(files, nitroToolkit);
    expect(await found("MCP0011", files, nitroToolkit)).toEqual([
      "MCP0011 server/mcp/tools/orders/list.ts",
      "MCP0011 server/mcp/tools/users/get.ts",
      "MCP0011 server/mcp/tools/users/list.ts",
    ]);
    const message = diagnostics.find(
      (diagnostic) => relativePath(diagnostic.file) === "server/mcp/tools/orders/list.ts",
    )?.message;
    expect(message).toContain("server/mcp/tools/users/list.ts");
    expect(message).toContain("refuses to start");
  });

  test("reports h3-mcp tools in a package with one handler and SDK tools on one server", async () => {
    expect(
      await found(
        "MCP0011",
        {
          "server/routes/mcp.ts": h3Handler,
          "server/routes/tools.ts":
            "import { defineTool } from 'h3-mcp'\nexport const tools = [\n  defineTool({ name: 'search', handler: () => ({ content: [] }) }),\n  defineTool({ name: 'search', handler: () => ({ content: [] }) }),\n]\n",
          "src/sdk.ts":
            "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'\nconst server = new McpServer({ name: 's', version: '1' })\nserver.registerTool('echo', {}, async () => ({ content: [] }))\nserver.registerTool('echo', {}, async () => ({ content: [] }))\n",
        },
        { ...okmcp, ...sdk },
      ),
    ).toEqual([
      "MCP0011 server/routes/tools.ts",
      "MCP0011 server/routes/tools.ts",
      "MCP0011 src/sdk.ts",
      "MCP0011 src/sdk.ts",
    ]);
  });

  test("stays silent when names aren't fully resolved or the tools may sit on different servers", async () => {
    expect(
      await found(
        "MCP0011",
        {
          // Two handlers in one package can serve the same name on purpose.
          "server/routes/a.ts":
            "import { defineMcpHandler, defineTool } from 'h3-mcp'\nexport default defineMcpHandler({ name: 'a', version: '1', tools: [defineTool({ name: 'search', handler: () => ({ content: [] }) })] })\n",
          "server/routes/b.ts":
            "import { defineMcpHandler, defineTool } from 'h3-mcp'\nexport default defineMcpHandler({ name: 'b', version: '1', tools: [defineTool({ name: 'search', handler: () => ({ content: [] }) })] })\n",
          "src/sdk.ts":
            "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'\nconst prefix = process.env.PREFIX\nconst one = new McpServer({ name: 'one', version: '1' })\nconst two = new McpServer({ name: 'two', version: '1' })\none.registerTool('echo', {}, async () => ({ content: [] }))\ntwo.registerTool('echo', {}, async () => ({ content: [] }))\none.registerTool(`${prefix}_x`, {}, async () => ({ content: [] }))\none.registerTool(`${prefix}_x`, {}, async () => ({ content: [] }))\n",
        },
        { ...okmcp, ...sdk },
      ),
    ).toEqual([]);
  });

  test("compares only the h3-mcp tools that one handler's tools array lists", async () => {
    const tools =
      "import { defineTool } from 'h3-mcp'\nexport const live = defineTool({ name: 'echo', handler: () => ({ content: [] }) })\nexport const other = defineTool({ name: 'echo', handler: () => ({ content: [] }) })\n";
    const handler = (list: string) =>
      `import { defineMcpHandler } from 'h3-mcp'\nimport { live, other } from './tools'\nexport default defineMcpHandler({ name: 's', version: '1', tools: [${list}] })\n`;
    expect(
      await found(
        "MCP0011",
        { "server/routes/mcp.ts": handler("live"), "server/routes/tools.ts": tools },
        okmcp,
      ),
    ).toEqual([]);
    expect(
      await found(
        "MCP0011",
        { "server/routes/mcp.ts": handler("live, other"), "server/routes/tools.ts": tools },
        okmcp,
      ),
    ).toEqual(["MCP0011 server/routes/tools.ts", "MCP0011 server/routes/tools.ts"]);
  });

  test.each([
    { primary: "live, other", secondary: "live", count: 2 },
    { primary: "live, live", secondary: "live", count: 1 },
    { primary: "live", secondary: "other", count: 0 },
    { primary: "live", secondary: "live", count: 0 },
  ])(
    "checks h3-mcp handler registrations [$primary] and [$secondary] independently",
    async ({ primary, secondary, count }) => {
      const tools =
        "import { defineTool } from 'h3-mcp'\nexport const live = defineTool({ name: 'echo', handler: () => ({ content: [] }) })\nexport const other = defineTool({ name: 'echo', handler: () => ({ content: [] }) })\n";
      const handler = (list: string) =>
        `import { defineMcpHandler } from 'h3-mcp'\nimport { live, other } from './tools'\nexport default defineMcpHandler({ name: 's', version: '1', tools: [${list}] })\n`;
      const diagnostics = (
        await run(
          {
            "server/routes/primary.ts": handler(primary),
            "server/routes/secondary.ts": handler(secondary),
            "server/routes/tools.ts": tools,
          },
          okmcp,
        )
      ).filter((diagnostic) => diagnostic.code === "MCP0011");
      expect(diagnostics).toHaveLength(count);
      if (count === 1) expect(diagnostics[0]?.message).toContain("listed more than once");
    },
  );

  test("ignores h3-mcp tools in test files and Nuxt tools in different handler folders", async () => {
    expect(
      await found(
        "MCP0011",
        {
          "server/routes/mcp.ts": h3Handler,
          "server/routes/tools.ts":
            "import { defineTool } from 'h3-mcp'\nexport const tools = [defineTool({ name: 'search', handler: () => ({ content: [] }) })]\n",
          "test/tools.test.ts":
            "import { defineTool } from 'h3-mcp'\nconst a = defineTool({ name: 'search', handler: () => ({ content: [] }) })\n",
        },
        okmcp,
      ),
    ).toEqual([]);
    expect(
      await found(
        "MCP0011",
        {
          "server/mcp/tools/list.ts": "export default defineMcpTool({ handler: () => 'a' })\n",
          "layers/admin/server/mcp/tools/list.ts":
            "export default defineMcpTool({ handler: () => 'b' })\n",
        },
        nuxtToolkit,
      ),
    ).toEqual([]);
  });
});

const outputSchema = "{ type: 'object', properties: { id: { type: 'string' } } }";

describe("MCP0012 outputSchema needs structuredContent", () => {
  test.each(["'content' as const", "('content')"])(
    "recognizes results with a wrapped computed key %s",
    async (key) => {
      expect(
        await found(
          "MCP0012",
          {
            "server/routes/tools.ts": `import { defineTool } from 'h3-mcp'
export const tool = defineTool({ name: 'echo', outputSchema: ${outputSchema}, handler: () => ({ [${key}]: [] }) })`,
          },
          okmcp,
        ),
      ).toEqual(["MCP0012 server/routes/tools.ts"]);
    },
  );

  test("reports object results without structuredContent, including from a helper", async () => {
    const files = {
      "server/routes/tools.ts": `import { defineTool } from 'h3-mcp'\nimport { textResult } from './results'\nexport const direct = defineTool({ name: 'direct', outputSchema: ${outputSchema}, handler: () => ({ content: [{ type: 'text', text: 'x' }] }) })\nexport const helped = defineTool({ name: 'helped', outputSchema: ${outputSchema}, handler: async () => textResult('x') })\n`,
      "server/routes/results.ts":
        "export function textResult(text: string) {\n  return { content: [{ type: 'text', text }] }\n}\n",
      "server/mcp/tools/order.ts": nitroTool(
        `{ outputSchema: ${outputSchema}, handler: () => toolResult({ content: [] }) }`,
      ).replace("import { defineMcpTool }", "import { defineMcpTool, toolResult }"),
    };
    const dependencies = { ...okmcp, ...nitroToolkit };
    expect(await found("MCP0012", files, dependencies)).toEqual([
      "MCP0012 server/mcp/tools/order.ts",
      "MCP0012 server/routes/tools.ts",
      "MCP0012 server/routes/tools.ts",
    ]);
    const message = (await run(files, dependencies)).find(
      (diagnostic) => diagnostic.code === "MCP0012" && diagnostic.message.includes("results.ts"),
    )?.message;
    expect(message).toContain("-32602");
  });

  test("reports results whose static isError, resultType, or structuredContent still need validation", async () => {
    const tool = (name: string, result: string) =>
      `export const ${name} = defineTool({ name: '${name}', outputSchema: ${outputSchema}, handler: () => (${result}) })\n`;
    expect(
      await found(
        "MCP0012",
        {
          "server/routes/tools.ts": [
            "import { defineTool } from 'h3-mcp'\nconst failed = Math.random() > 0.5\n",
            tool("a", "{ content: [], isError: false }"),
            tool("b", "{ content: [], resultType: 'complete' }"),
            tool("c", "{ content: [], structuredContent: undefined }"),
            tool("d", "{ content: [], isError: failed }"),
            tool("e", "{ content: [], resultType: 'task' }"),
          ].join(""),
        },
        okmcp,
      ),
    ).toEqual([
      "MCP0012 server/routes/tools.ts",
      "MCP0012 server/routes/tools.ts",
      "MCP0012 server/routes/tools.ts",
    ]);
  });

  test("ignores results that carry structuredContent, errors, plain nitro values, and unknown keys", async () => {
    expect(
      await found(
        "MCP0012",
        {
          "server/routes/tools.ts": `import { defineTool } from 'h3-mcp'\nconst extra = { structuredContent: { id: 'x' } }\nexport const ok = defineTool({ name: 'ok', outputSchema: ${outputSchema}, handler: () => ({ content: [], structuredContent: { id: 'x' } }) })\nexport const failed = defineTool({ name: 'failed', outputSchema: ${outputSchema}, handler: () => ({ content: [{ type: 'text', text: 'no' }], isError: true }) })\nexport const spread = defineTool({ name: 'spread', outputSchema: ${outputSchema}, handler: () => ({ content: [], ...extra }) })\nexport const noSchema = defineTool({ name: 'plain', handler: () => ({ content: [] }) })\n`,
          "server/mcp/tools/order.ts": nitroTool(
            `{ outputSchema: ${outputSchema}, handler: () => ({ id: 'ord_1' }) }`,
          ),
        },
        { ...okmcp, ...nitroToolkit },
      ),
    ).toEqual([]);
  });
});

const installed = (name: string, version: string) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({ name, version }),
});

describe("MCP0013 raw Standard Schema", () => {
  test("reports schemas the installed library can't turn into JSON Schema", async () => {
    const files = {
      ...installed("zod", "3.25.76"),
      ...installed("valibot", "1.5.0"),
      ...installed("arktype", "2.1.20"),
      "server/routes/tools.ts":
        "import { defineTool } from 'h3-mcp'\nimport { z } from 'zod'\nimport * as v from 'valibot'\nimport { type } from 'arktype'\nimport { Order } from './schemas'\nexport const a = defineTool({ name: 'a', inputSchema: z.object({ id: z.string() }), handler: () => ({ content: [] }) })\nexport const b = defineTool({ name: 'b', inputSchema: v.object({ id: v.string() }), handler: () => ({ content: [] }) })\nexport const c = defineTool({ name: 'c', inputSchema: type({ id: 'string' }), handler: () => ({ content: [] }) })\nexport const d = defineTool({ name: 'd', inputSchema: Order, handler: () => ({ content: [] }) })\n",
      "server/routes/schemas.ts":
        "import { z } from 'zod/v3'\nexport const Order = z.object({ id: z.string() })\n",
      "server/mcp/tools/order.ts":
        "import { defineMcpTool } from 'nitro-mcp-toolkit'\nimport * as v from 'valibot'\nexport default defineMcpTool({ inputSchema: v.objectAsync({ id: v.string() }), handler: () => 'x' })\n",
    };
    const dependencies = { ...okmcp, ...nitroToolkit };
    expect(await found("MCP0013", files, dependencies)).toEqual([
      "MCP0013 server/mcp/tools/order.ts",
      "MCP0013 server/routes/tools.ts",
      "MCP0013 server/routes/tools.ts",
      "MCP0013 server/routes/tools.ts",
      "MCP0013 server/routes/tools.ts",
    ]);
  });

  test("ignores versions with Standard JSON Schema, converted schemas, unknown versions, and the SDK", async () => {
    const tools =
      "import { defineTool } from 'h3-mcp'\nimport { z } from 'zod'\nimport { type } from 'arktype'\nexport const a = defineTool({ name: 'a', inputSchema: z.object({ id: z.string() }), handler: () => ({ content: [] }) })\nexport const c = defineTool({ name: 'c', inputSchema: type({ id: 'string' }), handler: () => ({ content: [] }) })\n";
    expect(
      await found(
        "MCP0013",
        {
          ...installed("zod", "4.2.1"),
          ...installed("arktype", "2.1.28"),
          ...installed("valibot", "1.5.0"),
          "server/routes/tools.ts": tools,
          "server/mcp/tools/order.ts":
            "import { defineMcpTool } from 'nitro-mcp-toolkit'\nimport * as v from 'valibot'\nexport default defineMcpTool({ inputSchema: v.object({ id: v.string() }), handler: () => 'x' })\n",
          "src/sdk.ts":
            "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'\nimport * as v from 'valibot'\nconst server = new McpServer({ name: 's', version: '1' })\nserver.registerTool('echo', { inputSchema: v.object({}) }, async () => ({ content: [] }))\n",
        },
        { ...okmcp, ...nitroToolkit, ...sdk },
      ),
    ).toEqual([]);
    expect(await found("MCP0013", { "server/routes/tools.ts": tools }, okmcp)).toEqual([]);
  });
});

describe("MCP0013 converted and Valibot object schemas", () => {
  test("ignores explicit JSON Schema conversion and an empty Valibot object", async () => {
    expect(
      await found(
        "MCP0013",
        {
          ...installed("zod", "4.1.13"),
          ...installed("arktype", "2.1.20"),
          ...installed("valibot", "1.5.0"),
          "server/routes/tools.ts":
            "import { defineTool } from 'h3-mcp'\nimport { z, toJSONSchema } from 'zod'\nimport { type } from 'arktype'\nimport * as v from 'valibot'\nexport const a = defineTool({ name: 'a', inputSchema: z.toJSONSchema(z.object({ id: z.string() })), handler: () => ({ content: [] }) })\nexport const b = defineTool({ name: 'b', inputSchema: toJSONSchema(z.object({ id: z.string() })), handler: () => ({ content: [] }) })\nexport const c = defineTool({ name: 'c', inputSchema: type({ id: 'string' }).toJsonSchema(), handler: () => ({ content: [] }) })\nexport const d = defineTool({ name: 'd', inputSchema: v.object({}), handler: () => ({ content: [] }) })\n",
        },
        okmcp,
      ),
    ).toEqual([]);
  });

  test("says a raw Valibot object loses its fields rather than the list", async () => {
    const diagnostics = await run(
      {
        ...installed("valibot", "1.5.0"),
        "server/routes/tools.ts":
          "import { defineTool } from 'h3-mcp'\nimport * as v from 'valibot'\nexport const b = defineTool({ name: 'b', inputSchema: v.object({ id: v.string() }), handler: () => ({ content: [] }) })\n",
      },
      okmcp,
    );
    const message = diagnostics.find((diagnostic) => diagnostic.code === "MCP0013")?.message;
    expect(message).toContain("clients see none of them");
    expect(message).not.toContain("reject");
  });
});

describe("MCP0014 object output schema", () => {
  test("reports array and primitive output schemas and structuredContent", async () => {
    const files = {
      "server/routes/tools.ts":
        "import { defineTool } from 'h3-mcp'\nimport { z } from 'zod'\nimport { List } from './schemas'\nexport const a = defineTool({ name: 'a', outputSchema: { type: 'array', items: { type: 'string' } }, handler: () => ({ content: [], structuredContent: { items: [] } }) })\nexport const b = defineTool({ name: 'b', outputSchema: List, handler: () => ({ content: [], structuredContent: { items: [] } }) })\nexport const c = defineTool({ name: 'c', handler: () => ({ content: [], structuredContent: ['x'] }) })\n",
      "server/routes/schemas.ts":
        "import { z } from 'zod'\nexport const List = z.array(z.string())\n",
      "src/sdk.ts":
        "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'\nimport { z } from 'zod'\nconst server = new McpServer({ name: 's', version: '1' })\nserver.registerTool('count', { outputSchema: z.number() }, async () => ({ content: [] }))\n",
    };
    expect(await found("MCP0014", files, { ...okmcp, ...sdk })).toEqual([
      "MCP0014 server/routes/tools.ts",
      "MCP0014 server/routes/tools.ts",
      "MCP0014 server/routes/tools.ts",
      "MCP0014 src/sdk.ts",
    ]);
  });

  test("ignores object schemas, optional or unknown shapes, and modern-only servers", async () => {
    const arrayTool =
      "export const a = defineTool({ name: 'a', outputSchema: { type: 'array' }, handler: () => ({ content: [], structuredContent: ['x'] }) })\n";
    expect(
      await found(
        "MCP0014",
        {
          "server/routes/tools.ts":
            "import { defineTool } from 'h3-mcp'\nimport { z } from 'zod'\nimport { schema } from './dynamic'\nexport const a = defineTool({ name: 'a', outputSchema: z.object({ items: z.array(z.string()) }), handler: () => ({ content: [], structuredContent: { items: [] } }) })\nexport const b = defineTool({ name: 'b', outputSchema: z.array(z.string()).optional(), handler: () => ({ content: [] }) })\nexport const c = defineTool({ name: 'c', outputSchema: schema, handler: () => ({ content: [] }) })\n",
          "server/routes/dynamic.ts": "export const schema = JSON.parse(process.env.SCHEMA!)\n",
          "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
          "packages/modern/package.json": JSON.stringify({ name: "modern", dependencies: okmcp }),
          "packages/modern/server/routes/mcp.ts": `import { defineMcpHandler, defineTool } from 'h3-mcp'\n${arrayTool}export default defineMcpHandler({ name: 's', version: '1', era: 'modern', tools: [a] })\n`,
          "packages/entry/package.json": JSON.stringify({ name: "entry", dependencies: okmcp }),
          "packages/entry/server/routes/mcp.ts": `import { defineMcpHandler, defineTool } from 'h3-mcp/modern'\n${arrayTool}export default defineMcpHandler({ name: 's', version: '1', tools: [a] })\n`,
        },
        okmcp,
      ),
    ).toEqual([]);
  });

  test("reports tools a dual-era handler can serve, whatever else the package says", async () => {
    const arrayTool = (name: string) =>
      `export const ${name} = defineTool({ name: '${name}', outputSchema: { type: 'array' }, handler: () => ({ content: [] }) })\n`;
    expect(
      await found(
        "MCP0014",
        {
          "server/routes/mcp.ts": `import { defineMcpHandler, defineTool } from 'h3-mcp'\nconst order = { era: 'modern' }\n${arrayTool("a")}export default defineMcpHandler({ name: 's', version: '1', tools: [a] })\n`,
        },
        okmcp,
      ),
    ).toEqual(["MCP0014 server/routes/mcp.ts"]);
    expect(
      await found(
        "MCP0014",
        {
          "server/routes/legacy.ts":
            "import { defineMcpHandler } from 'h3-mcp'\nimport { a } from './tools'\nexport default defineMcpHandler({ name: 'l', version: '1', tools: [a] })\n",
          "server/routes/modern.ts":
            "import { defineMcpHandler } from 'h3-mcp'\nimport { a } from './tools'\nexport default defineMcpHandler({ name: 'm', version: '1', era: 'modern', tools: [a] })\n",
          "server/routes/tools.ts": `import { defineTool } from 'h3-mcp'\n${arrayTool("a")}`,
          "server/routes/entry.ts": `import { defineTool } from 'h3-mcp/modern'\n${arrayTool("b")}`,
        },
        okmcp,
      ),
    ).toEqual(["MCP0014 server/routes/entry.ts", "MCP0014 server/routes/tools.ts"]);
  });

  test("still reports a legacy package next to a modern-only one", async () => {
    expect(
      await found(
        "MCP0014",
        {
          "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
          "packages/modern/package.json": JSON.stringify({ name: "modern", dependencies: okmcp }),
          "packages/modern/server/routes/mcp.ts":
            "import { defineMcpHandler } from 'h3-mcp'\nexport default defineMcpHandler({ name: 's', version: '1', era: 'modern', tools: [] })\n",
          "packages/legacy/package.json": JSON.stringify({ name: "legacy", dependencies: okmcp }),
          "packages/legacy/server/routes/mcp.ts":
            "import { defineTool } from 'h3-mcp'\nexport const a = defineTool({ name: 'a', outputSchema: { type: 'string' }, handler: () => ({ content: [] }) })\n",
        },
        okmcp,
      ),
    ).toEqual(["MCP0014 packages/legacy/server/routes/mcp.ts"]);
  });
});

describe("MCP0015 HTTP errors in h3-mcp tools", () => {
  test("reports createError and HTTPError thrown from the handler", async () => {
    const files = {
      "server/routes/tools.ts":
        "import { defineTool } from 'h3-mcp'\nimport { HTTPError, createError } from 'h3'\nexport const a = defineTool({ name: 'a', handler: async () => {\n  if (Math.random()) throw createError({ status: 404, message: 'gone' })\n  throw new HTTPError('nope')\n} })\n",
    };
    const diagnostics = (await run(files, okmcp)).filter((d) => d.code === "MCP0015");
    expect(diagnostics.map((d) => d.range?.line)).toEqual([4, 5]);
    expect(diagnostics[0]?.message).toContain("-32603");
  });

  test("ignores caught throws, nested functions, local createError, plain errors, and toolkits", async () => {
    expect(
      await found(
        "MCP0015",
        {
          "server/routes/tools.ts":
            "import { defineTool } from 'h3-mcp'\nimport { createError } from 'h3'\nconst fail = (message: string) => new Error(message)\nexport const a = defineTool({ name: 'a', handler: async () => {\n  try { throw createError({ status: 400 }) } catch { return { content: [], isError: true } }\n  const later = () => { throw createError({ status: 500 }) }\n  throw fail('plain')\n} })\n",
          "server/routes/local.ts":
            "import { defineTool } from 'h3-mcp'\nfunction createError(message: string) { return new Error(message) }\nexport const b = defineTool({ name: 'b', handler: () => { throw createError('x') } })\n",
          "server/mcp/tools/order.ts":
            "import { defineMcpTool } from 'nitro-mcp-toolkit'\nimport { createError } from 'h3'\nexport default defineMcpTool({ handler: () => { throw createError({ status: 404 }) } })\n",
        },
        { ...okmcp, ...nitroToolkit },
      ),
    ).toEqual([]);
  });
});

describe("MCP0016 arguments without inputSchema", () => {
  test.each(["'context' as const", "('context')"])(
    "recognizes a wrapped computed event key %s",
    async (key) => {
      expect(
        await found(
          "MCP0016",
          {
            "server/routes/tools.ts": `import { defineTool } from 'h3-mcp'
export const tool = defineTool({ name: 'echo', handler: ({ [${key}]: context }) => ({ content: [] }) })`,
          },
          okmcp,
        ),
      ).toEqual([]);
    },
  );

  test("reports handlers that destructure arguments without an inputSchema", async () => {
    const files = {
      "server/routes/tools.ts":
        "import { defineTool } from 'h3-mcp'\nexport const a = defineTool({ name: 'a', handler: async ({ id }) => ({ content: [{ type: 'text', text: id }] }) })\nasync function getB({ id, limit = 10 }: { id: string; limit?: number }) { return { content: [] } }\nexport const b = defineTool({ name: 'b', handler: getB })\n",
      "server/mcp/tools/order.ts": nitroTool("{ handler: ({ orderId }) => orderId }"),
    };
    expect(await found("MCP0016", files, { ...okmcp, ...nitroToolkit })).toEqual([
      "MCP0016 server/mcp/tools/order.ts",
      "MCP0016 server/routes/tools.ts",
      "MCP0016 server/routes/tools.ts",
    ]);
  });

  test("ignores tools with an inputSchema, event destructuring, rest patterns, spreads, and the SDK", async () => {
    expect(
      await found(
        "MCP0016",
        {
          "server/routes/tools.ts":
            "import { defineTool } from 'h3-mcp'\nimport { z } from 'zod'\nimport { shared } from './shared'\nexport const a = defineTool({ name: 'a', inputSchema: z.object({ id: z.string() }), handler: async ({ id }) => ({ content: [] }) })\nexport const b = defineTool({ name: 'b', handler: async ({ req, context }) => ({ content: [] }) })\nexport const c = defineTool({ name: 'c', handler: async ({ ...event }) => ({ content: [] }) })\nexport const d = defineTool({ name: 'd', ...shared, handler: async ({ id }) => ({ content: [] }) })\nexport const e = defineTool({ name: 'e', handler: async (event) => ({ content: [] }) })\n",
          "server/routes/shared.ts": "export const shared = {}\n",
          "src/sdk.ts":
            "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'\nconst server = new McpServer({ name: 's', version: '1' })\nserver.registerTool('echo', {}, async ({ id }) => ({ content: [] }))\n",
        },
        { ...okmcp, ...sdk },
      ),
    ).toEqual([]);
  });
});

describe("MCP0003 on h3-mcp", () => {
  test("says an invalid name takes down the whole list", async () => {
    const [h3] = await run(
      {
        "server/routes/mcp.ts":
          "import { defineTool } from 'h3-mcp'\nexport const t = defineTool({ name: 'list orders', handler: () => ({ content: [] }) })\n",
      },
      okmcp,
    );
    expect(h3?.code).toBe("MCP0003");
    expect(h3?.message).toContain("takes down the whole list");
    const [long] = await run(
      {
        "server/routes/mcp.ts": `import { defineTool } from 'h3-mcp'\nexport const t = defineTool({ name: '${"x".repeat(70)}', handler: () => ({ content: [] }) })\n`,
      },
      okmcp,
    );
    expect(long?.code).toBe("MCP0003");
    expect(long?.message).not.toContain("takes down the whole list");
  });
});

function relativePath(file: string) {
  return file.slice(file.search(/(?:packages|server|src|test|layers)\//));
}
