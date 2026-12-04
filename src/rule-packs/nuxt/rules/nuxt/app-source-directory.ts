import { isAbsolute, join, resolve } from "pathe";
import { literalValueOf } from "../../../../core/ast.js";
import type { NuxtProjectInfo, RuleContext } from "../../../../core/index.js";
import {
  autoRegisteredNuxtLayers,
  readExportedNuxtOption,
} from "../../../../core/internal/nuxt-config.js";

export const NUXT_CONFIG_FILES = ["ts", "mts", "js", "mjs", "cjs", "cts"].map(
  (extension) => `nuxt.config.${extension}`,
);

export function readNuxtConfigFile(ctx: RuleContext, root: string) {
  for (const name of NUXT_CONFIG_FILES) {
    const file = join(root, name);
    const text = ctx.fs.readText(file);
    if (text !== undefined) return { file, text };
  }
  return undefined;
}

export function readNuxtAppSourceDirectory(
  ctx: RuleContext,
  root: string,
  config = readNuxtConfigFile(ctx, root),
): string | undefined {
  const srcDir = config && readExportedNuxtOption(config.file, config.text, "srcDir");
  const value = literalValueOf(srcDir);
  if (srcDir === undefined || value === "") return inferNuxtAppSourceDirectory(ctx, root);
  if (typeof value === "string") return resolve(root, value);
  return undefined;
}

export function inferNuxtAppSourceDirectory(ctx: RuleContext, root: string): string | undefined {
  const app = join(root, "app");
  const entries = ctx.fs.readDir(app);
  if (!entries) return ctx.fs.exists(app) ? undefined : root;
  if (
    entries.some(
      ({ name }) => name !== "spa-loading-template.html" && !name.startsWith("router.options"),
    )
  ) {
    return app;
  }
  const legacyPaths = ["app.vue", "App.vue", "assets", "layouts", "middleware", "pages", "plugins"];
  return legacyPaths.some((name) => ctx.fs.exists(join(root, name))) ? root : app;
}

export function nuxtAliasBase(
  ctx: RuleContext,
  from: string,
  alias: string,
  nuxt?: NuxtProjectInfo,
) {
  if (!nuxt) return;
  const key = `nuxt:source-alias:${from}:${alias}`;
  const cached = ctx.cache.get<string | null>(key);
  if (cached !== undefined) return cached ?? undefined;
  const base = resolveNuxtAliasBase(ctx, from, alias, nuxt);
  ctx.cache.set(key, base ?? null);
  return base;
}

function resolveNuxtAliasBase(
  ctx: RuleContext,
  from: string,
  alias: string,
  nuxt: NuxtProjectInfo,
) {
  const path = resolve(ctx.project.root, from);
  const current = nuxt.manifest?.isCurrent === true;
  const sources = aliasLayers(ctx, nuxt).map((layer) => {
    const root = resolve(ctx.project.root, layer.root);
    const config = readNuxtConfigFile(ctx, root);
    const option = (name: string, nested?: string) =>
      config ? readExportedNuxtOption(config.file, config.text, name, nested) : undefined;
    const src = layer.srcDir === undefined ? option("srcDir") : undefined;
    const srcValue = literalValueOf(src);
    const srcDir =
      layer.srcDir !== undefined
        ? resolve(root, layer.srcDir)
        : typeof srcValue === "string" && srcValue !== ""
          ? resolve(root, srcValue)
          : src !== undefined && srcValue !== ""
            ? undefined
            : current && layer.priority === 0 && nuxt.appDir
              ? resolve(ctx.project.root, nuxt.appDir)
              : readNuxtAppSourceDirectory(ctx, root, config);
    return { layer, root, srcDir, option };
  });
  const primary = sources.find(({ layer }) => layer.priority === 0);
  const localAliases = primary?.option("experimental", "localLayerAliases");
  const localLayers = sources.filter(({ layer }) => layer.priority !== 0);
  const local =
    (current ? nuxt.localLayerAliases : undefined) ??
    (localAliases === undefined ? true : literalValueOf(localAliases));
  if (
    local !== false &&
    localLayers.some(({ root, srcDir }) => !srcDir && path.startsWith(`${root}/`))
  )
    return;
  const owner = localLayers
    .filter(
      (source): source is typeof source & { srcDir: string } =>
        !!source.srcDir && path.startsWith(`${source.srcDir}/`),
    )
    .sort((left, right) => right.srcDir.length - left.srcDir.length)
    .at(0);
  if (owner && local !== true && local !== false) return;
  const source = local === true && owner ? owner : primary;
  if (!source) return;
  const configured =
    (current && source === primary ? nuxt.manifest?.aliases[alias] : undefined) ??
    source.layer.aliases?.[alias];
  if (configured !== undefined) return isAbsolute(configured) ? configured : undefined;
  const staticAlias = source.option("alias", alias);
  if (staticAlias !== undefined) {
    const value = literalValueOf(staticAlias);
    return typeof value === "string" && isAbsolute(value) ? value : undefined;
  }
  return alias.length === 2 ? source.root : source.srcDir;
}

export function aliasLayers(ctx: RuleContext, nuxt: NuxtProjectInfo): NuxtProjectInfo["layers"] {
  if (nuxt.manifest?.isCurrent) return nuxt.layers;
  const root = resolve(
    ctx.project.root,
    nuxt.layers.find((layer) => layer.priority === 0)?.root ?? ".",
  );
  const key = `nuxt:source-alias-layers:${root}`;
  const cached = ctx.cache.get<NuxtProjectInfo["layers"]>(key);
  if (cached) return cached;
  const layers = [
    { root, priority: 0 },
    ...autoRegisteredNuxtLayers(root, ctx.fs).map((name, index) => ({
      root: join(root, "layers", name),
      priority: index + 1,
    })),
  ];
  ctx.cache.set(key, layers);
  return layers;
}
