import { dirname, isAbsolute, join, resolve } from "pathe";
import { parse as parseCss } from "postcss";
import type { RuleContext } from "../../../core/index.js";
import {
  autoRegisteredNuxtLayers,
  readExportedNuxtOption,
} from "../../../core/internal/runtime-graph.js";
import { baseUtility, colorUtility } from "./tailwind.js";

/** What the package layers a Nuxt app extends declare, as far as Doctor could read them. */
export interface PackageLayers {
  /** Whether a stylesheet of a read layer declares `className` for its utility prefix. */
  declares(className: string): boolean;
  colors: ReadonlySet<string>;
  /** Package layers, or `extends` entries of read layers, that Doctor could not read. */
  unread: string[];
}

const localLayer = /^(?:\.{1,2}(?:\/|$)|\/|~~?\/|@@?\/)/;
const configExtensions = ["ts", "js", "mjs", "mts", "cjs", "cts"];

/** Undefined when the app is known to extend only local layers, which @shadcn/lint already reads. */
export function packageLayers(ctx: RuleContext): PackageLayers | undefined {
  const path = resolve(ctx.project.root, ctx.file.path);
  for (const app of appsWithPackageLayers(ctx))
    if (app.roots.some((root) => path.startsWith(root))) return app.layers;
  return undefined;
}

interface App {
  roots: string[];
  layers: PackageLayers;
}

const apps = new WeakMap<RuleContext["project"], App[]>();

function appsWithPackageLayers(ctx: RuleContext): App[] {
  let found = apps.get(ctx.project);
  if (found) return found;
  found = [];
  for (const root of ctx.project.nuxt?.appRoots ?? []) {
    const roots = [`${root}/`];
    const layers = readPackageLayers(ctx, root, roots);
    if (layers) found.push({ roots, layers });
  }
  apps.set(ctx.project, found);
  return found;
}

function readPackageLayers(
  ctx: RuleContext,
  root: string,
  roots: string[],
): PackageLayers | undefined {
  const unread: string[] = [];
  const classes = new Set<string>();
  const colors = new Set<string>();
  const projectLayers = new Set<string>();
  const packageLayers = new Set<string>();
  const appConfig = nuxtLayerConfig(ctx, root, false);
  const layerConfigs: { dir: string; config: ReturnType<typeof nuxtLayerConfig> }[] = [];
  const registrations: { name: string; config: ReturnType<typeof nuxtLayerConfig> }[] = [];
  // Set inside `visit`; a property, unlike a local, keeps its declared `boolean` type after it.
  const seen = { customPaths: false, layerSrcDir: false };
  const visit = (dir: string, name: string | undefined, inPackage: boolean) => {
    const visited = inPackage ? packageLayers : projectLayers;
    if (visited.has(dir)) return;
    visited.add(dir);
    if (!inPackage && dir !== root) roots.push(`${dir}/`);
    const config = dir === root && !inPackage ? appConfig : nuxtLayerConfig(ctx, dir, inPackage);
    if (dir !== root && config.file !== "nuxt.config") layerConfigs.push({ dir, config });
    seen.customPaths ||= config.customPaths;
    seen.layerSrcDir ||= dir !== root && config.srcDir !== undefined;
    if (config.unreadable) unread.push(`${name ?? config.file} (its extends)`);
    if (inPackage) registrations.push({ config, name: name ?? config.file });
    for (const entry of config.entries) {
      const local = localLayer.test(entry);
      const next = local
        ? resolve(dir, entry.replace(/^(?:~~?|@@?)\//, ""))
        : packageDir(ctx, dir, entry);
      if (next) visit(next, entry, inPackage || !local);
      else unread.push(entry);
    }
  };
  visit(root, undefined, false);
  for (const layer of autoRegisteredNuxtLayers(root, ctx.fs)) {
    const dir = join(root, "layers", layer);
    if (configExtensions.some((ext) => ctx.fs.exists(join(dir, `nuxt.config.${ext}`))))
      visit(dir, layer, false);
  }
  if (!packageLayers.size && !unread.length) return undefined;
  const appRoot = !seen.customPaths && !unread.length ? root : undefined;
  const appSource =
    appRoot &&
    (typeof appConfig.srcDir === "string"
      ? resolve(appRoot, appConfig.srcDir)
      : appConfig.srcDir === undefined && !seen.layerSrcDir
        ? defaultSource(ctx, appRoot)
        : undefined);
  const appAlias = (entry: string) => builtInAlias(entry, appRoot, appSource);
  const localAliases =
    appConfig.localLayerAliases === undefined &&
    layerConfigs.every(
      ({ config }) => config.localLayerAliases === undefined || config.localLayerAliases === true,
    )
      ? true
      : appConfig.localLayerAliases;
  const scopes = layerConfigs.map(({ dir, config }) => {
    const source =
      config.srcDir === null
        ? undefined
        : config.srcDir
          ? resolve(dir, config.srcDir)
          : defaultSource(ctx, dir);
    if (source !== undefined) return { dir, prefix: `${source.replace(/\/$/, "")}/`, source };
    return undefined;
  });
  const knownScopes = scopes
    .filter((scope) => scope !== undefined)
    .sort((left, right) => right.prefix.length - left.prefix.length);
  const stylesheetAlias = (entry: string, importer: string) => {
    if (localAliases === false) return appAlias(entry);
    if (localAliases !== true || !appRoot || knownScopes.length !== scopes.length) return undefined;
    const path = ctx.fs.realpath(importer) ?? importer;
    const index = knownScopes.findIndex(({ prefix }) => path.startsWith(prefix));
    if (index === -1) return appAlias(entry);
    const scope = knownScopes[index];
    if (scope.prefix === knownScopes[index + 1]?.prefix) return undefined;
    return builtInAlias(entry, scope.dir, scope.source);
  };
  for (const { config, name } of registrations) {
    if (!readStylesheets(ctx, config, appAlias, stylesheetAlias, classes, colors))
      unread.push(`${name} (its CSS)`);
  }
  return {
    unread: [...new Set(unread)],
    colors,
    declares(className) {
      const base = baseUtility(className)
        .replace(/^!|!$/g, "")
        .replace(/\/[\w.%[\]]+$/, "");
      if (classes.has(base)) return true;
      return colorUtility(base, colors) !== undefined;
    },
  };
}

function defaultSource(ctx: RuleContext, root: string): string | undefined {
  const app = join(root, "app");
  if (!ctx.fs.stat(app)?.isDirectory()) return root;
  if (
    ctx.fs
      .readDir(app)
      ?.some(
        ({ name }) => name !== "spa-loading-template.html" && !name.startsWith("router.options"),
      )
  )
    return app;
  return undefined;
}

function builtInAlias(entry: string, root: string | undefined, source: string | undefined) {
  if (/^(?:~~|@@)\//.test(entry) && root) return resolve(root, entry.slice(3));
  if (/^[~@]\//.test(entry) && source) return resolve(source, entry.slice(2));
  return undefined;
}

/** Every color utility accepts a `--color-*` token, but only `text-` accepts a `--text-*` size. */
function readStylesheets(
  ctx: RuleContext,
  config: ReturnType<typeof nuxtLayerConfig>,
  appAlias: (entry: string) => string | undefined,
  stylesheetAlias: (entry: string, importer: string) => string | undefined,
  classes: Set<string>,
  colors: Set<string>,
): boolean {
  let complete = !config.unreadableCss;
  const visited = new Set<string>();
  const visit = (file: string | undefined) => {
    if (!file) {
      complete = false;
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    const text = ctx.fs.readText(file);
    if (text === undefined || !/\.(?:css|pcss|postcss)$/i.test(file)) {
      complete = false;
      return;
    }
    let css;
    try {
      css = parseCss(text);
    } catch {
      complete = false;
      return;
    }
    css.walkAtRules("import", (rule) => {
      const match = /^(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s)]+))/.exec(rule.params);
      const entry = match?.[1] ?? match?.[2] ?? match?.[3];
      if (!entry || /^(?:[\w-]+:|\/\/)/.test(entry) || /^tailwindcss(?:\/|$)/.test(entry)) return;
      visit(/^[~@#]/.test(entry) ? stylesheetAlias(entry, file) : resolve(dirname(file), entry));
    });
    css.walkAtRules("utility", (rule) => {
      if (/^[\w-]+$/.test(rule.params)) classes.add(rule.params);
    });
    css.walkDecls(/^--(?:color|text)-[\w-]+$/, (decl) => {
      if (decl.parent?.type !== "atrule" || decl.parent.name !== "theme") return;
      if (decl.value.trim() === "initial") return;
      if (decl.prop.startsWith("--color-")) colors.add(decl.prop.slice(8));
      else if (!decl.prop.slice(7).includes("--")) classes.add(`text-${decl.prop.slice(7)}`);
    });
    css.walkRules((rule) => {
      const selector = rule.selector.replace(/\[[^\]]*\]/g, "");
      for (const [, name] of selector.matchAll(/(?<!\\)\.(-?[a-z_][\w-]*)(?![\w-]|\\)/gi))
        classes.add(name);
    });
  };
  for (const entry of config.css)
    visit(isAbsolute(entry) && !entry.startsWith("//") ? entry : appAlias(entry));
  return complete;
}

function packageDir(ctx: RuleContext, from: string, name: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (ctx.fs.exists(join(candidate, "package.json")))
      return ctx.fs.realpath(candidate) ?? candidate;
    if (dirname(dir) === dir) return undefined;
  }
}

/** The string `extends` entries of the Nuxt config in `dir`, and whether any other entry exists. */
function nuxtLayerConfig(ctx: RuleContext, dir: string, inPackage: boolean) {
  for (const ext of configExtensions) {
    const file = `nuxt.config.${ext}`;
    const path = join(dir, file);
    const text = ctx.fs.readText(path);
    if (text === undefined) continue;
    const value = readExportedNuxtOption(path, text, "extends");
    const items = value?.type === "ArrayExpression" ? value.elements : value ? [value] : [];
    const entries: string[] = [];
    let unreadable = value === null && (inPackage || /\bextends\b/.test(text));
    for (const item of items) {
      const layer = item?.type === "ArrayExpression" ? item.elements?.[0] : item;
      if (layer?.type === "Literal" && typeof layer.value === "string") entries.push(layer.value);
      else if (layer?.type === "TemplateLiteral" && !layer.expressions?.length)
        entries.push(layer.quasis[0].value.cooked);
      else unreadable = true;
    }
    const cssValue = inPackage ? readExportedNuxtOption(path, text, "css") : undefined;
    const css: (string | undefined)[] = (
      cssValue?.type === "ArrayExpression" ? cssValue.elements : []
    ).map(staticString);
    const srcDir = readExportedNuxtOption(path, text, "srcDir");
    const localAliases = readExportedNuxtOption(path, text, "experimental", "localLayerAliases");
    return {
      entries,
      unreadable,
      file,
      css: css.filter((entry): entry is string => entry !== undefined),
      unreadableCss:
        (cssValue !== undefined && cssValue?.type !== "ArrayExpression") || css.includes(undefined),
      srcDir: srcDir === undefined ? undefined : (staticString(srcDir) ?? null),
      localLayerAliases:
        localAliases === undefined
          ? undefined
          : localAliases?.type === "Literal" && typeof localAliases.value === "boolean"
            ? localAliases.value
            : null,
      customPaths:
        readExportedNuxtOption(path, text, "rootDir") !== undefined ||
        readExportedNuxtOption(path, text, "alias") !== undefined ||
        readExportedNuxtOption(path, text, "vite", ["resolve", "alias"]) !== undefined,
    };
  }
  return {
    entries: [],
    unreadable: inPackage,
    file: "nuxt.config",
    css: [],
    unreadableCss: false,
    srcDir: undefined,
    localLayerAliases: undefined,
    customPaths: false,
  };
}

function staticString(value: ReturnType<typeof readExportedNuxtOption>): string | undefined {
  if (value?.type === "Literal" && typeof value.value === "string") return value.value;
  if (value?.type === "TemplateLiteral" && !value.expressions?.length)
    return value.quasis[0].value.cooked;
  return undefined;
}
