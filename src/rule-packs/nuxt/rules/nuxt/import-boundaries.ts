import { dirname, isAbsolute, relative, resolve } from "pathe";
import type { ProjectInfo, RuleContext } from "../../../../core/index.js";
import { runtimeMajor } from "../../../nitro/rules/server-layout.js";
import {
  readStaticConfigOptions,
  staticOptionValue,
} from "../../../nitro/rules/nitro-static-config.js";
import { inferNuxtAppSourceDirectory } from "./app-source-directory.js";
import type { Expression } from "oxc-parser";
import { isNode, type Node, type NodeOf } from "../../../../core/ast.js";
import { isInside } from "./file-classification.js";
import { NUXT_APP_DIRS, toPosixPath } from "./shared.js";

export { isInside };

const ROOT_RELATIVE_ALIASES = new Set(["~~", "@@"]);
const SRC_RELATIVE_ALIASES = new Set(["~", "@"]);
export const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/;

export interface LayerDirs {
  root: string;
  srcDir?: string;
  serverDirs: string[];
  sharedDir: string;
  aliases?: Record<string, string>;
}

export type Side = "app" | "shared" | "server";
type NuxtLayer = NonNullable<ProjectInfo["nuxt"]>["layers"][number];

export interface BoundaryFile {
  file: string;
  layer: LayerDirs;
  layers: LayerDirs[];
  side: Side;
}

/** The file being linted, with its layer and side, or nothing for module sources and tests. */
export function boundaryFile(ctx: RuleContext): BoundaryFile | undefined {
  if (ctx.file.sourceKind === "module") return;
  if (TEST_FILE.test(toPosixPath(ctx.file.relativePath))) return;
  const layers = projectLayers(ctx);
  const file = toPosixPath(ctx.file.path);
  const layer = layerFor(ctx, file, layers);
  const side = sideOf(file, layer);
  return side ? { file, layer, layers, side } : undefined;
}

/** A node that names a module: an import, a re-export or an `import()` call. */
export type ImportNode = NodeOf<
  "ImportDeclaration" | "ExportAllDeclaration" | "ExportNamedDeclaration" | "ImportExpression"
>;

export function importVisitor(visit: (node: ImportNode) => void) {
  return {
    ImportDeclaration: visit,
    ExportAllDeclaration: visit,
    ExportNamedDeclaration: visit,
    ImportExpression: visit,
  };
}

export function importSource(node: ImportNode): Expression | undefined {
  return node.source ?? undefined;
}

export function staticString(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis.at(0)?.value.cooked ?? undefined;
  return undefined;
}

export function isTypeOnly(node: ImportNode): boolean {
  if (node.type === "ImportExpression") return false;
  if ((node.type === "ImportDeclaration" ? node.importKind : node.exportKind) === "type")
    return true;
  const kinds = specifierKinds(node);
  return kinds.length > 0 && kinds.every((kind) => kind === "type");
}

/** Whether a declaration that also imports values names a type inline, as in `{ value, type Shape }`. */
export function hasTypeSpecifier(node: ImportNode): boolean {
  return specifierKinds(node).includes("type");
}

function specifierKinds(node: Node): (string | undefined)[] {
  if (node.type === "ImportDeclaration")
    return node.specifiers.map((specifier) =>
      specifier.type === "ImportSpecifier" ? specifier.importKind : undefined,
    );
  if (node.type === "ExportNamedDeclaration")
    return node.specifiers.map((specifier) => specifier.exportKind);
  return [];
}

/** An absolute path for a relative or aliased specifier, or nothing for a bare package. */
export function resolveSpecifier(
  ctx: RuleContext,
  specifier: string,
  { file, layer, side }: BoundaryFile,
): string | undefined {
  if (specifier.startsWith("./") || specifier.startsWith("../"))
    return toPosixPath(resolve(dirname(file), specifier));
  const slash = specifier.indexOf("/");
  const head = slash === -1 ? specifier : specifier.slice(0, slash);
  const rest = slash === -1 ? "" : specifier.slice(slash + 1);
  const nuxt = ctx.project.nuxt;
  const root = toPosixPath(ctx.project.root);
  const nitroAliases = side === "server" ? nuxt?.nitroAutoImports?.aliases : undefined;
  // A missing key reads as undefined.
  const aliases: Partial<Record<string, string>> = nitroAliases ?? nuxt?.manifest?.aliases ?? {};
  if (nitroAliases) {
    const resolved = resolveAlias(root, aliases, specifier);
    if (resolved) return resolved;
  }
  const localLayer =
    !nitroAliases &&
    layer.root !== root &&
    nuxt?.localLayerAliases !== false &&
    isInside(file, layerSrcDir(file, layer));
  if (ROOT_RELATIVE_ALIASES.has(head)) {
    const base = localLayer
      ? layerAlias(layer, head, layer.root)
      : absolute(root, aliases[head] ?? root);
    return rest ? resolveLayerAlias(base, rest, file) : undefined;
  }
  if (SRC_RELATIVE_ALIASES.has(head)) {
    const base = localLayer
      ? layerAlias(layer, head, layerSrcDir(file, layer))
      : absolute(root, aliases[head] ?? rootLayer(ctx).srcDir ?? root);
    return rest ? resolveLayerAlias(base, rest, file) : undefined;
  }
  if (head === "#server") {
    const base = rootLayer(ctx).serverDirs[0];
    return aliases[head] ? resolveAlias(root, aliases, specifier) : base && resolve(base, rest);
  }
  return nitroAliases ? undefined : resolveAlias(root, aliases, specifier);
}

function resolveAlias(root: string, aliases: Partial<Record<string, string>>, specifier: string) {
  const alias = Object.keys(aliases)
    .filter((key) => specifier === key || specifier.startsWith(`${key}/`))
    .sort((a, b) => b.length - a.length)
    .at(0);
  const target = alias === undefined ? undefined : aliases[alias];
  if (!alias || target === undefined) return;
  return toPosixPath(resolve(absolute(root, target), specifier.slice(alias.length + 1)));
}

function layerAlias(layer: LayerDirs, alias: string, fallback: string) {
  const value = layer.aliases?.[alias];
  return value || fallback;
}

function resolveLayerAlias(base: string, rest: string, file: string) {
  return toPosixPath(resolve(dirname(file), base, rest));
}

export function layerSrcDir(file: string, layer: LayerDirs) {
  if (layer.srcDir) return layer.srcDir;
  const appDir = `${layer.root}/app`;
  if (isInside(file, appDir)) return appDir;
  return layer.srcDir ?? layer.root;
}

function absolute(root: string, path: string) {
  return toPosixPath(isAbsolute(path) ? path : resolve(root, path));
}

function projectLayers(ctx: RuleContext): LayerDirs[] {
  const key = "nuxt:import-boundary-layers";
  const cached = ctx.cache.get<LayerDirs[]>(key);
  if (cached) return cached;
  const root = toPosixPath(ctx.project.root);
  const nuxt = ctx.project.nuxt;
  const inventory: NuxtLayer[] = [...(nuxt?.layers ?? [])];
  if (!inventory.some((layer) => absolute(root, layer.root) === root))
    inventory.push({ root, priority: 0 });
  const major = runtimeMajor(ctx.project, "nuxt") ?? 4;
  const compatibility = ctx.project.nuxtCompatibility;
  const usesAppLayout =
    major >= 4 ||
    (major === 3 &&
      compatibility?.state === "resolved" &&
      compatibility.provenance !== "default" &&
      compatibility.version === 4);
  const options = readStaticConfigOptions(ctx, "nuxt");
  const configuredSrc = staticOptionValue(options, (path) => path.join(".") === "srcDir");
  const configuredServer = staticOptionValue(options, (path) => path.join(".") === "serverDir");
  const configuredShared = staticOptionValue(options, (path) => path.join(".") === "dir.shared");
  const rootSrcDir =
    (nuxt?.manifest?.hasManifest ? nuxt.appDir : undefined) ??
    (typeof configuredSrc === "string" && configuredSrc ? configuredSrc : undefined) ??
    (usesAppLayout ? inferNuxtAppSourceDirectory(ctx, root) : undefined) ??
    root;
  const layers = inventory.map((layer): LayerDirs => {
    const layerRoot = absolute(root, layer.root);
    const isRoot = layerRoot === root;
    const staticSrcDir = isRoot && typeof configuredSrc === "string" ? configuredSrc : undefined;
    const srcDir = layer.srcDir ?? (isRoot ? rootSrcDir : undefined);
    const serverDir = layer.serverDir ?? (isRoot ? configuredServer : undefined);
    const sharedDir =
      layer.sharedDir ??
      (isRoot && typeof configuredShared === "string"
        ? absolute(root, configuredShared)
        : undefined);
    return {
      root: layerRoot,
      srcDir: srcDir ? absolute(root, srcDir) : undefined,
      aliases: layer.aliases,
      serverDirs:
        typeof serverDir === "string"
          ? [absolute(root, serverDir)]
          : serverDir === null
            ? []
            : defaultServerDirs(layerRoot, major, staticSrcDir),
      sharedDir: sharedDir ? absolute(root, sharedDir) : resolve(layerRoot, "shared"),
    };
  });
  ctx.cache.set(key, layers);
  return layers;
}

export function rootLayer(ctx: RuleContext): LayerDirs {
  const root = toPosixPath(ctx.project.root);
  // projectLayers adds the project root when no Nuxt layer has it.
  return projectLayers(ctx).find((layer) => layer.root === root)!;
}

export function layerFor(ctx: RuleContext, file: string, layers: LayerDirs[]): LayerDirs {
  const known = layers
    .filter((layer) => isInside(file, layer.root))
    .sort((a, b) => b.root.length - a.root.length)
    .at(0);
  const root = toPosixPath(ctx.project.root);
  const autoLayer = toPosixPath(relative(root, file)).match(/^layers\/[^/]+(?=\/)/)?.[0];
  if (autoLayer && (!known || known.root === root)) {
    const layerRoot = `${root}/${autoLayer}`;
    return {
      root: layerRoot,
      serverDirs: defaultServerDirs(layerRoot, runtimeMajor(ctx.project, "nuxt") ?? 4),
      sharedDir: resolve(layerRoot, "shared"),
    };
  }
  return known ?? rootLayer(ctx);
}

function defaultServerDirs(root: string, major: number, srcDir?: string) {
  if (major >= 4) return [resolve(root, "server")];
  if (srcDir) return [resolve(root, srcDir, "server")];
  return [resolve(root, "server"), resolve(root, "app/server")];
}

/** Which side of the app/server boundary a path inside `layer` belongs to. */
export function sideOf(file: string, layer: LayerDirs): Side | undefined {
  if (layer.serverDirs.some((dir) => isInside(file, dir))) return "server";
  if (isInside(file, layer.sharedDir)) return "shared";
  if (layer.srcDir && layer.srcDir !== layer.root)
    return isInside(file, layer.srcDir) ? "app" : undefined;
  const path = toPosixPath(relative(layer.root, file));
  if (path.startsWith("app/") || /^(?:app|error)\.vue$/.test(path)) return "app";
  const [first] = path.split("/");
  return first && NUXT_APP_DIRS.has(first) && path.includes("/") ? "app" : undefined;
}
