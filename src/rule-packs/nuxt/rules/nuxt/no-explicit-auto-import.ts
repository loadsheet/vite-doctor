import { dirname, extname, isAbsolute, resolve } from "pathe";
import type { AutoImportEntry, RuleContext } from "../../../../core/index.js";
import { isTransformedNitroFile } from "../../../../core/internal/auto-import-edges.js";
import { isServerRuntimeFile } from "./file-classification.js";
import {
  AnyNode,
  createRule,
  includeTrailingNewline,
  isNuxtRuntimeFile,
  toPosixPath,
} from "./shared.js";
import { diagnostics } from "../../diagnostics.js";

export const noExplicitAutoImport = createRule({
  meta: {
    id: "nuxt/imports/no-explicit-auto-import",
    title: "Use configured Nuxt auto-imports directly",
    category: "imports",
    severity: "warn",
    confidence: "manifest-backed",
    fixable: "safe",
    docsUrl: "https://nuxt.com/docs/4.x/guide/concepts/auto-imports#explicit-imports",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    return {
      ImportDeclaration(node: AnyNode) {
        const registry = autoImportRegistry(ctx);
        if (!registry) return;
        const source = String(node.source?.value ?? "");
        const specifiers =
          node.specifiers?.filter((specifier: AnyNode) => {
            if (specifier.type !== "ImportSpecifier") return false;
            if (node.importKind === "type" || specifier.importKind === "type") return false;
            const imported = String(specifier.imported?.name ?? specifier.imported?.value ?? "");
            const local = String(specifier.local?.name ?? imported);
            const entry = registry.entries.get(source === "#imports" ? imported : local);
            if (!entry || entry.type) return false;
            if (source === "#imports")
              return local === imported && imported === (entry.as ?? entry.name);
            return (
              imported === entry.name &&
              local === (entry.as ?? entry.name) &&
              sameImportSource(ctx, source, entry.from, registry.aliases)
            );
          }) ?? [];
        if (!specifiers.length) return;
        const all = specifiers.length === node.specifiers.length;
        ctx.report(
          diagnostics.NUXT0036({
            why: `This imports symbols that ${registry.owner} is configured to auto-import in this file.`,
            fix: "Remove the explicit import when all specifiers are auto-imported.",
          }),
          {
            ruleId: "nuxt/imports/no-explicit-auto-import",
            severity: ctx.severity,
            category: "imports",
            file: ctx.file.path,
            range: ctx.range(node),
            fix: all
              ? {
                  kind: "safe",
                  edits: [
                    {
                      range: {
                        start: node.start,
                        end: includeTrailingNewline(ctx.file.text, node.end),
                      },
                      text: "",
                    },
                  ],
                }
              : null,
          },
        );
      },
    };
  },
});

interface AutoImportRegistry {
  owner: "Nuxt" | "Nitro";
  entries: ReadonlyMap<string, AutoImportEntry>;
  aliases: Record<string, string>;
}

const nitroRegistries = new WeakMap<AutoImportEntry[], Map<string, AutoImportEntry>>();

function autoImportRegistry(ctx: RuleContext): AutoImportRegistry | undefined {
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return;
  const aliases = (nuxt.manifest?.aliases ?? {}) as Record<string, string>;
  if (isNuxtRuntimeFile(ctx)) {
    if (!nuxt.autoImportEnabled || !nuxt.autoImportsAuthoritative) return;
    if (!isAutoImportTransformEnabled(ctx.file.path, nuxt.manifest)) return;
    return { owner: "Nuxt", entries: nuxt.autoImports, aliases };
  }
  // Server files get Nitro's registry only under the evidence the import graph also requires.
  const nitro = nuxt.nitroAutoImports;
  if (
    !isServerRuntimeFile(ctx) ||
    !nitro?.enabled ||
    !nitro.authoritative ||
    !nitro.entries ||
    !nitro.scan ||
    nitro.customResolver !== false ||
    !isTransformedNitroFile(ctx.file.path, ctx.file.text, nitro.transform)
  )
    return;
  let entries = nitroRegistries.get(nitro.entries);
  if (!entries) {
    entries = new Map(nitro.entries.map((entry) => [entry.as ?? entry.name, entry]));
    nitroRegistries.set(nitro.entries, entries);
  }
  return { owner: "Nitro", entries, aliases: { ...aliases, ...nitro.aliases } };
}

function sameImportSource(
  ctx: RuleContext,
  source: string,
  autoImportSource: string,
  aliases: Record<string, string>,
) {
  const explicit = resolveImportSource(ctx, source, aliases);
  const automatic = resolveImportSource(ctx, autoImportSource, aliases);
  if (!explicit || !automatic) return source === autoImportSource;
  if (explicit === automatic) return true;
  const explicitFile = resolveSourceFile(ctx, explicit);
  const automaticFile = resolveSourceFile(ctx, automatic);
  return explicitFile !== null && explicitFile === automaticFile;
}

function resolveImportSource(
  ctx: RuleContext,
  source: string,
  aliasMap: Record<string, string>,
): string | null {
  if (isAbsolute(source)) return canonicalPath(source);
  if (source.startsWith("~~/") || source.startsWith("@@/"))
    return canonicalPath(resolve(ctx.project.root, source.slice(3)));
  if (source.startsWith("~/") || source.startsWith("@/"))
    return canonicalPath(resolve(ctx.project.nuxt!.appDir, source.slice(2)));
  if (source.startsWith(".")) return canonicalPath(resolve(dirname(ctx.file.path), source));

  const aliases = Object.entries(aliasMap).sort(([left], [right]) => right.length - left.length);
  for (const [alias, target] of aliases) {
    if (source !== alias && !source.startsWith(`${alias}/`)) continue;
    return canonicalPath(resolve(String(target), source.slice(alias.length).replace(/^\//, "")));
  }
  return null;
}

function canonicalPath(path: string) {
  return toPosixPath(resolve(path));
}

function resolveSourceFile(ctx: RuleContext, path: string): string | null {
  const entry = ctx.fs.stat(path);
  if (entry?.isFile()) return path;
  if ((entry && !entry.isDirectory()) || (!entry && extname(path))) return null;
  if (ctx.fs.exists(resolve(path, "package.json"))) return null;
  const extensions = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"];
  const candidates = [path, resolve(path, "index")].flatMap((base) =>
    extensions.map((extension) => `${base}${extension}`),
  );
  const files = candidates.filter((candidate) => ctx.fs.stat(candidate)?.isFile());
  return files.length === 1 ? files[0]! : null;
}

function isAutoImportTransformEnabled(
  file: string,
  manifest: NonNullable<RuleContext["project"]["nuxt"]>["manifest"],
) {
  const transform = manifest?.autoImportTransform;
  if (!transform) return true;
  if (transform.include.some((pattern) => matchesPattern(file, pattern))) return true;
  return !transform.exclude.some((pattern) => matchesPattern(file, pattern));
}

function matchesPattern(file: string, pattern: { source: string; flags: string }) {
  try {
    return new RegExp(pattern.source, pattern.flags).test(file);
  } catch {
    return false;
  }
}
