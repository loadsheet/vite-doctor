import { describe, expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { mcpRules } from "../../../src/rule-packs/mcp/index.ts";

// Expectations come from calling nitro-mcp-toolkit 1.0.0-beta.1 through its in-memory test client.
const nuxt1 = { "@nuxtjs/mcp-toolkit": "^1.0.0-beta.1", nuxt: "^4.6.0", zod: "^4.2.0" };
const nuxt0 = { "@nuxtjs/mcp-toolkit": "^0.24.0", nuxt: "^4.0.0", zod: "^4.2.0" };
const nitro = { "nitro-mcp-toolkit": "^1.0.0-beta.1", nitro: "^3.0.0", zod: "^4.2.0" };
const annotations = "annotations: { title: 'T', readOnlyHint: true }";
const output = "outputSchema: z.object({ id: z.number() })";

const tool = (options: string, from = "@nuxtjs/mcp-toolkit/server") =>
  `import { z } from 'zod'\nimport { defineMcpTool, toolResult } from '${from}'\nexport default defineMcpTool({ ${annotations}, ${options} })\n`;

async function run(
  files: Record<string, string>,
  dependencies: Record<string, string>,
  framework: "nuxt" | "vite" = "nuxt",
) {
  const result = await runProjectFixture({ framework, dependencies, rules: mcpRules, files });
  return result.diagnostics
    .filter((diagnostic) => diagnostic.code.startsWith("MCP"))
    .map((diagnostic) => ({
      code: diagnostic.code,
      file: diagnostic.file.replace(/^.*?\/(server\/)/, "$1"),
      tool: (diagnostic.data as { tool?: string } | undefined)?.tool,
      message: diagnostic.message,
    }))
    .sort((a, b) => `${a.code} ${a.file}`.localeCompare(`${b.code} ${b.file}`));
}

const codes = (found: Awaited<ReturnType<typeof run>>) =>
  found.map((item) => `${item.code} ${item.file}`);

describe("@nuxtjs/mcp-toolkit 1.x runs on nitro-mcp-toolkit", () => {
  test("accepts a returned data object for an outputSchema", async () => {
    expect(
      await run(
        { "server/mcp/tools/order.ts": tool(`${output}, handler: () => ({ id: 1 })`) },
        nuxt1,
      ),
    ).toEqual([]);
  });

  test("reports envelopes the toolkit can't send for an outputSchema", async () => {
    const found = await run(
      {
        "server/mcp/tools/raw.ts": tool(
          `${output}, handler: () => ({ content: [{ type: 'text', text: '1' }], structuredContent: { id: 1 } })`,
        ),
        "server/mcp/tools/wrapped.ts": tool(
          `${output}, handler: () => toolResult({ content: [{ type: 'text', text: '1' }] })`,
        ),
        "server/mcp/tools/auto.ts":
          "import { z } from 'zod'\nexport default defineMcpTool({ annotations: { title: 'T', readOnlyHint: true }, outputSchema: z.object({ id: z.number() }), handler: () => toolResult({ content: [] }) })\n",
        "server/mcp/tools/ok.ts": tool(
          `${output}, handler: () => toolResult({ content: [], structuredContent: { id: 1 } })`,
        ),
      },
      nuxt1,
    );
    expect(codes(found)).toEqual([
      "MCP0012 server/mcp/tools/auto.ts",
      "MCP0012 server/mcp/tools/raw.ts",
      "MCP0012 server/mcp/tools/wrapped.ts",
    ]);
    expect(found.find((item) => item.file.endsWith("raw.ts"))?.message).toContain(
      "without `toolResult()`",
    );
  });

  test("reports a handler that reads arguments without an inputSchema", async () => {
    expect(
      codes(
        await run({ "server/mcp/tools/get.ts": tool("handler: ({ id }) => String(id)") }, nuxt1),
      ),
    ).toEqual(["MCP0016 server/mcp/tools/get.ts"]);
  });

  test("names duplicate tools after nitro-mcp-toolkit", async () => {
    const found = await run(
      {
        "server/mcp/tools/a/dup.ts": tool("handler: () => 'a'"),
        "server/mcp/tools/b/dup.ts": tool("handler: () => 'b'"),
      },
      nuxt1,
    );
    expect(codes(found)).toEqual([
      "MCP0011 server/mcp/tools/a/dup.ts",
      "MCP0011 server/mcp/tools/b/dup.ts",
    ]);
    expect(found[0]?.message).toContain("nitro-mcp-toolkit refuses to start");
  });

  test("reads tools of a named server from server/mcp-<name>", async () => {
    const found = await run(
      {
        "server/mcp-admin/tools/resetCache.ts":
          "import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'\nexport default defineMcpTool({ annotations: { readOnlyHint: true }, handler: () => 'ok' })\n",
      },
      nuxt1,
    );
    expect(found.map(({ code, tool }) => `${code} ${tool}`)).toEqual(["MCP0001 reset-cache"]);
    expect(found[0]?.message).toContain('top-level title "Reset Cache"');
  });

  test("the installed version wins over the declared range", async () => {
    const files = {
      "server/mcp/tools/order.ts": tool(`${output}, handler: () => ({ id: 1 })`),
    };
    const installed = (version: string) => ({
      ...files,
      "node_modules/@nuxtjs/mcp-toolkit/package.json": JSON.stringify({
        name: "@nuxtjs/mcp-toolkit",
        version,
      }),
    });
    expect(
      codes(await run(installed("1.0.0-beta.1"), { ...nuxt1, "@nuxtjs/mcp-toolkit": "beta" })),
    ).toEqual([]);
    expect(codes(await run(installed("0.24.5"), nuxt1))).toEqual([
      "MCP0004 server/mcp/tools/order.ts",
      "MCP0012 server/mcp/tools/order.ts",
    ]);
  });

  test("keeps the 0.x SDK model for @nuxtjs/mcp-toolkit 0.x", async () => {
    expect(
      codes(
        await run(
          {
            "server/mcp/tools/raw.ts": tool(
              `${output}, handler: () => ({ content: [{ type: 'text', text: '1' }], structuredContent: { id: 1 } })`,
            ),
            "server/mcp/tools/get.ts": tool("handler: ({ id }) => String(id)"),
          },
          nuxt0,
        ),
      ),
    ).toEqual([]);
  });
});

describe("nitro-mcp-toolkit", () => {
  test("reports a returned plain object, which the toolkit indents", async () => {
    const found = await run(
      {
        "server/mcp/tools/plain.ts": tool("handler: () => ({ id: 1 })", "nitro-mcp-toolkit"),
        "server/mcp/tools/typed.ts": tool(
          `${output}, handler: () => ({ id: 1 })`,
          "nitro-mcp-toolkit",
        ),
        "server/mcp/tools/text.ts": tool("handler: () => 'ok'", "nitro-mcp-toolkit"),
      },
      nitro,
      "vite",
    );
    expect(codes(found)).toEqual(["MCP0004 server/mcp/tools/plain.ts"]);
    expect(found[0]?.message).toContain("nitro-mcp-toolkit sends as");
    expect(found[0]?.message).not.toContain("jsonResult");
  });

  test("names a file-discovered tool in kebab case", async () => {
    const found = await run(
      {
        "server/mcp/tools/getUser.ts":
          "import { defineMcpTool } from 'nitro-mcp-toolkit'\nexport default defineMcpTool({ annotations: { readOnlyHint: true }, handler: () => 'ok' })\n",
      },
      nitro,
      "vite",
    );
    expect(found.map(({ code, tool }) => `${code} ${tool}`)).toEqual(["MCP0001 get-user"]);
  });
});
