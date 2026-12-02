import { createRule } from "../../../core/index.js";
import { diagnostics } from "../diagnostics.js";
import { collectMcpTools, toolLabel } from "./shared.js";

export const noHttpErrorInTool = createRule({
  meta: {
    id: "mcp/tools/no-http-error-in-tool",
    title: "Report MCP tool failures as tool results, not h3 HTTP errors",
    description:
      "Report `throw createError()` and `throw new HTTPError()` in an h3-mcp tool handler, outside a `try` that catches them.",
    why: "h3-mcp (okmcp) turns a plain thrown `Error` into an `isError` tool result the model can read and react to, but it lets an h3 `HTTPError` through as a JSON-RPC protocol error. Clients treat that as a broken server rather than a failed tool call, and on the 2026-07-28 revision h3-mcp answers HTTP 500 with `-32603 Internal error` and drops the message. nitro-mcp-toolkit and @nuxtjs/mcp-toolkit convert `HTTPError` themselves, so this applies to h3-mcp only.",
    recommendedReplacement:
      "Throw a plain `Error` with the message the model should see, or return `{ content: [...], isError: true }`.",
    examples: [
      {
        title: "Return the failure as a tool result",
        language: "ts",
        invalid:
          "defineTool({\n  name: 'get_order',\n  inputSchema,\n  handler: async ({ id }) => {\n    const order = await findOrder(id)\n    if (!order) throw createError({ status: 404, message: `Order ${id} not found` })\n    return orderResult(order)\n  },\n})",
        valid:
          "defineTool({\n  name: 'get_order',\n  inputSchema,\n  handler: async ({ id }) => {\n    const order = await findOrder(id)\n    if (!order) throw new Error(`Order ${id} not found`)\n    return orderResult(order)\n  },\n})",
      },
    ],
    category: "tools",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    diagnosticCodes: ["MCP0015"],
    docsUrl: "https://modelcontextprotocol.io/specification/2025-11-25/server/tools#error-handling",
    execution: "workspace",
    cacheScope: "none",
    requires: { crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast"],
    cost: "medium",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        for (const tool of await collectMcpTools(ctx)) {
          if (tool.library !== "h3-mcp") continue;
          for (const thrown of tool.httpErrorThrows) {
            const call = thrown.kind === "createError" ? "createError()" : "new HTTPError()";
            const consequence = tool.modernOnly
              ? "This server speaks only the 2026-07-28 revision, where h3-mcp answers HTTP 500 with `-32603 Internal error` and drops the message."
              : "The client gets a JSON-RPC protocol error instead of an `isError` result, so the model can't read the failure, and on the 2026-07-28 revision h3-mcp answers HTTP 500 with `-32603 Internal error` and drops the message.";
            ctx.report(
              diagnostics.MCP0015({
                why: `MCP tool ${toolLabel(tool)} throws \`${call}\` from its handler. h3-mcp passes an h3 \`HTTPError\` through as a protocol error. ${consequence}`,
                fix: "Throw a plain `Error` with the message the model should see, which h3-mcp turns into an `isError` result, or return `{ content: [{ type: 'text', text }], isError: true }`.",
              }),
              {
                ruleId: "mcp/tools/no-http-error-in-tool",
                severity: ctx.severity,
                category: "tools",
                file: tool.file,
                range: thrown.range,
                confidence: "heuristic-high",
                data: tool.name
                  ? { tool: tool.name.value, thrown: thrown.kind }
                  : { thrown: thrown.kind },
                brief: `throws ${call}`,
                evidence: [
                  {
                    kind: "ast",
                    file: tool.file,
                    range: thrown.range,
                    summary: `The handler throws \`${call}\` outside a \`try\` that catches it.`,
                  },
                ],
              },
            );
          }
        }
      },
    };
  },
});
