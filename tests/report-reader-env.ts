import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harnesses } from "readerly";
import { vi } from "vite-plus/test";

export const agentMarkers = new Set<string>([
  "AI_AGENT",
  "AGENT",
  "CLAUDE_CODE",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "OPENCODE_CLIENT",
]);
for (const harness of harnesses) {
  for (const marker of [...(harness.strong ?? []), ...(harness.weak ?? [])]) {
    agentMarkers.add(typeof marker === "string" ? marker : marker[0]);
  }
}

/**
 * Clears every agent marker Doctor or readerly reads, then stubs `env`, so a test sees the same Report
 * Reader inside an agent, in CI, or in a terminal. Undo with `vi.unstubAllEnvs()`.
 */
export function stubReaderEnv(env: Record<string, string | undefined>): void {
  for (const name of agentMarkers) vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
}

/**
 * Writes an MCP server project whose tools break every source MCP Rule, so a run reports enough
 * Diagnostics that the default Report Budget has to hide some.
 */
export function writeMcpToolProject(root: string, tools = 30): void {
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "app",
      type: "module",
      dependencies: { "nitro-mcp-toolkit": "^0.4.0", h3: "^2.0.0" },
    }),
  );
  const dir = join(root, "server/mcp/tools");
  mkdirSync(dir, { recursive: true });
  for (let index = 0; index < tools; index++) {
    const output = index % 2 ? "JSON.stringify({ index }, null, 2)" : "'ok'";
    writeFileSync(
      join(dir, `tool-${index}.ts`),
      `import { defineMcpTool } from 'nitro-mcp-toolkit'\nexport default defineMcpTool({ name: 'tool ${index} with spaces', handler: () => ${output} })\n`,
    );
  }
}
