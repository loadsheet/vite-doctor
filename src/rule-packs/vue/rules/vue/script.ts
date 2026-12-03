import type { Program } from "oxc-parser";
import { parseScriptSync } from "../../../../core/internal/script.js";

type ScriptParseLang = "js" | "jsx" | "ts" | "tsx";

export function parseScript(
  file: string,
  source: string,
  lang = langFromFile(file),
): Program | null {
  try {
    return parseScriptSync(file, source, { sourceType: "module", lang }).program;
  } catch {
    return null;
  }
}

function langFromFile(file: string): ScriptParseLang {
  return file.endsWith(".tsx")
    ? "tsx"
    : file.endsWith(".jsx")
      ? "jsx"
      : file.endsWith(".ts") || file.endsWith(".vue")
        ? "ts"
        : "js";
}
