import { createRule } from "../../../core/index.js";
import { diagnostics } from "../diagnostics.js";
import {
  collectMcpTools,
  toolLabel,
  type McpIndentedJson,
  type McpToolDefinition,
} from "./shared.js";

function describeOutput(tool: McpToolDefinition, output: McpIndentedJson) {
  const helper = output.helper;
  const where = helper ? ` in ${helper.displayPath}` : "";
  const label = toolLabel(tool);
  if (output.source === "plain-value") {
    const nitro = tool.library === "nitro-mcp-toolkit";
    return {
      why: `MCP tool ${label} returns a plain object or array${where}, which ${nitro ? "nitro-mcp-toolkit" : "@nuxtjs/mcp-toolkit"} sends as \`JSON.stringify(result, null, 2)\`. The indentation reaches the model as tokens that carry no data.`,
      fix: `Compact only the plain-data branch at the MCP tool boundary with \`JSON.stringify(data)\`${nitro ? "" : " or `jsonResult(data, false)`"}. If a helper returns mixed results, await it if needed and pass through strings and MCP result envelopes unchanged. Keep shared helpers' return values unchanged.`,
      evidence:
        "The tool returns an object or array with no array-valued `content`, `structuredContent` key, or `isError` key. The toolkit serializes it with an indent of 2.",
    };
  }
  if (output.source === "json-result")
    return {
      why: `MCP tool ${label} returns \`jsonResult()\`${where} without \`false\` as its second argument, so @nuxtjs/mcp-toolkit indents the JSON. The indentation reaches the model as tokens that carry no data.`,
      fix: `Pass \`false\` as the second argument of \`jsonResult()\`${where}.`,
      evidence: "`jsonResult()` is pretty by default and indents its JSON with 2 spaces.",
    };
  return {
    why: helper
      ? `MCP tool ${label} returns indented JSON from a helper in ${helper.displayPath}. The indentation reaches the model as tokens that carry no data.`
      : `MCP tool ${label} returns indented JSON as its text. The indentation reaches the model as tokens that carry no data.`,
    fix: `Remove only the third argument of \`JSON.stringify()\`${where}; keep the replacer.`,
    evidence: helper
      ? "The helper the tool returns passes an indent to `JSON.stringify()` and returns its string."
      : "`JSON.stringify()` gets an indent, and the tool returns its string.",
  };
}

export const noIndentedJsonOutput = createRule({
  meta: {
    id: "mcp/tools/no-indented-json-output",
    title: "Return compact JSON from MCP tools",
    description:
      "Report MCP tools that return indented JSON as their text: `JSON.stringify(value, replacer, indent)` with an indent, or, with nitro-mcp-toolkit or @nuxtjs/mcp-toolkit, a plain object or array, or 0.x `jsonResult(data)`, which the toolkit indents.",
    why: "The model reads a tool's text result as tokens in its context window. Indentation adds a newline and spaces before every key and item, which carries no data: in the Quiver Portal MCP it was about a third of each answer's characters. Claude Code replaces a result over 50,000 characters with the path of a file that holds it, so padding pushes a large answer past that limit sooner.",
    recommendedReplacement:
      "Remove only the third argument of `JSON.stringify(value, replacer, indent)`; keep the replacer. With nitro-mcp-toolkit or @nuxtjs/mcp-toolkit, serialize only plain data with `JSON.stringify(data)`, or pass `false` to 0.x `jsonResult()`, leaving strings and MCP result envelopes unchanged.",
    examples: [
      {
        title: "Return compact JSON",
        language: "ts",
        invalid:
          "export default defineMcpTool({\n  handler: async () => ({\n    content: [{ type: 'text', text: JSON.stringify(await listDrops(), ['id'], 2) }],\n  }),\n})",
        valid:
          "export default defineMcpTool({\n  handler: async () => ({\n    content: [{ type: 'text', text: JSON.stringify(await listDrops(), ['id']) }],\n  }),\n})",
      },
      {
        title: "Return compact JSON from @nuxtjs/mcp-toolkit",
        language: "ts",
        invalid:
          "export default defineMcpTool({\n  handler: async () => ({ drops: await listDrops() }),\n})",
        valid:
          "export default defineMcpTool({\n  handler: async () => JSON.stringify({ drops: await listDrops() }),\n})",
      },
    ],
    category: "tools",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    diagnosticCodes: ["MCP0004"],
    docsUrl: "https://code.claude.com/docs/en/mcp#mcp-output-limits-and-warnings",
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
          for (const output of tool.indentedJson) {
            const { helper } = output;
            const { why, fix, evidence } = describeOutput(tool, output);
            ctx.report(diagnostics.MCP0004({ why, fix }), {
              ruleId: "mcp/tools/no-indented-json-output",
              severity: ctx.severity,
              category: "tools",
              file: tool.file,
              range: output.range,
              confidence: "heuristic-high",
              data: tool.name ? { tool: tool.name.value } : undefined,
              evidence: [
                {
                  kind: "ast",
                  file: helper?.file ?? tool.file,
                  range: helper?.range ?? output.range,
                  summary: evidence,
                },
              ],
            });
          }
        }
      },
    };
  },
});
