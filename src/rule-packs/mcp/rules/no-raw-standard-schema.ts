import { coerce, lt } from "semver";
import { createRule } from "../../../core/index.js";
import { diagnostics } from "../diagnostics.js";
import { collectMcpTools, toolLabel, type McpSchema, type McpToolDefinition } from "./shared.js";

type LibrarySchema = McpSchema & { library: NonNullable<McpSchema["library"]> };

function isLibrarySchema(schema: McpSchema | undefined): schema is LibrarySchema {
  return schema?.library !== undefined;
}

/** Why h3-mcp would pass this schema through unconverted, or undefined when it converts it. */
function rawReason(tool: McpToolDefinition, schema: LibrarySchema): string | undefined {
  const { vendor, source, factory, installedVersion } = schema.library;
  const version = installedVersion && coerce(installedVersion);
  if (!version) return undefined;
  switch (vendor) {
    case "zod":
      if (source === "zod/v3")
        return "It comes from `zod/v3`, which has no Standard JSON Schema support";
      if (lt(version, "4.2.0"))
        return `Zod ${installedVersion} has no Standard JSON Schema support; Zod adds it in 4.2`;
      return undefined;
    case "arktype":
      return lt(version, "2.1.28")
        ? `ArkType ${installedVersion} has no Standard JSON Schema support; ArkType adds it in 2.1.28`
        : undefined;
    case "valibot":
      // A raw empty `object({})` lists as `{ type: "object" }`, which loses nothing.
      if (schema.library.valibotObject === "empty") return undefined;
      if (tool.library === "nitro-mcp-toolkit")
        return factory.endsWith("Async")
          ? `nitro-mcp-toolkit converts only sync Valibot schemas, and \`${factory}()\` builds an async one`
          : undefined;
      return `Valibot ${installedVersion} has no Standard JSON Schema support`;
  }
}

function fix(tool: McpToolDefinition, schema: LibrarySchema): string {
  switch (schema.library.vendor) {
    case "zod":
      return "Build the schema with Zod 4.2 or later imported from `zod`, which h3-mcp converts itself, or pass the JSON Schema it generates, such as `z.toJSONSchema(schema)` on Zod 4.";
    case "arktype":
      return "Upgrade ArkType to 2.1.28 or later, or pass `schema.toJsonSchema()` instead.";
    case "valibot":
      return tool.library === "nitro-mcp-toolkit"
        ? "Use the sync Valibot API (`object()` instead of `objectAsync()`), which nitro-mcp-toolkit converts, or pass `toJsonSchema(schema)` from `@valibot/to-json-schema`."
        : "Pass `toJsonSchema(schema)` from `@valibot/to-json-schema` instead of the Valibot schema.";
  }
}

export const noRawStandardSchema = createRule({
  meta: {
    id: "mcp/tools/no-raw-standard-schema",
    title: "Give h3-mcp tools a schema it can turn into JSON Schema",
    description:
      "Report h3-mcp and nitro-mcp-toolkit tools whose `inputSchema` or `outputSchema` is a Zod, Valibot, or ArkType schema that the installed version can't turn into JSON Schema.",
    why: 'h3-mcp (okmcp) converts a schema to JSON Schema only through Standard JSON Schema (`~standard.jsonSchema`), which Zod adds in 4.2 and ArkType in 2.1.28, and Valibot doesn\'t have. Any other schema object goes into `tools/list` as it is, so the client gets the library\'s internals, such as `{ kind, entries }` or `_def`, with no `type: "object"`, and MCP SDK clients reject that list. A Valibot `object()` does have `type: "object"`, but clients see none of its fields.',
    recommendedReplacement:
      "Upgrade the schema library to a version with Standard JSON Schema, or pass the JSON Schema the library generates.",
    examples: [
      {
        title: "Pass JSON Schema for a Valibot schema",
        language: "ts",
        invalid:
          "import { defineTool } from 'h3-mcp'\nimport * as v from 'valibot'\n\ndefineTool({\n  name: 'get_order',\n  inputSchema: v.object({ id: v.string() }),\n  handler: ({ id }) => getOrder(id),\n})",
        valid:
          "import { defineTool } from 'h3-mcp'\nimport { toJsonSchema } from '@valibot/to-json-schema'\nimport * as v from 'valibot'\n\ndefineTool({\n  name: 'get_order',\n  inputSchema: toJsonSchema(v.object({ id: v.string() })),\n  handler: ({ id }) => getOrder(id),\n})",
      },
    ],
    category: "tools",
    severity: "error",
    confidence: "manifest-backed",
    fixable: "suggestion",
    diagnosticCodes: ["MCP0013"],
    docsUrl: "https://standardschema.dev/json-schema",
    execution: "workspace",
    cacheScope: "none",
    requires: { crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast", "manifest"],
    cost: "medium",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        for (const tool of await collectMcpTools(ctx)) {
          if (tool.library !== "h3-mcp" && tool.library !== "nitro-mcp-toolkit") continue;
          for (const [option, schema] of [
            ["inputSchema", tool.inputSchema],
            ["outputSchema", tool.outputSchema],
          ] as const) {
            if (!isLibrarySchema(schema)) continue;
            const reason = rawReason(tool, schema);
            if (!reason) continue;
            const { vendor, factory, installedVersion, valibotObject } = schema.library;
            const consequence = valibotObject
              ? 'It has `type: "object"` but keeps its fields in `entries` instead of `properties`, so clients see none of them'
              : 'It has no `type: "object"`, so MCP SDK clients reject the whole list';
            ctx.report(
              diagnostics.MCP0013({
                why: `MCP tool ${toolLabel(tool)} passes a ${vendor === "zod" ? "Zod" : vendor === "arktype" ? "ArkType" : "Valibot"} schema as \`${option}\`. ${reason}, so h3-mcp sends the schema object itself in \`tools/list\`. ${consequence}.`,
                fix: fix(tool, schema),
              }),
              {
                ruleId: "mcp/tools/no-raw-standard-schema",
                severity: ctx.severity,
                category: "tools",
                file: tool.file,
                range: schema.range,
                confidence: "manifest-backed",
                data: { option, vendor, ...(installedVersion ? { installedVersion } : {}) },
                brief: `${option} is a raw ${vendor} schema`,
                evidence: [
                  {
                    kind: "ast",
                    file: schema.definition?.file ?? tool.file,
                    range: schema.definition?.range ?? schema.range,
                    summary: `The schema is built with \`${factory}()\` from \`${schema.library.source}\`.`,
                  },
                  {
                    kind: "manifest",
                    summary: `The installed ${vendor} is ${installedVersion}.`,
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
