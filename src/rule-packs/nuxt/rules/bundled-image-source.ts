import { propertyName, unwrapExpression, TYPE_AND_PARENS } from "../../../core/ast.js";
import { basename, isAbsolute, resolve } from "pathe";
import type { RuleContext } from "../../../core/index.js";
import { analyzeScript, scopeDialect } from "../../../core/internal/script-scope.js";
import { configFiles } from "../../nitro/rules/nitro-static-config.js";
import { staticString } from "./nuxt/import-boundaries.js";
import {
  exportedConfigObject,
  objectExpression,
  propertyValue,
  topLevelBindings,
} from "./nuxt/nuxt-config-ast.js";
import type { Node } from "../../../core/ast.js";

const CONFIG_FILES = configFiles("nuxt.config");

export function isBundledImageSource(ctx: RuleContext, src: string): boolean {
  if (/^(?:\/\/|[a-z][a-z\d+.-]*:)/i.test(src)) return false;
  const { viteRoot, aliases, transformsAssetUrls } = imageAssetPaths(ctx);
  if (!transformsAssetUrls) return false;
  if (/^(?:\.{1,2}|~~?|@@?)\//.test(src)) return true;
  const rawPath = src[0] + src.slice(1).split(/[?#]/, 1)[0];
  let path: string;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  if (path.startsWith("/")) return ctx.fs.stat(resolve(viteRoot, `.${path}`))?.isFile() === true;
  const specifier = path.startsWith("~") ? path.slice(1) : path;
  const alias = aliases.find(([key]) => specifier === key || specifier.startsWith(`${key}/`));
  if (!alias) return false;
  const [key, target] = alias;
  const file = specifier === key ? target : resolve(target, specifier.slice(key.length + 1));
  return ctx.fs.stat(file)?.isFile() === true;
}

interface ImageAssetPaths {
  viteRoot: string;
  aliases: [string, string][];
  transformsAssetUrls: boolean;
}

function imageAssetPaths(ctx: RuleContext): ImageAssetPaths {
  const key = "nuxt-image:asset-paths";
  const cached = ctx.cache.get<ImageAssetPaths>(key);
  if (cached) return cached;
  const paths = readImageAssetPaths(ctx);
  ctx.cache.set(key, paths);
  return paths;
}

function readImageAssetPaths(ctx: RuleContext): ImageAssetPaths {
  const { nuxt, root } = ctx.project;
  const manifest = nuxt?.manifest?.isCurrent ? nuxt.manifest : undefined;
  const file = CONFIG_FILES.find((name) => ctx.fs.exists(resolve(root, name)));
  const text = file && ctx.fs.readText(resolve(root, file));
  const scope = file && text ? analyzeScript(text, scopeDialect(file)) : null;
  const bindings = topLevelBindings(scope?.ast);
  const config = scope && exportedConfigObject(scope.ast, bindings);
  const dir = objectExpression(propertyValue(config, "dir"), bindings);
  const vite = objectExpression(propertyValue(config, "vite"), bindings);
  const vue = objectExpression(propertyValue(vite, "vue"), bindings);
  const template = objectExpression(propertyValue(vue, "template"), bindings);
  const transformAssetUrls = unwrapExpression(
    propertyValue(template, "transformAssetUrls"),
    TYPE_AND_PARENS,
  );
  const srcDir =
    (manifest && nuxt?.appDir) ??
    staticString(unwrapExpression(propertyValue(config, "srcDir"), TYPE_AND_PARENS));
  const app = srcDir ? resolve(root, srcDir) : (nuxt?.appDir ?? root);
  const assets =
    staticString(unwrapExpression(propertyValue(dir, "assets"), TYPE_AND_PARENS)) || "assets";
  const shared =
    staticString(unwrapExpression(propertyValue(dir, "shared"), TYPE_AND_PARENS)) || "shared";
  const alias = objectExpression(propertyValue(config, "alias"), bindings);
  const aliases = new Map([
    [basename(assets), resolve(app, assets)],
    ["#shared", resolve(root, shared)],
  ]);
  for (const property of alias?.properties ?? []) {
    if (property.type !== "Property") continue;
    const name = propertyName(property);
    const target = literalAliasPath(unwrapExpression(property.value, TYPE_AND_PARENS), root);
    if (name && target) aliases.set(name, target);
  }
  for (const [name, target] of Object.entries(manifest?.aliases ?? {})) {
    if (isAbsolute(target)) aliases.set(name, target);
  }
  const viteRoot = staticString(unwrapExpression(propertyValue(vite, "root"), TYPE_AND_PARENS));
  return {
    viteRoot: viteRoot ? resolve(root, viteRoot) : app,
    aliases: [...aliases].sort(([left], [right]) => right.length - left.length),
    transformsAssetUrls: !(
      transformAssetUrls?.type === "Literal" && transformAssetUrls.value === false
    ),
  };
}

function literalAliasPath(value: Node | null, root: string): string | undefined {
  const literal = staticString(value);
  if (literal && isAbsolute(literal)) return literal;
  if (
    value?.type !== "CallExpression" ||
    value.callee.type !== "Identifier" ||
    value.callee.name !== "fileURLToPath"
  )
    return;
  const url = value.arguments.at(0);
  if (
    url?.type !== "NewExpression" ||
    url.callee.type !== "Identifier" ||
    url.callee.name !== "URL"
  )
    return;
  const relative = staticString(url.arguments.at(0));
  const from = url.arguments.at(1);
  if (
    relative?.startsWith("./") &&
    from?.type === "MemberExpression" &&
    !from.computed &&
    from.property.name === "url" &&
    from.object.type === "MetaProperty" &&
    from.object.meta.name === "import" &&
    from.object.property.name === "meta"
  ) {
    return resolve(root, relative);
  }
}
