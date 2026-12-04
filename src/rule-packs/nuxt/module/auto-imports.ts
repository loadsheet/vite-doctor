import { createIsIgnored, importModule, resolvePath } from "nuxt/kit";
import { isAbsolute, relative } from "pathe";
import type { Import } from "unimport";
import type { DeepPartial, NuxtManifestHost } from "./evidence.js";
import { asNuxt, readKey, readText, toArray } from "./shared.js";

// Use Nuxt's scanner without the public dynamic-import list, which modules can mutate.
export async function scanImportDirs(nuxt: NuxtManifestHost, dirs: string[]): Promise<Import[]> {
  const { scanDirExports } = await importModule<{
    scanDirExports: (
      dirs: string[],
      options: { fileFilter: (file: string) => boolean },
    ) => Promise<Import[]>;
  }>("unimport", { url: new URL(import.meta.resolve("nuxt")) });
  const isIgnored = createIsIgnored(asNuxt(nuxt));
  return scanDirExports(dirs, { fileFilter: (file) => !isIgnored(file) });
}

// Nuxt injects keys per name and source, so keep the source a registration resolves to.
export async function serializeKeyedComposables(nuxt: NuxtManifestHost, rootDir: string) {
  const entries: Array<{ name: string; source?: string }> = [];
  for (const entry of toArray<unknown>(nuxt.options.optimization?.keyedComposables)) {
    const name = typeof entry === "string" ? entry : readText(entry, "name");
    if (name === undefined) continue;
    const source = readText(entry, "source");
    const path = source
      ? await resolvePath(source, {
          cwd: rootDir,
          alias: nuxt.options.alias ?? {},
          fallbackToOriginal: true,
        }).catch(() => undefined)
      : undefined;
    entries.push(path && isAbsolute(path) ? { name, source: relative(rootDir, path) } : { name });
  }
  return entries;
}

export function normalizeAutoImports(imports: ReadonlyArray<DeepPartial<Import>>) {
  return imports.flatMap((entry) =>
    entry.name && entry.from && entry.disabled !== true
      ? [
          {
            name: entry.name,
            as: entry.as,
            from: entry.from,
            type: entry.type === true || undefined,
            priority: typeof entry.priority === "number" ? entry.priority : undefined,
          },
        ]
      : [],
  );
}

export function mergeAutoImportEntries(
  resolved: ReturnType<typeof normalizeAutoImports>,
  raw: ReturnType<typeof normalizeAutoImports>,
) {
  if (!raw.length) return resolved;
  const resolvedEntries = new Map(resolved.map((entry) => [autoImportKey(entry), entry] as const));
  const merged = raw.filter(
    (entry) =>
      autoImportIdentity(entry) !==
      autoImportIdentity(resolvedEntries.get(autoImportKey(entry)) ?? {}),
  );
  return [...merged, ...resolved];
}

function autoImportKey(entry: { name?: string; as?: string }) {
  return entry.as ?? entry.name;
}

function autoImportIdentity(entry: {
  name?: string;
  as?: string;
  from?: string;
  type?: boolean;
  priority?: number;
}) {
  return JSON.stringify([entry.name, entry.as, entry.from, entry.type === true, entry.priority]);
}

export function serializeImportTransform(transform: unknown) {
  const serialize = (patterns: unknown[]) =>
    patterns
      .filter((pattern): pattern is RegExp => pattern instanceof RegExp)
      .map(({ source, flags }) => ({ source, flags }));
  return {
    include: serialize(toArray(readKey(transform, "include"))),
    exclude: serialize(toArray(readKey(transform, "exclude"))),
  };
}
