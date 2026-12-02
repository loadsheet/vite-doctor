import { join, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { readExportedNuxtOption } from "../../../../core/internal/runtime-graph.js";
import type { AnyNode } from "../../../../core/rule-authoring.js";

const CONFIG_EXTENSIONS = ["ts", "mts", "js", "mjs", "cjs", "cts"];
const PLUGIN_EXTENSIONS = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "vue"];
const WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
]);

export function isClientOnlyPath(path: string) {
  return /\.client\.[cm]?[jt]sx?$/.test(path) || path.includes(".client.vue");
}

export function isClientPluginRegistration(ctx: RuleContext, file: string): boolean {
  const path = resolve(ctx.project.root, file);
  const registered = ctx.project.nuxt?.manifest?.resolvedPlugins;
  if (registered) {
    const matches = registered.filter((plugin) => resolve(ctx.project.root, plugin.file) === path);
    return matches.length > 0 && matches.every((plugin) => plugin.mode === "client");
  }
  return configuredPlugins(ctx).get(path) === true;
}

export function hasClientPluginRegistrations(ctx: RuleContext): boolean {
  const registered = ctx.project.nuxt?.manifest?.resolvedPlugins;
  return registered
    ? registered.some((plugin) => plugin.mode === "client")
    : [...configuredPlugins(ctx).values()].includes(true);
}

function configuredPlugins(ctx: RuleContext): Map<string, boolean> {
  const key = "nuxt:client-only-files:config-plugins";
  const cached = ctx.cache.get<Map<string, boolean>>(key);
  if (cached) return cached;
  const sources = readConfiguredPlugins(ctx);
  ctx.cache.set(key, sources);
  return sources;
}

function readConfiguredPlugins(ctx: RuleContext): Map<string, boolean> {
  const sources = new Map<string, boolean>();
  for (const layer of ctx.project.nuxt?.layers ?? []) {
    const root = resolve(ctx.project.root, layer.root);
    const srcDir = layer.srcDir
      ? resolve(root, layer.srcDir)
      : ctx.fs.exists(join(root, "app"))
        ? join(root, "app")
        : root;
    for (const extension of CONFIG_EXTENSIONS) {
      const config = join(root, `nuxt.config.${extension}`);
      const text = ctx.fs.readText(config);
      if (text === undefined) continue;
      const plugins = readExportedNuxtOption(config, text, "plugins");
      const registrations = new Map<string, boolean>();
      if (plugins !== undefined) {
        if (plugins?.type !== "ArrayExpression") return new Map();
        for (const element of plugins.elements ?? []) {
          if (!element) continue;
          const entry = pluginEntry(unwrap(element));
          if (!entry) return new Map();
          const paths = resolvePluginSources(ctx, entry.src, root, srcDir, layer.aliases);
          for (const path of paths) {
            if (!registrations.has(path))
              registrations.set(path, entry.client && paths.length === 1);
          }
        }
      }
      for (const [path, client] of registrations)
        sources.set(path, client && sources.get(path) !== false);
      break;
    }
  }
  return sources;
}

function pluginEntry(entry: AnyNode): { src: string; client: boolean } | null {
  if (entry?.type === "Literal" && typeof entry.value === "string")
    return { src: entry.value, client: false };
  if (entry?.type !== "ObjectExpression") return null;
  const values = new Map<string, unknown>();
  for (const property of entry.properties ?? []) {
    if (property.type !== "Property" || property.kind !== "init" || property.computed) return null;
    const value = unwrap(property.value);
    values.set(
      property.key?.name ?? property.key?.value,
      value?.type === "Literal" ? value.value : value,
    );
  }
  const src = values.get("src");
  if (typeof src !== "string") return null;
  const ssr = values.get("ssr");
  return { src, client: values.get("mode") === "client" && (!values.has("ssr") || !ssr) };
}

function resolvePluginSources(
  ctx: RuleContext,
  src: string,
  root: string,
  srcDir: string,
  aliases?: Record<string, string>,
) {
  const alias = /^(~~|@@|~|@)\/(.+)$/.exec(src);
  const path = alias
    ? resolve(root, aliases?.[alias[1]!] ?? (alias[1]!.length === 2 ? root : srcDir), alias[2]!)
    : resolve(root, src);
  if (ctx.fs.stat(path)?.isFile()) return [path];
  if (/\.[^/]+$/.test(path) && !/\.(?:client|server)$/.test(path)) return [];
  return PLUGIN_EXTENSIONS.flatMap((extension) => [
    `${path}.${extension}`,
    join(path, `index.${extension}`),
  ]).filter((candidate) => ctx.fs.stat(candidate)?.isFile());
}

function unwrap(node: AnyNode): AnyNode {
  let current = node;
  while (WRAPPERS.has(current?.type)) current = current.expression;
  return current;
}
