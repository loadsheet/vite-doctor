import { createRule } from "../../../core/index.js";
import { diagnostics } from "../diagnostics.js";
import {
  collectMcpTools,
  toolLabel,
  type McpToolDefinition,
  type McpToolReturn,
} from "./shared.js";

/**
 * Whether the library checks this returned object against `outputSchema` and finds no
 * `structuredContent`. h3-mcp skips the check for a truthy `isError` or a `resultType` other than
 * `"complete"`; the SDK only for a truthy `isError`. A value Doctor can't read may exempt it.
 */
function missesStructuredContent(tool: McpToolDefinition, output: McpToolReturn): boolean {
  const keys = output.keys;
  if (!keys) return false;
  const { isError, resultType, structuredContent } = output.flags;
  if (isError === null || isError?.value) return false;
  if (structuredContent === null || (structuredContent && structuredContent.value !== undefined))
    return false;
  const h3Mcp = tool.library === "h3-mcp" || tool.library === "nitro-mcp-toolkit";
  if (
    resultType === null ||
    (resultType && resultType.value !== undefined && !(h3Mcp && resultType.value === "complete"))
  )
    return false;
  switch (tool.library) {
    case "h3-mcp":
    case "@nuxtjs/mcp-toolkit":
      return true;
    // nitro-mcp-toolkit puts a plain returned object in `structuredContent` itself.
    case "nitro-mcp-toolkit":
      return output.explicit;
    // The SDK checks output only on results that carry `content`.
    case "@modelcontextprotocol/sdk":
      return keys.includes("content");
    default:
      return false;
  }
}

/**
 * With an `outputSchema`, nitro-mcp-toolkit sends any returned object as the data itself, so an
 * envelope not wrapped in `toolResult()` becomes `structuredContent`, `content` and all.
 */
function envelopeAsData(tool: McpToolDefinition, output: McpToolReturn): boolean {
  if (tool.library !== "nitro-mcp-toolkit" || output.explicit || !output.keys) return false;
  return output.keys.includes("structuredContent") || output.keys.includes("isError");
}

function advice(tool: McpToolDefinition, output: McpToolReturn) {
  const label = toolLabel(tool);
  const where = output.helper ? ` from ${output.helper.displayPath}` : "";
  if (envelopeAsData(tool, output))
    return {
      why: `MCP tool ${label} declares an \`outputSchema\` and returns an MCP result envelope${where} without \`toolResult()\`. With an \`outputSchema\`, nitro-mcp-toolkit treats any returned object as the data, so it sends the whole envelope as \`structuredContent\`, which doesn't match the schema; nitro-mcp-toolkit 1.x fails the call with JSON-RPC error -32603.`,
      fix: "Return the data object itself, which nitro-mcp-toolkit puts in `structuredContent`, or wrap the envelope in `toolResult()` so the toolkit sends it as written.",
      brief: "returns an envelope without toolResult()",
    };
  switch (tool.library) {
    case "h3-mcp":
      return {
        why: `MCP tool ${label} declares an \`outputSchema\` but returns an object without \`structuredContent\`${where}. h3-mcp (okmcp) answers every such call with JSON-RPC error -32602 \`Tool result is missing structuredContent\`, so the client gets an error instead of the result.`,
        fix: "Add `structuredContent` with the data the `outputSchema` describes, and keep `content` as its text form. Remove `outputSchema` if the tool has no structured result.",
      };
    case "nitro-mcp-toolkit":
      return {
        why: `MCP tool ${label} declares an \`outputSchema\` but returns \`toolResult()\` without \`structuredContent\`${where}. nitro-mcp-toolkit sends a \`toolResult()\` envelope as written and then fails the call with a JSON-RPC error, so the client gets an error instead of the result.`,
        fix: "Return the data object itself, which nitro-mcp-toolkit puts in `structuredContent`, or add `structuredContent` to the `toolResult()` envelope.",
      };
    default:
      return {
        why: `MCP tool ${label} declares an \`outputSchema\` but returns an object without \`structuredContent\`${where}. The MCP SDK fails every such call with \`Output validation error: … has an output schema but no structured content was provided\`.`,
        fix:
          tool.library === "@nuxtjs/mcp-toolkit"
            ? "Return `{ structuredContent: data }` with the data the `outputSchema` describes; the toolkit fills `content` from it. Remove `outputSchema` if the tool has no structured result."
            : "Add `structuredContent` with the data the `outputSchema` describes, and keep `content` as its text form. Remove `outputSchema` if the tool has no structured result.",
      };
  }
}

export const outputSchemaNeedsStructuredContent = createRule({
  meta: {
    id: "mcp/tools/output-schema-needs-structured-content",
    title: "Return structuredContent from MCP tools with an outputSchema",
    description:
      "Report MCP tools that declare an `outputSchema` and return an object literal without `structuredContent`, directly or from a helper up to two calls deep, and nitro-mcp-toolkit tools that return a result envelope without `toolResult()`.",
    why: "A tool with an `outputSchema` promises structured results, and MCP requires `structuredContent` in each of them. h3-mcp (okmcp) answers a result without it with JSON-RPC error -32602, and the MCP SDK, which @nuxtjs/mcp-toolkit 0.x builds on, fails the call with an output validation error. nitro-mcp-toolkit, which @nuxtjs/mcp-toolkit 1.x builds on, fills `structuredContent` from a returned data object, but treats a returned envelope as data unless it's wrapped in `toolResult()`. The tool works in tests that call the handler directly and fails for every client.",
    recommendedReplacement:
      "Return the data the `outputSchema` describes in `structuredContent`, and keep `content` as its text form.",
    examples: [
      {
        title: "Return the structured result",
        language: "ts",
        invalid:
          "defineTool({\n  name: 'get_order',\n  outputSchema: { type: 'object', properties: { id: { type: 'string' } } },\n  handler: async () => ({ content: [{ type: 'text', text: 'ord_1' }] }),\n})",
        valid:
          "defineTool({\n  name: 'get_order',\n  outputSchema: { type: 'object', properties: { id: { type: 'string' } } },\n  handler: async () => ({\n    content: [{ type: 'text', text: 'ord_1' }],\n    structuredContent: { id: 'ord_1' },\n  }),\n})",
      },
    ],
    category: "tools",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    diagnosticCodes: ["MCP0012"],
    docsUrl: "https://modelcontextprotocol.io/specification/2025-11-25/server/tools#output-schema",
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
          const schema = tool.outputSchema;
          if (!schema || tool.optionsSpread) continue;
          for (const output of tool.returns) {
            if (!missesStructuredContent(tool, output) && !envelopeAsData(tool, output)) continue;
            const { why, fix, brief = "returns no structuredContent" } = advice(tool, output);
            ctx.report(diagnostics.MCP0012({ why, fix }), {
              ruleId: "mcp/tools/output-schema-needs-structured-content",
              severity: ctx.severity,
              category: "tools",
              file: tool.file,
              range: output.range,
              confidence: "heuristic-high",
              data: tool.name ? { tool: tool.name.value } : undefined,
              brief,
              evidence: [
                {
                  kind: "ast",
                  file: tool.file,
                  range: schema.range,
                  summary: "The tool declares an `outputSchema`.",
                },
                {
                  kind: "ast",
                  file: output.helper?.file ?? tool.file,
                  range: output.helper?.range ?? output.range,
                  summary: `The returned object sets ${output.keys!.length ? output.keys!.map((key) => `\`${key}\``).join(", ") : "no keys"}.`,
                },
              ],
            });
          }
        }
      },
    };
  },
});
