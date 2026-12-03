import { relative } from "pathe";
import type { DiagnosticEvidence, RuleContext, SourceRange } from "../../../core/index.js";
import { sha256 } from "../../../core/internal/utils.js";
import type { NodeOf } from "../../../core/ast.js";
import { readMcpTools } from "./inventory/read.js";

export function definedToolFingerprint(
  ctx: RuleContext,
  ruleId: string,
  file: string,
  tool: string,
): string {
  return sha256(JSON.stringify([ruleId, relative(ctx.project.root, file), tool]));
}

export type McpLibrary =
  | "h3-mcp"
  | "nitro-mcp-toolkit"
  | "@nuxtjs/mcp-toolkit"
  | "@vite-hub/mcp"
  | "@modelcontextprotocol/sdk";

export interface McpStaticValue {
  value: string;
  source: "literal" | "file";
  range: SourceRange;
}

export type AnnotationValue =
  | { state: "resolved"; value: NodeOf<"Literal">["value"] | undefined }
  | { state: "invalid" | "unknown" };

export type McpToolAnnotations =
  | { state: "absent" }
  | {
      state: "resolved";
      range: SourceRange;
      values: Map<string, AnnotationValue>;
      /** Shared objects spread into the annotations, as `name (file)`. */
      spreads: string[];
    }
  | { state: "partial"; range: SourceRange; reason: string };

/** One tool definition as the MCP Tool Inventory reads it from source. */
export interface McpToolDefinition {
  file: string;
  displayPath: string;
  library: McpLibrary;
  /** The definition call's callee, where diagnostics anchor when no field fits. */
  callee: SourceRange;
  name?: McpStaticValue;
  title?: McpStaticValue;
  description?: McpStaticValue;
  annotations: McpToolAnnotations;
  /** Output the tool returns as indented JSON text. */
  indentedJson: McpIndentedJson[];
  /** The module the definition helper comes from, such as `h3-mcp/modern`. */
  importSource: string;
  /**
   * Known server registrations: an SDK `McpServer`, a toolkit's discovery directory, or one
   * entry for each slot that lists this tool in an h3-mcp handler's `tools` array.
   */
  servers: readonly string[];
  /** The tool is served only under the 2026-07-28 protocol revision. */
  modernOnly: boolean;
  /** The options spread another object, so any option may be set without Doctor seeing it. */
  optionsSpread: boolean;
  inputSchema?: McpSchema;
  outputSchema?: McpSchema;
  /** The handler's first parameter, when it destructures an object in the tool's file. */
  firstParameterPattern?: { keys: string[]; range: SourceRange };
  /** Object literals the handler returns, directly or from a helper up to two levels deep. */
  returns: McpToolReturn[];
  /** `throw createError()` or `throw new HTTPError()` in the handler body, outside a `try`. */
  httpErrorThrows: McpHttpErrorThrow[];
}

export type McpSchemaShape = "object" | "array" | "primitive" | "unknown";
export type McpSchemaVendor = "zod" | "valibot" | "arktype";

export interface McpSchema {
  /** The option's value in the tool definition. */
  range: SourceRange;
  kind: "json-schema" | "library" | "unknown";
  /** The top-level JSON type the schema advertises, when Doctor can read it. */
  shape: McpSchemaShape;
  /** A schema built by calling a Standard Schema library directly. */
  library?: {
    vendor: McpSchemaVendor;
    source: string;
    factory: string;
    /**
     * Valibot's `object()` serializes with `type: "object"`, so a raw one passes list validation
     * and loses only its fields, which an empty object doesn't have.
     */
    valibotObject?: "empty" | "entries";
    /** The version installed for the file that builds the schema. */
    installedVersion?: string;
  };
  /** Where the schema is built, when the option names a binding. */
  definition?: { file: string; displayPath: string; range: SourceRange };
}

export type McpReturnShape = "array" | "object" | "primitive" | "unknown";

export interface McpToolReturn {
  /** The returned object, or the call that returns it, in the tool's file. */
  range: SourceRange;
  helper?: { file: string; displayPath: string; range: SourceRange };
  /** Undefined when a spread or computed key hides one. */
  keys?: string[];
  structuredContent?: McpReturnShape;
  /**
   * Keys that decide whether the library checks the result against `outputSchema`, with their
   * static value, or `null` when the value isn't static.
   */
  flags: Partial<Record<ResultFlag, { value: unknown } | null>>;
  /** nitro-mcp-toolkit's `toolResult()` wraps the object, so the toolkit sends it as written. */
  explicit: boolean;
}

type ResultFlag = "isError" | "resultType" | "structuredContent";

export interface McpHttpErrorThrow {
  range: SourceRange;
  kind: "createError" | "HTTPError";
}

/**
 * How the indented JSON is made: an indented `JSON.stringify()`, a plain object or array that
 * `@nuxtjs/mcp-toolkit` serializes with an indent, or the toolkit's `jsonResult()` left pretty.
 */
export type McpIndentedJsonSource = "stringify" | "plain-value" | "json-result";

export interface McpIndentedJson {
  source: McpIndentedJsonSource;
  /** The output expression, or the call or binding that returns it, in the tool's file. */
  range: SourceRange;
  /** The output expression inside a helper or another file that the tool returns. */
  helper?: { file: string; displayPath: string; range: SourceRange };
}

export const MCP_PACKAGES = [
  "h3-mcp",
  "okmcp",
  "nitro-mcp-toolkit",
  "@nuxtjs/mcp-toolkit",
  "@vite-hub/mcp",
  "vite-hub",
  "@modelcontextprotocol/sdk",
  "@modelcontextprotocol/server",
];

export function toolLabel(tool: McpToolDefinition): string {
  return tool.name ? `"${tool.name.value}"` : `in ${tool.displayPath}`;
}

export function annotationsEvidence(tool: McpToolDefinition): DiagnosticEvidence[] {
  const { annotations } = tool;
  if (annotations.state !== "resolved")
    return [
      {
        kind: "ast",
        file: tool.file,
        range: tool.callee,
        summary: `This ${tool.library} tool definition has no annotations.`,
      },
    ];
  const keys = [...annotations.values.keys()];
  const via = annotations.spreads.length ? `, including ${annotations.spreads.join(", ")}` : "";
  return [
    {
      kind: "ast",
      file: tool.file,
      range: annotations.range,
      summary: `The annotations set ${keys.length ? keys.map((key) => `\`${key}\``).join(", ") : "no keys"}${via}.`,
    },
  ];
}

const inventories = new WeakMap<object, Promise<McpToolDefinition[]>>();

/** The MCP Tool Inventory for the project, read once per Doctor Run and shared by every MCP Rule. */
export function collectMcpTools(ctx: RuleContext): Promise<McpToolDefinition[]> {
  let inventory = inventories.get(ctx.project);
  if (!inventory) {
    inventory = readMcpTools(ctx);
    inventories.set(ctx.project, inventory);
  }
  return inventory;
}
