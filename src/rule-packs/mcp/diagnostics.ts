import { defineDoctorDiagnostics } from "../../core/diagnostics.js";

export const mcpDiagnosticEntries = [
  { code: "MCP0001", ruleId: "mcp/tools/require-annotation-title" },
  { code: "MCP0002", ruleId: "mcp/tools/require-safety-hint" },
  { code: "MCP0003", ruleId: "mcp/tools/valid-name" },
  { code: "MCP0004", ruleId: "mcp/tools/no-indented-json-output" },
  { code: "MCP0011", ruleId: "mcp/tools/unique-name" },
  { code: "MCP0012", ruleId: "mcp/tools/output-schema-needs-structured-content" },
  { code: "MCP0013", ruleId: "mcp/tools/no-raw-standard-schema" },
  { code: "MCP0014", ruleId: "mcp/tools/object-output-schema" },
  { code: "MCP0015", ruleId: "mcp/tools/no-http-error-in-tool" },
  { code: "MCP0016", ruleId: "mcp/tools/no-args-without-input-schema" },
] as const;

export const mcpDiagnosticRegistry = defineDoctorDiagnostics(mcpDiagnosticEntries);

export const diagnostics = mcpDiagnosticRegistry.diagnostics;
