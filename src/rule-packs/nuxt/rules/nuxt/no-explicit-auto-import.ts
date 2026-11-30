import { basename, dirname, extname, isAbsolute, resolve } from "pathe";
import type { AutoImportEntry, ImportGraph, RuleContext } from "../../../../core/index.js";
import { isTransformedNitroFile } from "../../../../core/internal/auto-import-edges.js";
import { parseScript } from "../../../../core/internal/script.js";
// oxlint-disable-next-line no-restricted-imports -- the import graph leaves out test code, which loads server files too.
import { selectSourceInventory } from "../../../../core/internal/source-inventory.js";
import { isServerRuntimeFile, isServerRuntimePath } from "./file-classification.js";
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
    cacheScope: "none",
    requires: { script: true, nuxt: true, crossFile: true },
  },
  async create(ctx) {
    const registry = autoImportRegistry(ctx);
    if (!registry) return;
    if (registry.owner === "Nitro" && (await loadedOutsideNitro(ctx, registry.aliases))) return;
    return {
      ImportDeclaration(node: AnyNode) {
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

const outsideNitro = new WeakMap<ImportGraph, Set<string>>();

/**
 * Whether code that Nitro does not bundle also loads this server file, so its imports must stay
 * explicit: tests, scripts and app code, and config files such as `server/auth.config.ts`, which
 * Nuxt modules load with jiti at build time.
 */
async function loadedOutsideNitro(ctx: RuleContext, aliases: Record<string, string>) {
  const graph = await ctx.inventory.importGraph();
  let reached = outsideNitro.get(graph);
  if (!reached) {
    const pending = [
      ...graph.files.filter(
        (file) => !isServerRuntimePath(ctx, file) || /\.config\.[cm]?[jt]s$/.test(basename(file)),
      ),
      ...(await testImports(ctx, aliases)),
    ];
    reached = new Set(pending);
    while (pending.length) {
      for (const edge of graph.importsOf(pending.pop()!)) {
        if (edge.typeOnly) continue;
        // The graph leaves `@@/` and Nuxt aliases such as `#server` unresolved.
        const to = edge.to ?? (edge.kind === "auto-import" ? null : importedFile(edge));
        if (!to || reached.has(to)) continue;
        reached.add(to);
        pending.push(to);
      }
    }
    outsideNitro.set(graph, reached);
  }
  return reached.has(resolve(ctx.project.root, ctx.file.path));

  function importedFile({ specifier, from }: { specifier: string; from: string }) {
    const target = resolveImportSource(ctx, specifier, aliases, from);
    return target && resolveSourceFile(ctx, target);
  }
}

/** Source files that test code imports. Test runners load them without Nitro's transform. */
async function testImports(ctx: RuleContext, aliases: Record<string, string>) {
  const { testFiles } = await selectSourceInventory(ctx.project.root, {}, {}, ctx.project, {
    testFiles: true,
  });
  const imported: string[] = [];
  for (const { path } of testFiles) {
    const text = ctx.fs.readText(path);
    const ast = text === undefined ? null : parseScript(path, text);
    if (!ast) continue;
    const { specifiers, globs } = runtimeImports(ast);
    for (const specifier of specifiers) {
      const target = resolveImportSource(ctx, specifier, aliases, path);
      const file = target && resolveSourceFile(ctx, target);
      if (file) imported.push(file);
    }
    for (const pattern of globs) {
      if (pattern.startsWith("!")) continue;
      const cwd = pattern.startsWith("/") ? ctx.project.root : dirname(path);
      imported.push(...ctx.fs.glob(pattern.replace(/^\//, ""), { cwd }).map(canonicalPath));
    }
  }
  return imported;
}

interface RuntimeImports {
  specifiers: string[];
  /** `import.meta.glob` patterns, which Vite and Vitest expand to imports. */
  globs: string[];
}

function runtimeImports(
  node: unknown,
  found: RuntimeImports = { specifiers: [], globs: [] },
): RuntimeImports {
  if (Array.isArray(node)) {
    for (const child of node) runtimeImports(child, found);
    return found;
  }
  if (!node || typeof node !== "object") return found;
  const item = node as AnyNode;
  const source = item.source?.type === "Literal" ? item.source.value : undefined;
  if (
    typeof source === "string" &&
    ((item.type === "ImportDeclaration" && item.importKind !== "type") ||
      ((item.type === "ExportNamedDeclaration" || item.type === "ExportAllDeclaration") &&
        item.exportKind !== "type") ||
      item.type === "ImportExpression")
  )
    found.specifiers.push(source);
  if (isImportMetaGlob(item)) {
    const [patterns] = item.arguments;
    for (const pattern of patterns?.type === "ArrayExpression" ? patterns.elements : [patterns]) {
      if (pattern?.type === "Literal" && typeof pattern.value === "string")
        found.globs.push(pattern.value);
    }
  }
  for (const [key, child] of Object.entries(item)) {
    if (key !== "source" && child && typeof child === "object") runtimeImports(child, found);
  }
  return found;
}

function isImportMetaGlob(node: AnyNode) {
  const callee = node.type === "CallExpression" ? node.callee : undefined;
  return (
    callee?.type === "MemberExpression" &&
    callee.property?.name === "glob" &&
    callee.object?.type === "MetaProperty" &&
    callee.object.meta?.name === "import" &&
    callee.object.property?.name === "meta"
  );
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
  from = ctx.file.path,
): string | null {
  if (isAbsolute(source)) return canonicalPath(source);
  if (source.startsWith("~~/") || source.startsWith("@@/"))
    return canonicalPath(resolve(ctx.project.root, source.slice(3)));
  if (source.startsWith("~/") || source.startsWith("@/"))
    return canonicalPath(resolve(ctx.project.nuxt!.appDir, source.slice(2)));
  if (source.startsWith(".")) return canonicalPath(resolve(dirname(from), source));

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

const SOURCE_EXTENSIONS = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"];

function resolveSourceFile(ctx: RuleContext, path: string): string | null {
  const entry = ctx.fs.stat(path);
  if (entry?.isFile()) return path;
  // `./index.post` names `index.post.ts`, so only a script extension marks a missing file.
  if ((entry && !entry.isDirectory()) || (!entry && SOURCE_EXTENSIONS.includes(extname(path))))
    return null;
  if (ctx.fs.exists(resolve(path, "package.json"))) return null;
  const candidates = [path, resolve(path, "index")].flatMap((base) =>
    SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`),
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
