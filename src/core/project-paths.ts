import { isAbsolute, relative } from "pathe";
import type { RuleContext } from "./primitives.js";

/** Formats a file path relative to the project root, as diagnostics print it. */
export function projectRelative(ctx: RuleContext): (file: string) => string {
  return (file) => relative(ctx.project.root, file);
}

/**
 * Whether `path` is `dir` or a path inside it. Goes through `relative` rather than a prefix test
 * so a drive letter in another case (`c:/app` and `C:/app/x`) and the filesystem root `/` match.
 */
export function isInside(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

/** `path` with Windows separators turned into `/`. */
export function toPosixPath(path: string): string {
  return path.replace(/\\/g, "/");
}
