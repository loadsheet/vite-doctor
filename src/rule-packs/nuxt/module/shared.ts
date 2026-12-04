import type { Nuxt } from "nuxt/schema";
import { resolve } from "pathe";
import { isRecord } from "../../../core/internal/utils.js";
import type { NuxtManifestHost } from "./evidence.js";

export function toArray<T>(value: readonly T[] | Record<string, T> | undefined | null): T[];

export function toArray(value: unknown): unknown[];

export function toArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return [...value];
  if (isRecord(value)) return Object.values(value);
  return [];
}

// Reads a property off a value that may be an object or a function, such as a Nuxt module entry.
export function readKey(value: unknown, key: string): unknown {
  return (typeof value === "object" && value !== null) || typeof value === "function"
    ? Reflect.get(value, key)
    : undefined;
}

export function readText(value: unknown, key: string): string | undefined {
  const found = readKey(value, key);
  return typeof found === "string" ? found : undefined;
}

export function isRegistrationMode(mode: unknown): mode is "client" | "server" | "all" {
  return mode === "client" || mode === "server" || mode === "all";
}

// Kit functions want the whole Nuxt, and only read the fields a real instance always has.
export function asNuxt(host: NuxtManifestHost): Nuxt {
  return host as Nuxt;
}

export function normalizeDirs(
  rootDir: string,
  dirs: ReadonlyArray<string | { path?: string } | null | undefined>,
): string[] {
  return dirs.flatMap((dir) => {
    const path = typeof dir === "string" ? dir : dir?.path;
    return path ? [resolve(rootDir, path)] : [];
  });
}

export function normalizePluginFiles(
  rootDir: string,
  plugins: ReadonlyArray<string | { src?: string; file?: string }>,
): string[] {
  return plugins.flatMap((plugin) => {
    const file = typeof plugin === "string" ? plugin : (plugin.src ?? plugin.file);
    return file ? [resolve(rootDir, file)] : [];
  });
}
