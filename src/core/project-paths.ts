import { relative } from "pathe";
import type { RuleContext } from "./primitives.js";

/** Formats a file path relative to the project root, as diagnostics print it. */
export function projectRelative(ctx: RuleContext): (file: string) => string {
  return (file) => relative(ctx.project.root, file);
}

/** Whether `path` is `dir` or a path inside it. */
export function isInside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

/** `path` with Windows separators turned into `/`. */
export function toPosixPath(path: string): string {
  return path.replace(/\\/g, "/");
}
