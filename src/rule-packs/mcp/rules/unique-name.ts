import { relative } from "pathe";
import { createRule } from "../../../core/index.js";
import { diagnostics } from "../diagnostics.js";
import {
  collectMcpTools,
  definedToolFingerprint,
  type McpStaticValue,
  type McpToolDefinition,
} from "./shared.js";

type NamedTool = McpToolDefinition & { name: McpStaticValue };

function hasName(tool: McpToolDefinition): tool is NamedTool {
  return tool.name !== undefined;
}

function consequence(tool: McpToolDefinition): string {
  switch (tool.library) {
    case "h3-mcp":
      return "h3-mcp (okmcp) answers the whole `tools/list` with HTTP 500, so the client sees none of the server's tools.";
    case "nitro-mcp-toolkit":
      return "nitro-mcp-toolkit refuses to start the server and lists both files in its error.";
    case "@nuxtjs/mcp-toolkit":
      return "@nuxtjs/mcp-toolkit registers both on one SDK server, and the SDK throws `Tool … is already registered`, so the MCP endpoint fails.";
    default:
      return "The MCP SDK throws `Tool … is already registered` when the second `registerTool()` runs, so the server never starts.";
  }
}

function serverLabel(tool: McpToolDefinition): string {
  switch (tool.library) {
    case "h3-mcp":
      return "the same `defineMcpHandler()`";
    case "@modelcontextprotocol/sdk":
      return "the same `McpServer`";
    default:
      return "the same tools directory";
  }
}

export const uniqueName = createRule({
  meta: {
    id: "mcp/tools/unique-name",
    title: "Give every MCP tool on a server its own name",
    description:
      "Report MCP tools that register on the same server under the same name: SDK tools on one `McpServer`, toolkit tools discovered from one `mcp/tools` directory, or entries in the same h3-mcp handler's `tools` array.",
    why: "Clients call a tool by name, so MCP requires names to be unique within a server. h3-mcp (okmcp) answers the whole `tools/list` with HTTP 500 when two tools share a name, so the client sees no tools at all. nitro-mcp-toolkit refuses to start, and the MCP SDK, which @nuxtjs/mcp-toolkit builds on, throws when the second tool registers.",
    recommendedReplacement:
      "Rename one of the tools or remove a repeated registration. For file-discovered tools, rename the file or set `name` on the definition.",
    examples: [
      {
        title: "Name each tool once",
        language: "ts",
        invalid:
          "// server/mcp/tools/orders/list.ts\nexport default defineMcpTool({ handler: listOrders })\n// server/mcp/tools/users/list.ts\nexport default defineMcpTool({ handler: listUsers })",
        valid:
          "// server/mcp/tools/orders/list.ts\nexport default defineMcpTool({ name: 'list_orders', handler: listOrders })\n// server/mcp/tools/users/list.ts\nexport default defineMcpTool({ name: 'list_users', handler: listUsers })",
      },
    ],
    category: "tools",
    severity: "error",
    confidence: "heuristic-high",
    fixable: false,
    diagnosticCodes: ["MCP0011"],
    docsUrl: "https://modelcontextprotocol.io/specification/2025-11-25/server/tools#tool-names",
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
        const servers = new Map<string, NamedTool[]>();
        for (const tool of await collectMcpTools(ctx)) {
          if (!hasName(tool)) continue;
          for (const server of tool.servers) {
            const key = `${server}\0${tool.name.value}`;
            const registrations = servers.get(key);
            if (registrations) registrations.push(tool);
            else servers.set(key, [tool]);
          }
        }
        for (const tools of servers.values()) {
          if (tools.length < 2) continue;
          const definitions = new Set(tools);
          for (const tool of definitions) {
            const name = tool.name;
            const others = [...definitions]
              .filter((other) => other !== tool)
              .map((other) => `${other.displayPath}:${other.name.range.line}`);
            const repeated = tools.indexOf(tool) !== tools.lastIndexOf(tool);
            const collision = repeated
              ? `is listed more than once${others.length ? ` and is also used by ${others.join(", ")}` : ""}`
              : `is also used by ${others.join(", ")}`;
            const origin = name.source === "file" ? " Its name comes from the file name." : "";
            ctx.report(
              diagnostics.MCP0011({
                why: `MCP tool name ${JSON.stringify(name.value)} ${collision} on ${serverLabel(tool)}.${origin} ${consequence(tool)}`,
                fix: repeated
                  ? `Remove the repeated entry from the handler's \`tools\` array.${others.length ? " Give the remaining tools distinct names." : ""}`
                  : name.source === "file"
                    ? "Set a distinct `name` on this definition, or rename the file."
                    : "Rename this tool or the other one so each name on the server is unique.",
              }),
              {
                ruleId: "mcp/tools/unique-name",
                severity: ctx.severity,
                category: "tools",
                file: tool.file,
                range: name.range,
                confidence: "heuristic-high",
                fingerprint: definedToolFingerprint(
                  ctx,
                  "mcp/tools/unique-name",
                  tool.file,
                  name.value,
                ),
                brief: `name ${JSON.stringify(name.value)} is used ${tools.length} times`,
                data: { tool: name.value },
                evidence: [...definitions].map((other) => ({
                  kind: "ast" as const,
                  file: other.file,
                  range: other.name.range,
                  summary: `${relative(ctx.project.root, other.file)} registers ${JSON.stringify(name.value)}.`,
                })),
              },
            );
          }
        }
      },
    };
  },
});
