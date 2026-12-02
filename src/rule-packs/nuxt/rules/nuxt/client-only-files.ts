import { join, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { readExportedNuxtOption } from "../../../../core/internal/runtime-graph.js";
import type { AnyNode } from "../../../../core/rule-authoring.js";
import {
  aliasLayers,
  readNuxtAppSourceDirectory,
  readNuxtConfigFile,
} from "./app-source-directory.js";

const PLUGIN_EXTENSIONS = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "vue"];
const WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
]);

interface PluginModes {
  clientOnly: boolean;
  allowsServerSuffix: boolean;
}

interface ConfiguredPlugins {
  modes: Map<string, PluginModes>;
  complete: boolean;
}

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
  return configuredPlugins(ctx).modes.get(path)?.clientOnly === true;
}

export function hasClientPluginRegistrations(ctx: RuleContext): boolean {
  const registered = ctx.project.nuxt?.manifest?.resolvedPlugins;
  return registered
    ? registered.some((plugin) => plugin.mode === "client")
    : [...configuredPlugins(ctx).modes.values()].some(({ clientOnly }) => clientOnly);
}

export function isServerSuffixedPluginServerOnly(ctx: RuleContext, file: string): boolean {
  const path = resolve(ctx.project.root, file);
  const registered = ctx.project.nuxt?.manifest?.resolvedPlugins;
  if (registered) {
    const matches = registered.filter((plugin) => resolve(ctx.project.root, plugin.file) === path);
    return matches.length > 0 && matches.every((plugin) => plugin.mode === "server");
  }
  const { modes, complete } = configuredPlugins(ctx);
  return complete && modes.get(path)?.allowsServerSuffix !== false;
}

function configuredPlugins(ctx: RuleContext): ConfiguredPlugins {
  const key = "nuxt:client-only-files:config-plugins";
  const cached = ctx.cache.get<ConfiguredPlugins>(key);
  if (cached) return cached;
  const sources = readConfiguredPlugins(ctx);
  ctx.cache.set(key, sources);
  return sources;
}

function readConfiguredPlugins(ctx: RuleContext): ConfiguredPlugins {
  const modes = new Map<string, PluginModes>();
  let complete = true;
  const nuxt = ctx.project.nuxt;
  for (const layer of nuxt ? aliasLayers(ctx, nuxt) : []) {
    const root = resolve(ctx.project.root, layer.root);
    const config = readNuxtConfigFile(ctx, root);
    if (!config) continue;
    const srcDir = layer.srcDir
      ? resolve(root, layer.srcDir)
      : readNuxtAppSourceDirectory(ctx, root, config);
    const plugins = readExportedNuxtOption(config.file, config.text, "plugins", undefined, true);
    if (plugins === undefined) continue;
    if (plugins?.type !== "ArrayExpression") return { modes: new Map(), complete: false };
    const registrations = new Map<string, PluginModes>();
    const definiteRegistrations = new Set<string>();
    for (const element of plugins.elements ?? []) {
      if (!element) continue;
      const entry = pluginEntry(unwrap(element));
      if (!entry) return { modes: new Map(), complete: false };
      const paths = resolvePluginSources(ctx, entry.src, root, srcDir, layer.aliases);
      if (!paths.length && !entry.allowsServerSuffix) complete = false;
      for (const path of paths) {
        if (definiteRegistrations.has(path)) continue;
        if (paths.length === 1) definiteRegistrations.add(path);
        const previous = registrations.get(path);
        registrations.set(path, {
          clientOnly: previous?.clientOnly ?? (entry.clientOnly && paths.length === 1),
          allowsServerSuffix: entry.allowsServerSuffix && previous?.allowsServerSuffix !== false,
        });
      }
    }
    for (const [path, mode] of registrations) {
      const previous = modes.get(path);
      modes.set(path, {
        clientOnly: mode.clientOnly && previous?.clientOnly !== false,
        allowsServerSuffix: mode.allowsServerSuffix && previous?.allowsServerSuffix !== false,
      });
    }
  }
  return { modes, complete };
}

function pluginEntry(entry: AnyNode): ({ src: string } & PluginModes) | null {
  if (entry?.type === "Literal" && typeof entry.value === "string")
    return { src: entry.value, clientOnly: false, allowsServerSuffix: true };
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
  const mode = values.get("mode");
  return {
    src,
    clientOnly: mode === "client" && (!values.has("ssr") || !ssr),
    allowsServerSuffix: mode === "server" || !mode || (typeof ssr !== "object" && Boolean(ssr)),
  };
}

function resolvePluginSources(
  ctx: RuleContext,
  src: string,
  root: string,
  srcDir: string | undefined,
  aliases?: Record<string, string>,
) {
  const alias = /^(~~|@@|~|@)\/(.+)$/.exec(src);
  const base = alias ? (aliases?.[alias[1]!] ?? (alias[1]!.length === 2 ? root : srcDir)) : root;
  if (!base) return [];
  const path = resolve(root, base, alias?.[2] ?? src);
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
