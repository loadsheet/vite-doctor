import { basename, dirname, extname, isAbsolute, resolve } from "pathe";
import type { AutoImportEntry, ImportGraph, RuleContext } from "../../../../core/index.js";
import { isTransformedNitroFile } from "../../../../core/internal/auto-import-edges.js";
import { parseScript } from "../../../../core/internal/script.js";
// oxlint-disable-next-line no-restricted-imports -- the import graph leaves out test code, which loads server files too.
import { selectSourceInventory } from "../../../../core/internal/source-inventory.js";
import {
  isNode,
  isNodeOf,
  propertyIdentifier,
  type Node,
  type NodeOf,
  moduleExportName,
} from "../../../../core/ast.js";
import { isServerRuntimeFile, isServerRuntimePath } from "./file-classification.js";
import { createRule, includeTrailingNewline, isNuxtRuntimeFile, toPosixPath } from "./shared.js";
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
    if (registry.owner === "Nitro") {
      if (await loadedOutsideNitro(ctx, registry.aliases)) return;
      if (!(await bundledByNitro(ctx, registry.aliases))) return;
    }
    return {
      ImportDeclaration(node: NodeOf<"ImportDeclaration">) {
        const source = node.source.value;
        const specifiers = node.specifiers.filter((specifier) => {
          if (specifier.type !== "ImportSpecifier") return false;
          if (node.importKind === "type" || specifier.importKind === "type") return false;
          const imported = moduleExportName(specifier.imported);
          const local = specifier.local.name;
          const entry = registry.entries.get(source === "#imports" ? imported : local);
          if (!entry || entry.type) return false;
          if (source === "#imports")
            return local === imported && imported === (entry.as ?? entry.name);
          return (
            imported === entry.name &&
            local === (entry.as ?? entry.name) &&
            sameImportSource(ctx, source, entry.from, registry.aliases)
          );
        });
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
  const aliases = nuxt.manifest?.aliases ?? {};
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

type NuxtProject = NonNullable<RuleContext["project"]["nuxt"]>;
type ReachabilityCache = WeakMap<ImportGraph, WeakMap<NuxtProject, Promise<Set<string>>>>;

const outsideNitro: ReachabilityCache = new WeakMap();
const nitroBundled: ReachabilityCache = new WeakMap();

function projectReachability(
  cache: ReachabilityCache,
  graph: ImportGraph,
  project: NuxtProject,
  collect: () => Promise<Set<string>>,
) {
  let projects = cache.get(graph);
  if (!projects) cache.set(graph, (projects = new WeakMap()));
  let reached = projects.get(project);
  if (!reached) projects.set(project, (reached = collect()));
  return reached;
}

/**
 * Whether code that Nitro does not bundle also loads this server file, so its imports must stay
 * explicit: tests, scripts and app code, and config files such as `server/auth.config.ts`, which
 * Nuxt modules load with jiti at build time.
 */
async function loadedOutsideNitro(ctx: RuleContext, aliases: Record<string, string>) {
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return false;
  const graph = await ctx.inventory.importGraph();
  const reached = await projectReachability(outsideNitro, graph, nuxt, async () =>
    reachableFrom(ctx, graph, aliases, [
      ...graph.files.filter(
        (file) => !isServerRuntimePath(ctx, file) || /\.config\.[cm]?[jt]s$/.test(basename(file)),
      ),
      ...(await testImports(ctx, aliases)),
    ]),
  );
  return reached.has(resolve(ctx.project.root, ctx.file.path));
}

/**
 * Require a path from a resolved Nitro entry, not a directory convention. Scan directories can
 * be overridden and even a registered auto-import source need not be used by the bundle.
 */
async function bundledByNitro(ctx: RuleContext, aliases: Record<string, string>) {
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return false;
  const graph = await ctx.inventory.importGraph();
  const reached = await projectReachability(nitroBundled, graph, nuxt, async () => {
    const { manifest, nitroAutoImports } = nuxt;
    const seeds = [
      ...(manifest?.resolvedServerHandlers ?? []).map((entry) =>
        resolve(ctx.project.root, entry.file),
      ),
      ...(nitroAutoImports?.plugins ?? []),
      ...(nitroAutoImports?.taskHandlers ?? []),
    ];
    return reachableFrom(ctx, graph, aliases, seeds, true);
  });
  return reached.has(resolve(ctx.project.root, ctx.file.path));
}

function reachableFrom(
  ctx: RuleContext,
  graph: ImportGraph,
  aliases: Record<string, string>,
  seeds: string[],
  nitroOnly = false,
) {
  const pending = [...seeds];
  const reached = new Set(pending);
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    for (const edge of graph.importsOf(file)) {
      if (
        edge.typeOnly ||
        (nitroOnly && edge.kind === "auto-import" && edge.autoImportBundle !== "nitro")
      )
        continue;
      // The graph leaves `@@/` and Nuxt aliases such as `#server` unresolved.
      const to = edge.to ?? (edge.kind === "auto-import" ? null : importedFile(edge));
      if (!to || reached.has(to)) continue;
      reached.add(to);
      pending.push(to);
    }
  }
  return reached;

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
    if (!isNodeOf(ast, "Program")) continue;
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
  node: Node,
  found: RuntimeImports = { specifiers: [], globs: [] },
): RuntimeImports {
  const source = runtimeImportSource(node);
  if (source !== undefined) found.specifiers.push(source);
  if (isImportMetaGlob(node)) {
    const patterns = node.arguments.at(0);
    for (const pattern of patterns?.type === "ArrayExpression" ? patterns.elements : [patterns]) {
      if (pattern?.type === "Literal" && typeof pattern.value === "string")
        found.globs.push(pattern.value);
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "source") continue;
    const children: unknown[] = Array.isArray(value) ? value : [value];
    for (const child of children) if (isNode(child)) runtimeImports(child, found);
  }
  return found;
}

/** The literal module a value import, re-export or `import()` loads. */
function runtimeImportSource(node: Node): string | undefined {
  switch (node.type) {
    case "ImportDeclaration":
      return node.importKind === "type" ? undefined : node.source.value;
    case "ExportNamedDeclaration":
    case "ExportAllDeclaration":
      return node.exportKind === "type" ? undefined : node.source?.value;
    case "ImportExpression":
      return node.source.type === "Literal" && typeof node.source.value === "string"
        ? node.source.value
        : undefined;
    default:
      return undefined;
  }
}

function isImportMetaGlob(node: Node): node is NodeOf<"CallExpression"> {
  if (node.type !== "CallExpression") return false;
  const { callee } = node;
  return (
    callee.type === "MemberExpression" &&
    propertyIdentifier(callee) === "glob" &&
    callee.object.type === "MetaProperty" &&
    callee.object.meta.name === "import" &&
    callee.object.property.name === "meta"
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
    // The rule returns before resolving imports when the project has no Nuxt info.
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
  return files.length === 1 ? files[0] : null;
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
