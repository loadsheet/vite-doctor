// Reads the Nitro options a project's nitro.config, vite.config (nitro() plugin) and nuxt.config
// spell statically. An option Doctor cannot read becomes `{ path: [], value: null }`.
import {
  parseSync,
  type CallExpression,
  type Node,
  type ObjectExpression,
  type ObjectProperty,
  type ObjectPropertyKind,
  type Program,
} from "oxc-parser";
import { isAbsolute, resolve } from "pathe";
import type { RuleContext, RuleFileSystem } from "../../../core/index.js";
import {
  defaultExportOf,
  staticString,
  unwrapExpression,
  type WrapperSet,
} from "../../../core/ast.js";

export interface StaticConfigOption {
  path: string[];
  value: string | boolean | null;
  strings?: string[];
  dates?: Record<string, string | null>;
  routes?: { handler: string; method: string }[];
  routeRules?: Record<string, unknown>;
  prerenderRoutes?: { paths?: string[] };
}

const NITRO_CONFIG_FILES = configFiles("nitro.config");
const VITE_CONFIG_FILES = configFiles("vite.config");
const NUXT_CONFIG_FILES = configFiles("nuxt.config");
/** Config readers look through `as` and `satisfies` only, not through parentheses or `!`. */
const CONFIG_WRAPPERS: WrapperSet = new Set(["TSAsExpression", "TSSatisfiesExpression"]);
const CONFIG_FACTORIES = new Set(["defineConfig", "defineNitroConfig", "defineNuxtConfig"]);
const COLLECTED_OPTIONS = new Set([
  "rootDir",
  "srcDir",
  "serverDir",
  "scanDirs",
  "apiDir",
  "routesDir",
  "routes",
  "routeRules",
  "prerender",
  "handlers",
  "devHandlers",
  "serverHandlers",
  "devServerHandlers",
  "middlewareDir",
  "modules",
  "baseURL",
  "scanSuffixes",
  "nitro",
  "imports",
  "cache",
  "ignore",
  "ignorePrefix",
  "ignoreOptions",
]);
/** An option Doctor cannot read statically. */
function unreadable(): StaticConfigOption {
  return { path: [], value: null };
}

export function configFiles(base: string) {
  return ["ts", "mts", "cts", "js", "mjs", "cjs"].map((extension) => `${base}.${extension}`);
}

export function readStaticConfigOptions(
  ctx: RuleContext,
  kind: "nitro" | "nuxt" | "nitro-file",
  root = ctx.project.root,
): StaticConfigOption[] {
  const key = `nitro:static-config-options:${kind}:${root}`;
  let options = ctx.cache.get<StaticConfigOption[]>(key);
  if (!options) {
    if (kind === "nitro-file") {
      const files = NITRO_CONFIG_FILES.filter((file) => ctx.fs.stat(resolve(root, file))?.isFile());
      options =
        files.length > 1
          ? [unreadable()]
          : files.flatMap((file) => configOptions(ctx.fs, resolve(root, file), ["nitro"]));
    } else {
      const files =
        kind === "nuxt" ? NUXT_CONFIG_FILES : [...NITRO_CONFIG_FILES, ...VITE_CONFIG_FILES];
      options = files.flatMap((file) => configOptions(ctx.fs, resolve(root, file)));
    }
    ctx.cache.set(key, options);
  }
  return options;
}

export function staticOptionValue(
  options: StaticConfigOption[],
  matches: (path: string[]) => boolean,
): string | boolean | null | undefined {
  return options.findLast((option) => matches(option.path))?.value;
}

function configOptions(
  fs: RuleFileSystem,
  file: string,
  path: string[] = [],
): StaticConfigOption[] {
  const text = fs.readText(file);
  if (text === undefined) return path.length ? [unreadable()] : [];
  let program: Program;
  try {
    const parsed = parseSync(file, text, { sourceType: "module", lang: "ts" });
    if (parsed.errors.length) return [unreadable()];
    program = parsed.program;
  } catch {
    // A config oxc cannot parse is a config Doctor cannot read.
    return [unreadable()];
  }
  if (file.includes("vite.config.")) return viteConfigOptions(program);
  const options: StaticConfigOption[] = [];
  const config = unwrapConfig(defaultExportOf(program));
  if (!config) return [unreadable()];
  collectOptions(config, path, options);
  return options;
}

function viteConfigOptions(program: Program): StaticConfigOption[] {
  const config = viteNitroConfig(program);
  if (!config) return [];
  const { properties, pluginsProperty, plugins } = config;
  const nitroProperty = lastProperty(properties, "nitro");
  const options: StaticConfigOption[] = [];
  for (const property of properties) {
    if (property === nitroProperty) {
      const nested = unwrapConfig(nitroProperty.value);
      if (nested) collectOptions(nested, ["nitro"], options);
      else options.push(unreadable());
    }
    if (property !== pluginsProperty) continue;
    for (const call of plugins) {
      const nested = pluginOptions(call);
      if (nested) collectOptions(nested, ["nitro"], options);
      else options.push(unreadable());
    }
  }
  const earliestConfig = Math.min(
    nitroProperty ? properties.indexOf(nitroProperty) : -1,
    properties.indexOf(pluginsProperty),
  );
  if (properties.slice(earliestConfig + 1).some((property) => vitePropertyKey(property) === null))
    options.push({ path: ["nitro", "scanSuffixes"], value: null });
  return options;
}

/**
 * The Nitro option objects of a vite.config program that registers the nitro() plugin: the
 * top-level `nitro` key and each nitro() call's argument. `null` stands for options Doctor cannot
 * read statically. Undefined when the config does not register the plugin.
 */
export function viteNitroOptionObjects(
  program: Program,
): Array<ObjectExpression | null> | undefined {
  const config = viteNitroConfig(program);
  if (!config) return undefined;
  const { properties, pluginsProperty, plugins } = config;
  const objects: Array<ObjectExpression | null> = [];
  for (const property of properties) {
    if (property.type !== "Property" || property.computed) {
      objects.push(null);
      continue;
    }
    const key = propertyKey(property.key);
    if (key === "nitro") objects.push(unwrapConfig(property.value) ?? null);
    if (property === pluginsProperty) objects.push(...plugins.map(pluginOptions));
  }
  return objects;
}

export function hasViteNitroPlugin(program: Program): boolean {
  return viteNitroConfig(program) !== undefined;
}

/** The options object a nitro() call passes; no argument reads as `{}`, `null` if unreadable. */
function pluginOptions(call: CallExpression): ObjectExpression | null {
  if (call.arguments.length === 0)
    return { type: "ObjectExpression", properties: [], start: call.start, end: call.end };
  return call.arguments.length === 1 ? (unwrapConfig(call.arguments[0]) ?? null) : null;
}

function vitePropertyKey(property: ObjectPropertyKind): string | null {
  if (property.type !== "Property") return null;
  if (property.computed && property.key.type !== "Literal") return null;
  return propertyKey(property.key);
}

function lastProperty(properties: ObjectPropertyKind[], name: string): ObjectProperty | undefined {
  return properties.findLast(
    (property): property is ObjectProperty =>
      property.type === "Property" && vitePropertyKey(property) === name,
  );
}

function viteNitroConfig(program: Program) {
  const pluginNames = new Set<string>();
  const namespaceNames = new Set<string>();
  for (const statement of program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.source.value !== "nitro/vite" ||
      statement.importKind === "type"
    )
      continue;
    for (const specifier of statement.specifiers) {
      if (
        specifier.type === "ImportSpecifier" &&
        specifier.importKind !== "type" &&
        propertyKey(specifier.imported) === "nitro"
      )
        pluginNames.add(specifier.local.name);
      if (specifier.type === "ImportNamespaceSpecifier") namespaceNames.add(specifier.local.name);
    }
  }
  const config = unwrapConfig(defaultExportOf(program));
  if (!config) return undefined;
  const pluginsProperty = lastProperty(config.properties, "plugins");
  if (!pluginsProperty) return undefined;
  const plugins = nitroPluginCalls(pluginsProperty.value, pluginNames, namespaceNames, []);
  if (plugins.length === 0) return undefined;
  return { properties: config.properties, pluginsProperty, plugins };
}

/** The nitro() calls of a `plugins` value, through arrays and `as`/`satisfies`, in order. */
function nitroPluginCalls(
  node: Node | null,
  names: Set<string>,
  namespaces: Set<string>,
  calls: CallExpression[],
): CallExpression[] {
  const value = unwrapExpression(node, CONFIG_WRAPPERS);
  if (value?.type === "ArrayExpression")
    for (const element of value.elements) nitroPluginCalls(element, names, namespaces, calls);
  else if (value?.type === "CallExpression" && isNitroPluginCallee(value.callee, names, namespaces))
    calls.push(value);
  return calls;
}

function isNitroPluginCallee(node: Node, names: Set<string>, namespaces: Set<string>): boolean {
  if (node.type === "Identifier") return names.has(node.name);
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    namespaces.has(node.object.name) &&
    propertyKey(node.property) === "nitro"
  );
}

/** The options object of `defineConfig({...})`, `defineNitroConfig({...})` or a bare `{...}`. */
export function unwrapConfig(input: Node | null | undefined): ObjectExpression | undefined {
  const node = unwrapExpression(input, CONFIG_WRAPPERS);
  if (
    node?.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    CONFIG_FACTORIES.has(node.callee.name) &&
    node.arguments.length === 1
  )
    return unwrapConfig(node.arguments[0]);
  return node?.type === "ObjectExpression" ? node : undefined;
}

function collectOptions(node: ObjectExpression, path: string[], options: StaticConfigOption[]) {
  const cloudflare = path[0] === "nitro" && path[1] === "cloudflare";
  for (const property of node.properties) {
    if (property.type !== "Property" || property.computed) {
      options.push({ path: cloudflare ? path : [], value: null });
      continue;
    }
    const key = propertyKey(property.key);
    if (!key) continue;
    const next = [...path, key];
    if (key === "extends" || key.startsWith("$")) {
      options.push({ path: next, value: null });
      continue;
    }
    if (collectKnownOption(property, next, options)) continue;
    if (key === "imports" || key === "experimental" || key === "dir")
      collectNestedFlags(property, path, key, options);
    if (COLLECTED_OPTIONS.has(key)) collectOption(property, path, key, options);
  }
}

/** Options read by their whole path; returns whether `path` was one of them. */
function collectKnownOption(
  property: ObjectProperty,
  path: string[],
  options: StaticConfigOption[],
): boolean {
  switch (path.join(".")) {
    case "nitro.cloudflare.wrangler.compatibility_flags":
      options.push({ path, value: null, strings: literalStringArray(property.value) });
      return true;
    case "compatibilityDate":
    case "nitro.compatibilityDate":
      options.push({
        path,
        value: literalValue(property.value),
        dates: literalDateMap(property.value),
      });
      return true;
    case "nitro.preset":
    case "nitro.rootDir":
    case "nitro.cloudflare.deployConfig":
    case "nitro.cloudflare.wrangler.compatibility_date":
      options.push({ path, value: literalValue(property.value) });
      return true;
    case "nitro.cloudflare":
    case "nitro.cloudflare.wrangler": {
      const nested = unwrapConfig(property.value);
      if (nested) collectOptions(nested, path, options);
      else options.push({ path, value: null });
      return true;
    }
    default:
      return false;
  }
}

/** `imports.autoImport`, `imports.dirs`, `experimental.nitroAutoImports` and `dir.shared`. */
function collectNestedFlags(
  property: ObjectProperty,
  path: string[],
  key: "imports" | "experimental" | "dir",
  options: StaticConfigOption[],
) {
  const nestedKey =
    key === "imports" ? "autoImport" : key === "dir" ? "shared" : "nitroAutoImports";
  const nested = unwrapConfig(property.value);
  if (!nested) return;
  for (const option of nested.properties) {
    if (option.type !== "Property" || option.computed) continue;
    const name = propertyKey(option.key);
    if (name === nestedKey)
      options.push({ path: [...path, key, name], value: literalValue(option.value) });
    if (key === "imports" && name === "dirs")
      options.push({
        path: [...path, key, name],
        value: null,
        strings: literalStringArray(option.value),
      });
  }
}

function collectOption(
  property: ObjectProperty,
  path: string[],
  key: string,
  options: StaticConfigOption[],
) {
  const next = [...path, key];
  const option: StaticConfigOption = { path: next, value: literalValue(property.value) };
  if ((key === "scanSuffixes" || key === "scanDirs") && property.kind === "init") {
    const strings = literalStringArray(property.value);
    if (strings) option.strings = strings;
  }
  if (key === "routes" && property.kind === "init") {
    const routes = staticRoutes(property.value);
    if (routes) option.routes = routes;
  }
  if (key === "routeRules") option.routeRules = staticRouteRules(property.value);
  if (key === "prerender" && (path.length === 0 || path.join(".") === "nitro")) {
    const prerender = unwrapConfig(property.value);
    const routes = prerender?.properties.findLast(
      (entry) => entry.type !== "Property" || entry.computed || propertyKey(entry.key) === "routes",
    );
    if (!prerender || routes)
      option.prerenderRoutes = {
        paths:
          routes?.type === "Property" && !routes.computed
            ? literalStringArray(routes.value)
            : undefined,
      };
  }
  options.push(option);
  if (key === "nitro") {
    const nested = unwrapConfig(property.value);
    if (nested) collectOptions(nested, next, options);
    else options.push(unreadable());
  }
}

function staticRouteRules(
  node: Node | null | undefined,
): Record<string, Record<string, unknown>> | undefined {
  const config = unwrapConfig(node);
  if (!config) return undefined;
  const unknown = { cache: false, swr: false, isr: false, prerender: false };
  const rules = new Map<string, Record<string, unknown>>();
  for (const property of config.properties) {
    if (property.type === "SpreadElement") {
      const spread = staticRouteRules(property.argument);
      if (!spread) return undefined;
      for (const [path, options] of Object.entries(spread)) rules.set(path, options);
      continue;
    }
    const path = property.computed ? null : propertyKey(property.key);
    if (!path) return undefined;
    const options = unwrapConfig(property.value);
    const known: Record<string, unknown> = {};
    for (const item of options?.properties ?? []) {
      const name = item.type === "Property" && !item.computed ? propertyKey(item.key) : null;
      if (item.type !== "Property" || !name) {
        Object.assign(known, unknown);
        continue;
      }
      if (!Object.hasOwn(unknown, name)) continue;
      const literal = literalValue(item.value);
      if (typeof literal === "boolean") known[name] = name === "cache" && literal ? {} : literal;
      else if (item.value.type === "Literal" && typeof item.value.value === "number")
        known[name] = item.value.value;
      else if (item.value.type === "ObjectExpression") known[name] = {};
      else known[name] = false;
    }
    rules.set(path, options ? known : unknown);
  }
  return Object.fromEntries(rules);
}

function staticRoutes(node: Node): StaticConfigOption["routes"] {
  const config = unwrapConfig(node);
  if (!config) return undefined;
  const routes = new Map<string, NonNullable<StaticConfigOption["routes"]>[number]>();
  for (const route of config.properties) {
    const key = vitePropertyKey(route);
    if (key === null || route.type !== "Property" || route.kind !== "init") return undefined;
    const options = unwrapConfig(route.value);
    if (options?.properties.some((property) => vitePropertyKey(property) === null))
      return undefined;
    const handler = literalValue(
      options ? lastProperty(options.properties, "handler")?.value : route.value,
    );
    const methodOption = options && lastProperty(options.properties, "method");
    const method = methodOption ? literalValue(methodOption.value) : "";
    if (
      typeof handler !== "string" ||
      (!handler.startsWith("./") && !isAbsolute(handler)) ||
      typeof method !== "string"
    )
      return undefined;
    routes.set(key, { handler, method: method.toLowerCase() });
  }
  return [...routes.values()];
}

/**
 * The name of an identifier or string literal. Unlike core `propertyKey`, it ignores `computed`
 * (callers check it first), reads no template literals and returns `null`.
 */
export function propertyKey(node: Node | null | undefined): string | null {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

/**
 * A string or boolean literal, or a template literal without expressions, through `as` and
 * `satisfies`. Unlike core `staticString`, booleans count.
 */
export function literalValue(node: Node | null | undefined): string | boolean | null {
  const value = unwrapExpression(node, CONFIG_WRAPPERS);
  if (value?.type === "Literal" && typeof value.value === "boolean") return value.value;
  return staticString(value) ?? null;
}

function literalDateMap(node: Node): Record<string, string | null> | undefined {
  const config = unwrapConfig(node);
  if (!config) return;
  const dates: Array<[string, string | null]> = [];
  for (const property of config.properties) {
    if (property.type !== "Property" || property.computed) return;
    const key = propertyKey(property.key);
    if (key === null) return;
    const date = literalValue(property.value);
    dates.push([key, typeof date === "string" && date ? date : null]);
  }
  return Object.fromEntries(dates);
}

// Unlike nitro-config's exported copy, looks through `as` and `satisfies`.
function literalStringArray(node: Node): string[] | undefined {
  const array = unwrapExpression(node, CONFIG_WRAPPERS);
  if (array.type !== "ArrayExpression") return undefined;
  const values: string[] = [];
  for (const element of array.elements) {
    const value = literalValue(element);
    if (typeof value !== "string") return undefined;
    values.push(value);
  }
  return values;
}
