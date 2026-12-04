import { dirname, resolve } from "pathe";
import { fileURLToPath } from "node:url";

/** Repository root, two levels above docs/rules. */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export function githubSourceUrl(source: string) {
  return `https://github.com/words-with-agents/vite-doctor/blob/main/${source}`;
}
