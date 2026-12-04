import { createHash } from "node:crypto";
import { matchesGlob } from "node:path";

export const VERSION = "0.0.0";
export const DEFAULT_WEIGHTS = { blocker: 15, error: 8, warn: 3, info: 1 };

export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function nativeMatch(value: string, pattern: string): boolean {
  if (matchesGlob(value, pattern)) return true;
  return value === pattern || value.includes(pattern);
}

/** Offsets of a script node (`start`/`end` or `range`) or a template node (`loc`). */
export function nodeOffsets(node: unknown): { start: number; end: number } | undefined {
  const value = node as {
    start?: number;
    end?: number;
    range?: [number, number];
    loc?: { start?: { offset?: number }; end?: { offset?: number } };
  };
  const start = value.start ?? value.range?.[0] ?? value.loc?.start?.offset;
  if (typeof start !== "number") return undefined;
  const end = value.end ?? value.range?.[1] ?? value.loc?.end?.offset ?? start;
  return { start, end };
}

export function shellArgument(value: string): string {
  return /^[a-zA-Z0-9_./:@,+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The `code` of a Node.js system error, such as `ENOENT`. */
export function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

/** The value `record` holds under its own `key`, or `undefined` when it has none. */
export function ownValue<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
