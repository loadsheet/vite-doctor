import { isAbsolute, relative } from "pathe";
import type { RuleContext } from "./primitives.js";

/** Formats a file path relative to the project root, as diagnostics print it. */
export function projectRelative(ctx: RuleContext): (file: string) => string {
  return (file) => relative(ctx.project.root, file);
}

/** Whether `path` is `dir` or a path inside it. */
export function isInside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

/** Whether `file` is `dir` or inside it, compared through `relative` so separators and `..` resolve. */
export function isInsideOrSame(file: string, dir: string): boolean {
  const path = relative(dir, file);
  return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
}

/** Like `isInsideOrSame`, but `dir` itself does not count. */
export function isStrictlyInside(file: string, dir: string): boolean {
  const path = relative(dir, file);
  return path !== "" && !path.startsWith("../") && path !== ".." && !isAbsolute(path);
}

/** `path` with Windows separators turned into `/`. */
export function toPosixPath(path: string): string {
  return path.replace(/\\/g, "/");
}
