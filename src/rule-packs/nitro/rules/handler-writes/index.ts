import { relative } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { analyzeScript, scopeDialect } from "../../../../core/internal/script-scope.js";
import { HandlerWrites, type FileWrites } from "./handler-effects.js";
import { handlersForRequest } from "./routes.js";

/**
 * What the server handlers behind one request do: they only read, at least one of them writes
 * through an API Doctor recognizes, or Doctor cannot tell. `files` are project-relative.
 */
export type RequestHandlerWrites =
  | { kind: "reads"; files: string[] }
  | { kind: "writes"; file: string; label: string }
  | { kind: "unknown" };

const UNKNOWN: RequestHandlerWrites = { kind: "unknown" };

/** The server handlers that serve `method` on `pathname`, and whether they write. */
export function requestHandlerWrites(
  ctx: RuleContext,
  pathname: string,
  method: string,
): RequestHandlerWrites {
  const handlers = handlersForRequest(ctx, pathname, method);
  if (!handlers) return UNKNOWN;
  const files: string[] = [];
  for (const handler of handlers) {
    const file = relative(ctx.project.root, handler.file);
    const writes = handlerFileWrites(ctx, handler.file);
    if (writes.kind === "writes") return { kind: "writes", file, label: writes.label };
    if (writes.kind === "unknown") return UNKNOWN;
    files.push(file);
  }
  return { kind: "reads", files };
}

function handlerFileWrites(ctx: RuleContext, file: string): FileWrites {
  const key = `nitro:handler-writes:${file}`;
  const cached = ctx.cache.get<FileWrites>(key);
  if (cached) return cached;
  const text = ctx.fs.readText(file);
  const scope = text === undefined ? null : analyzeScript(text, scopeDialect(file));
  const result: FileWrites = scope ? new HandlerWrites(scope, ctx).run() : { kind: "unknown" };
  ctx.cache.set(key, result);
  return result;
}
