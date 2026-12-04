import type { ObjectExpression } from "oxc-parser";
import { isAbsolute, join, resolve } from "pathe";
import type { NuxtProjectInfo, ProjectInfo, RuleContext } from "../../../../../core/index.js";
import { parseScript } from "../../../../../core/internal/script.js";
import {
  type TopLevelBinding,
  exportedConfigObject,
  objectExpression,
  propertyValue,
  topLevelBindings,
} from "../nuxt-config-ast.js";
import { toPosixPath } from "../shared.js";
import { isNodeOf, unwrapExpression, TYPE_AND_PARENS } from "../../../../../core/ast.js";

const CONFIG_FILES = ["ts", "mts", "js", "mjs", "cts", "cjs"].map((ext) => `nuxt.config.${ext}`);

type Bindings = ReadonlyMap<string, TopLevelBinding>;

export interface Layer {
  root: string;
  /** Unset when Doctor cannot tell which directory Nuxt hashes for the layer. */
  srcDir?: string;
  srcDirFrom: "manifest" | "config" | "layout";
  serverDir: string;
  publicDir: string;
  sharedDir: string;
}

export function readConfig(ctx: RuleContext, root: string) {
  for (const name of CONFIG_FILES) {
    const file = join(root, name);
    const text = ctx.fs.readText(file);
    if (text === undefined) continue;
    const program = parseScript(file, text);
    if (!isNodeOf(program, "Program")) return null;
    const bindings = topLevelBindings(program);
    return { object: exportedConfigObject(program, bindings), bindings };
  }
  return null;
}

type NuxtConfigAst = NonNullable<ReturnType<typeof readConfig>>;

/**
 * The local layers getVueHash walks. Layers under node_modules are skipped, as Nuxt does. Without
 * a manifest only a literal nuxt.config layout is trusted; anything computed returns null.
 */
export function localLayers(
  ctx: RuleContext,
  project: ProjectInfo,
  nuxt: NuxtProjectInfo,
  appRoot: string,
  config: NuxtConfigAst | null,
): Layer[] | null {
  if (nuxt.manifest?.hasManifest) {
    return nuxt.layers
      .toSorted((a, b) => a.priority - b.priority)
      .map((layer) => {
        const root = absolute(appRoot, layer.root);
        const srcDir = layer.srcDir
          ? absolute(appRoot, layer.srcDir)
          : root === appRoot
            ? toPosixPath(nuxt.appDir)
            : inferSrcDir(ctx, project, root);
        return {
          root,
          srcDir,
          srcDirFrom: layer.srcDir || root === appRoot ? "manifest" : "layout",
          serverDir: absolute(appRoot, layer.serverDir ?? join(root, "server")),
          publicDir: absolute(appRoot, layer.publicDir ?? join(root, "public")),
          sharedDir: absolute(appRoot, layer.sharedDir ?? join(root, "shared")),
        } satisfies Layer;
      })
      .filter((layer) => !layer.root.includes("/node_modules/"));
  }
  const options = config?.object;
  if (!options) return null;
  const bindings = config.bindings;
  const srcDir = literalOption(options, "srcDir", bindings);
  const serverDir = literalOption(options, "serverDir", bindings);
  const dir = propertyValue(options, "dir");
  const dirs = dir ? objectExpression(dir, bindings) : undefined;
  if (dir && !dirs) return null;
  const sharedDir = dirs ? literalOption(dirs, "shared", bindings) : undefined;
  const publicDir = dirs ? literalOption(dirs, "public", bindings) : undefined;
  if ([srcDir, serverDir, sharedDir, publicDir].includes(null)) return null;
  const extended = extendedLayerRoots(options, bindings, appRoot);
  if (!extended) return null;
  const autoRegistered = (ctx.fs.readDir(join(appRoot, "layers")) ?? [])
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(appRoot, "layers", entry.name));
  return [
    {
      root: appRoot,
      srcDir: srcDir ? absolute(appRoot, srcDir) : inferSrcDir(ctx, project, appRoot),
      srcDirFrom: srcDir ? "config" : "layout",
      serverDir: absolute(appRoot, serverDir ?? "server"),
      publicDir: absolute(appRoot, publicDir ?? "public"),
      sharedDir: absolute(appRoot, sharedDir ?? "shared"),
    },
    // Their srcDir is unknown without the manifest, so their files are neither scanned nor reported.
    ...[...extended, ...autoRegistered].map((root): Layer => ({
      root,
      srcDirFrom: "layout",
      serverDir: join(root, "server"),
      publicDir: join(root, "public"),
      sharedDir: join(root, "shared"),
    })),
  ];
}

/** A string option's value, undefined when unset, or null when Doctor cannot read it. */
function literalOption(
  object: ObjectExpression,
  name: string,
  bindings: Bindings,
): string | null | undefined {
  const value = propertyValue(object, name);
  if (!value) return undefined;
  const literal = unwrapExpression(value, TYPE_AND_PARENS);
  if (literal.type === "Literal" && typeof literal.value === "string") return literal.value;
  const bound =
    literal.type === "Identifier"
      ? unwrapExpression(bindings.get(literal.name), TYPE_AND_PARENS)
      : null;
  return bound?.type === "Literal" && typeof bound.value === "string" ? bound.value : null;
}

function extendedLayerRoots(
  options: ObjectExpression,
  bindings: Bindings,
  appRoot: string,
): string[] | null {
  const value = unwrapExpression(propertyValue(options, "extends"), TYPE_AND_PARENS);
  if (!value) return [];
  const entries = value.type === "ArrayExpression" ? value.elements : [value];
  const roots: string[] = [];
  for (const entry of entries) {
    const item = unwrapExpression(entry, TYPE_AND_PARENS);
    const source =
      item?.type === "ArrayExpression"
        ? unwrapExpression(item.elements.at(0), TYPE_AND_PARENS)
        : item;
    if (source?.type !== "Literal" || typeof source.value !== "string") return null;
    if (source.value.startsWith(".")) roots.push(absolute(appRoot, source.value));
    else if (!/^[\w@]/.test(source.value)) return null;
  }
  return roots;
}

/** Nuxt 4 resolves srcDir to app/ when it has files; Nuxt 3 keeps it at the root. */
function inferSrcDir(ctx: RuleContext, project: ProjectInfo, root: string): string | undefined {
  const compatibility = project.nuxtCompatibility;
  if (compatibility?.state !== "resolved" || compatibility.version === undefined) return undefined;
  if (compatibility.version < 4) return root;
  const app = join(root, "app");
  const entries = ctx.fs.readDir(app);
  const files = (entries ?? []).filter(
    (entry) =>
      entry.name !== "spa-loading-template.html" && !entry.name.startsWith("router.options"),
  );
  return files.length ? app : root;
}

export function primaryLayerRoot(nuxt: NuxtProjectInfo): string | undefined {
  return nuxt.layers.toSorted((a, b) => a.priority - b.priority)[0]?.root;
}

export function absolute(root: string, path: string): string {
  return toPosixPath(isAbsolute(path) ? path : resolve(root, path));
}
