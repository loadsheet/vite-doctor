import type {
  ArrayExpressionElement,
  Expression,
  ObjectExpression,
  ObjectPropertyKind,
} from "oxc-parser";
import {
  staticString,
  unwrapExpression,
  walk,
  type Node,
  type WrapperSet,
} from "../../../../core/ast.js";
import { basename, isAbsolute, resolve } from "pathe";
import { subset, validRange } from "semver";
import type { RuleFileSystem } from "../../../../core/index.js";
import { autoRegisteredNuxtLayers } from "../../../../core/internal/nuxt-config.js";
import { parseScript } from "./script.js";
import { escapeRegExp, isRecord } from "../../../../core/internal/utils.js";

export interface LocaleFile {
  path: string;
  text: string;
  quotedKeyOffsets?: Map<string, number>;
}

export interface LocaleMessage {
  key: string;
  /** Other paths that reach the same message, such as `common.save` for `locales/en/common.json`. */
  aliases: string[];
  value: string;
  file: LocaleFile;
  locale: string;
}

export interface LocaleInventory {
  files: string[];
  messages: LocaleMessage[];
  baseLocale: string;
}

interface LocaleSource {
  path: string;
  locale: string;
  namespace?: string;
}

interface NuxtI18nOptions {
  srcDir?: string;
  restructureDir?: string;
  langDir?: string;
  defaultLocale?: string;
  locales: Array<{ code: string; files: string[] }>;
  hasStaticLocaleFiles: boolean;
}

const LOCALE_EXTENSIONS = [".json", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"];
const DEFAULT_LOCALE_DIRS = ["locales", "i18n/locales"];
export const NUXT_I18N_MODULE = "@nuxtjs/i18n";
const NUXT_CONFIG_FILES = [
  "nuxt.config.ts",
  "nuxt.config.js",
  "nuxt.config.mjs",
  "nuxt.config.mts",
];
const NUXT_ACTIVATION_CONFIG_FILES = [
  "nuxt.config",
  ...["js", "ts", "mjs", "cjs", "mts", "cts", "json", "jsonc", "json5", "yaml", "yml", "toml"].map(
    (extension) => `nuxt.config.${extension}`,
  ),
];
const NUXT_ACTIVATION_KEYS = new Set(["modules", "i18n", "extends", "_extends", "theme"]);
const LOCALE_DEFINERS = new Set(["defineI18nLocale", "defineI18nConfig"]);
const LOCALE_DIR_NAME = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i;

export function collectLocaleInventory(fs: RuleFileSystem, root: string): LocaleInventory {
  const options = readNuxtI18nOptions(fs, root);
  const sources = collectLocaleSources(fs, root, options);
  const messages: LocaleMessage[] = [];
  for (const source of sources) {
    const text = fs.readText(source.path);
    if (text === undefined) continue;
    const object = source.path.endsWith(".json")
      ? parseJsonObject(text)
      : parseModuleMessages(source.path, text);
    if (!object) continue;
    const file: LocaleFile = { path: source.path, text };
    for (const [key, value] of flattenMessages(object)) {
      messages.push({
        key,
        aliases: source.namespace ? [`${source.namespace}.${key}`] : [],
        value,
        file,
        locale: source.locale,
      });
    }
  }
  return {
    files: [...new Set(sources.map((source) => source.path))],
    messages,
    baseLocale: selectBaseLocale(messages, options?.defaultLocale),
  };
}

export function hasLocaleFiles(fs: RuleFileSystem, root: string): boolean {
  return collectLocaleSources(fs, root, readNuxtI18nOptions(fs, root)).length > 0;
}

export function staticNuxtLocaleKeys(
  fs: RuleFileSystem,
  root: string,
  appDir: string,
): ReadonlySet<string> {
  const keys = new Set<string>();
  if (autoRegisteredNuxtLayers(root, fs).some((layer) => !layer.startsWith("."))) return keys;
  const options = readNuxtI18nOptions(fs, root, true);
  if (!options?.hasStaticLocaleFiles) return keys;
  const moduleName = NUXT_I18N_MODULE;
  const installed = fs.readJson(resolve(root, "node_modules", moduleName, "package.json"));
  const manifest = fs.readJson(resolve(root, "package.json"));
  const declared = isRecord(manifest)
    ? [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies].find(
        (dependencies) => isRecord(dependencies) && moduleName in dependencies,
      )
    : undefined;
  const version = isRecord(installed)
    ? installed.version
    : isRecord(declared)
      ? declared[moduleName]
      : undefined;
  const range = typeof version === "string" && validRange(version);
  if (!range) return keys;
  const srcDir = options.srcDir ?? (appDir === root ? root : undefined);
  const directory =
    subset(range, "^8.0.0") && srcDir && options.langDir
      ? resolve(root, srcDir, options.langDir)
      : subset(range, ">=9.0.0")
        ? resolve(root, options.restructureDir ?? "i18n", options.langDir ?? "locales")
        : undefined;
  if (!directory) return keys;
  const realRoot = fs.realpath(root);
  if (!realRoot) return keys;
  for (const locale of options.locales) {
    const localeKeys = new Set<string>();
    for (const file of locale.files) {
      const path = resolve(directory, file);
      const realPath = fs.realpath(path);
      if (!file.endsWith(".json") || !realPath?.startsWith(`${realRoot}/`)) return new Set();
      const object = fs.readJson(path);
      if (!isRecord(object)) return new Set();
      for (const [key] of flattenMessages(object)) localeKeys.add(key);
    }
    if (locale === options.locales[0]) {
      for (const key of localeKeys) keys.add(key);
    } else {
      for (const key of keys) if (!localeKeys.has(key)) keys.delete(key);
    }
  }
  return keys;
}

export function hasNuxtI18nModule(fs: RuleFileSystem, root: string): boolean {
  const autoLayers = autoRegisteredNuxtLayers(root, fs)
    .filter((layer) => !layer.startsWith("."))
    .sort((left, right) => `${right}/`.localeCompare(`${left}/`))
    .map((layer) => resolve(root, "layers", layer));
  const pending = [root, ...autoLayers];
  const seen = new Set<string>();
  const explicitLayers = new Set<string>();
  const i18nSettings = new Map<string, boolean>();
  let registered = false;
  for (const dir of pending) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const config = readNuxtConfigObject(fs, dir, "activation");
    if (!config || Object.hasOwn(config, "theme") || Object.hasOwn(config, "_extends"))
      return false;
    if (Object.hasOwn(config, "i18n") && config.i18n !== null)
      i18nSettings.set(dir, isRecord(config.i18n) || config.i18n === true);
    const modules = config.modules;
    registered ||=
      Array.isArray(modules) && modules.some((entry) => entryHead(entry) === NUXT_I18N_MODULE);
    if (!Object.hasOwn(config, "extends")) continue;
    for (const entry of Array.isArray(config.extends) ? config.extends : [config.extends]) {
      const layer = entryHead(entry);
      if (
        typeof layer !== "string" ||
        !(layer.startsWith("./") || layer.startsWith("../") || isAbsolute(layer)) ||
        !fs.stat(resolve(dir, layer))?.isDirectory()
      )
        return false;
      const path = resolve(dir, layer);
      explicitLayers.add(path);
      pending.push(path);
    }
  }
  if (!registered) return false;
  const rootEnabled = i18nSettings.get(root);
  if (rootEnabled !== undefined) return rootEnabled;
  const firstAutoSetting = autoLayers.find((layer) => i18nSettings.has(layer));
  return (
    (firstAutoSetting === undefined || i18nSettings.get(firstAutoSetting) === true) &&
    [...explicitLayers].every((layer) => i18nSettings.get(layer) !== false)
  );
}

function entryHead(entry: unknown): unknown {
  return Array.isArray(entry) ? entry[0] : entry;
}

function collectLocaleSources(
  fs: RuleFileSystem,
  root: string,
  options: NuxtI18nOptions | undefined,
): LocaleSource[] {
  const dirs = DEFAULT_LOCALE_DIRS.map((dir) => resolve(root, dir));
  if (options?.langDir !== undefined || options?.restructureDir !== undefined) {
    const langDir = options.langDir ?? "locales";
    // @nuxtjs/i18n v9+ resolves langDir inside restructureDir; v8 resolved it from the root.
    const configured = [
      resolve(root, options.restructureDir ?? "i18n", langDir),
      resolve(root, langDir),
    ];
    const existing = configured.find((dir) => fs.stat(dir)?.isDirectory());
    if (existing) dirs.push(existing);
  }
  const sources = new Map<string, LocaleSource>();
  for (const dir of new Set(dirs)) {
    if (!fs.stat(dir)?.isDirectory()) continue;
    const declared = new Set<string>();
    for (const locale of options?.locales ?? [])
      for (const file of locale.files) {
        const path = resolve(dir, file);
        if (!fs.stat(path)?.isFile() || !isLocaleFileName(path)) continue;
        declared.add(path);
        sources.set(`${locale.code}:${path}`, { path, locale: locale.code });
      }
    for (const entry of fs.readDir(dir) ?? []) {
      const path = resolve(dir, entry.name);
      if (entry.isDirectory() && LOCALE_DIR_NAME.test(entry.name)) {
        for (const nested of fs.readDir(path) ?? []) {
          const nestedPath = resolve(path, nested.name);
          if (!nested.isFile() || !isLocaleFileName(nested.name)) continue;
          if (declared.has(nestedPath)) continue;
          sources.set(nestedPath, {
            path: nestedPath,
            locale: entry.name,
            namespace: stripExtension(nested.name),
          });
        }
      } else if (entry.isFile() && isLocaleFileName(entry.name)) {
        if (!declared.has(path)) sources.set(path, { path, locale: stripExtension(entry.name) });
      }
    }
  }
  return [...sources.values()].sort((left, right) => left.path.localeCompare(right.path));
}

function selectBaseLocale(messages: LocaleMessage[], defaultLocale: string | undefined): string {
  const locales = [...new Set(messages.map((message) => message.locale))].sort();
  if (defaultLocale && locales.includes(defaultLocale)) return defaultLocale;
  return locales.find((locale) => /^en(?:[-_]|$)/i.test(locale)) ?? locales.at(0) ?? "";
}

function readNuxtI18nOptions(
  fs: RuleFileSystem,
  root: string,
  strictObjects = false,
): NuxtI18nOptions | undefined {
  const config = readNuxtConfigObject(fs, root, strictObjects ? "provenance" : "inventory");
  if (!config) return;
  const merged: Record<string, unknown> = {};
  const modules: unknown[] = Array.isArray(config.modules) ? config.modules : [];
  for (const entry of modules)
    if (Array.isArray(entry) && entry[0] === NUXT_I18N_MODULE && isRecord(entry[1]))
      Object.assign(merged, entry[1]);
  if (isRecord(config.i18n)) Object.assign(merged, config.i18n);
  const entries: unknown[] = Array.isArray(merged.locales) ? merged.locales : [];
  const locales = entries.flatMap((locale) => {
    if (!isRecord(locale) || typeof locale.code !== "string") return [];
    const files = [locale.file, ...(Array.isArray(locale.files) ? locale.files : [])]
      .map((file) => (isRecord(file) ? file.path : file))
      .filter((file): file is string => typeof file === "string");
    return [{ code: locale.code, files }];
  });
  return {
    srcDir: stringOrUndefined(config.srcDir),
    restructureDir: stringOrUndefined(merged.restructureDir),
    langDir: stringOrUndefined(merged.langDir),
    defaultLocale: stringOrUndefined(merged.defaultLocale),
    locales,
    hasStaticLocaleFiles:
      strictObjects &&
      modules.some((entry) => entryHead(entry) === NUXT_I18N_MODULE) &&
      (!("i18n" in config) || isRecord(config.i18n)) &&
      (!("srcDir" in config) || typeof config.srcDir === "string") &&
      !("extends" in config) &&
      !("_extends" in config) &&
      !("theme" in config) &&
      !("vueI18n" in merged) &&
      (!("restructureDir" in merged) || typeof merged.restructureDir === "string") &&
      (!("langDir" in merged) || typeof merged.langDir === "string") &&
      locales.length === entries.length &&
      entries.every(
        (entry) => isRecord(entry) && typeof entry.file === "string" && !("files" in entry),
      ) &&
      !["", stringOrUndefined(merged.restructureDir) ?? "i18n"].some(
        (dir) =>
          fs.glob("i18n.config.{ts,js,mjs,mts,cts,cjs}", { cwd: resolve(root, dir) }).length > 0,
      ),
  };
}

type NuxtConfigRead = "inventory" | "activation" | "provenance";

export function readNuxtConfigObject(
  fs: RuleFileSystem,
  root: string,
  mode: NuxtConfigRead = "inventory",
): Record<string, unknown> | undefined {
  for (const name of mode === "inventory" ? NUXT_CONFIG_FILES : NUXT_ACTIVATION_CONFIG_FILES) {
    const file = resolve(root, name);
    const text = fs.readText(file);
    if (text !== undefined) return nuxtConfigObject(file, text, mode);
  }
  return mode === "activation" ? {} : undefined;
}

function nuxtConfigObject(
  file: string,
  text: string,
  mode: NuxtConfigRead,
): Record<string, unknown> | undefined {
  const strictObjects = mode === "provenance";
  const statements = parseScript(file, text)?.body ?? [];
  const imports = new Set<string>();
  for (const statement of statements) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.importKind === "type" ||
      statement.source.value !== NUXT_I18N_MODULE
    )
      continue;
    for (const specifier of statement.specifiers)
      if (specifier.type === "ImportDefaultSpecifier") imports.add(specifier.local.name);
  }
  for (const statement of statements) {
    if (statement.type !== "ExportDefaultDeclaration") continue;
    let declaration: Node | undefined = unwrapLocaleConfig(statement.declaration);
    if (declaration.type === "CallExpression") {
      const { callee } = declaration;
      if (strictObjects && !(callee.type === "Identifier" && callee.name === "defineNuxtConfig"))
        return;
      declaration = unwrapLocaleConfig(declaration.arguments.at(0));
    }
    // Only an object literal evaluates to a record; anything else returns nothing below too.
    if (declaration?.type !== "ObjectExpression") return undefined;
    if (mode !== "inventory" && !isStaticNuxtActivationConfig(declaration)) return;
    const value = evaluateStaticValue(declaration, strictObjects);
    if (!isRecord(value)) return undefined;
    for (const property of declaration.properties) {
      if (property.type !== "Property" || staticKeyName(property.key) !== "modules") continue;
      if (property.computed && property.key.type === "Identifier") continue;
      const modules = unwrapLocaleConfig(property.value);
      value.modules =
        modules.type === "ArrayExpression"
          ? modules.elements.map((entry) => staticModuleEntry(entry, imports, strictObjects))
          : evaluateStaticValue(modules, strictObjects);
    }
    return value;
  }
  return undefined;
}

function isStaticNuxtActivationConfig(config: ObjectExpression): boolean {
  return config.properties.every((property) => {
    if (property.type !== "Property") return false;
    const key = configPropertyKey(property);
    if (key === null) return false;
    if (key === "extends") {
      const value = unwrapLocaleConfig(property.value);
      if (value.type !== "ArrayExpression") return true;
      return value.elements.every((element) => {
        const entry = unwrapLocaleConfig(element);
        if (entry?.type !== "ArrayExpression" || entry.elements.length < 2) return true;
        const options = unwrapLocaleConfig(entry.elements.at(1));
        return (
          options?.type === "ObjectExpression" &&
          options.properties.every((option) => {
            const optionKey = configPropertyKey(option);
            return optionKey !== null && optionKey !== "overrides";
          })
        );
      });
    }
    if (!key.startsWith("$")) return true;
    const value = unwrapLocaleConfig(property.value);
    if (value.type !== "ObjectExpression") return false;
    return key === "$env"
      ? value.properties.every(
          (environment) =>
            environment.type === "Property" &&
            configPropertyKey(environment) !== null &&
            !mayOverrideNuxtActivation(environment.value),
        )
      : !mayOverrideNuxtActivation(value);
  });
}

function mayOverrideNuxtActivation(node: Expression): boolean {
  const config = unwrapLocaleConfig(node);
  return (
    config.type !== "ObjectExpression" ||
    config.properties.some((property) => {
      const key = configPropertyKey(property);
      return key === null || NUXT_ACTIVATION_KEYS.has(key);
    })
  );
}

function configPropertyKey(property: ObjectPropertyKind): string | null {
  if (property.type !== "Property" || (property.computed && property.key.type === "Identifier"))
    return null;
  return staticKeyName(property.key);
}

function staticModuleEntry(
  element: ArrayExpressionElement,
  imports: Set<string>,
  strictObjects: boolean,
): unknown {
  const entry = unwrapLocaleConfig(element);
  const tuple = entry?.type === "ArrayExpression" ? entry : undefined;
  const head = tuple ? unwrapLocaleConfig(tuple.elements.at(0)) : entry;
  if (head?.type !== "Identifier" || !imports.has(head.name))
    return evaluateStaticValue(entry, strictObjects);
  return tuple
    ? [NUXT_I18N_MODULE, evaluateStaticValue(tuple.elements.at(1), strictObjects)]
    : NUXT_I18N_MODULE;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    // Invalid JSON is not a locale file Doctor can read.
    return null;
  }
}

function parseModuleMessages(file: string, text: string): Record<string, unknown> | null {
  const ast = parseScript(file, text);
  let found: Record<string, unknown> | null = null;
  if (!ast) return found;
  walk(ast, (node) => {
    if (found !== null) return false;
    if (node.type === "ExportDefaultDeclaration") found = evaluateStaticObject(node.declaration);
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      LOCALE_DEFINERS.has(node.callee.name)
    )
      found = evaluateStaticObject(node.arguments.at(0));
    return found === null;
  });
  return found;
}

function evaluateStaticObject(node: Node | null | undefined): Record<string, unknown> | null {
  if (node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression") {
    return evaluateStaticObject(node.body);
  }
  const value = evaluateStaticValue(node);
  return isRecord(value) ? value : null;
}

function evaluateStaticValue(input: Node | null | undefined, strictObjects = false): unknown {
  const node = unwrapLocaleConfig(input);
  if (!node) return undefined;
  if (node.type === "Literal") return node.value;
  if (node.type === "TemplateLiteral") return staticString(node);
  if (node.type === "ArrayExpression")
    return node.elements.map((element) => evaluateStaticValue(element, strictObjects));
  if (node.type === "ObjectExpression") {
    const object: Record<string, unknown> = {};
    for (const property of node.properties) {
      if (
        strictObjects &&
        (property.type !== "Property" || property.computed || property.kind !== "init")
      )
        return;
      if (property.type !== "Property") continue;
      const key = staticKeyName(property.key);
      if (strictObjects && (key === null || key === "__proto__")) return;
      if (key !== null) object[key] = evaluateStaticValue(property.value, strictObjects);
    }
    return object;
  }
  return undefined;
}

// Local wrapper set: unlike TYPE_AND_PARENS it leaves `<T>value` alone, so such a value stays
// opaque as it always has.
const WRAPPERS: WrapperSet = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "ParenthesizedExpression",
]);

function unwrapLocaleConfig<T extends Node | null | undefined>(node: T) {
  return unwrapExpression(node, WRAPPERS);
}

/**
 * The name an identifier or literal key spells, computed or not: unlike core `propertyKey`, `[a]`
 * gives `a` and `1` gives `"1"`. Callers that care about computed keys check them first.
 */
export function staticKeyName(node: Node | null | undefined): string | null {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "Literal") return String(node.value);
  return null;
}

function flattenMessages(
  object: Record<string, unknown>,
  prefix = "",
): Array<[key: string, value: string]> {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(object)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isRecord(value)) {
      entries.push(...flattenMessages(value, path));
    } else if (typeof value === "string") {
      entries.push([path, value]);
    }
  }
  return entries;
}

export function findKeyOffset(file: LocaleFile, key: string, value: string): number {
  const leaf = key.split(".").at(-1) ?? key;
  const keyIndex = /["'`]/.test(leaf)
    ? file.text.search(new RegExp(`["'\`]${escapeRegExp(leaf)}["'\`]\\s*:`))
    : ((file.quotedKeyOffsets ??= indexQuotedKeys(file.text)).get(leaf) ?? -1);
  if (keyIndex >= 0) return keyIndex;
  if (value) {
    const valueIndex = file.text.indexOf(value);
    if (valueIndex >= 0) return valueIndex;
  }
  return 0;
}

// Matches what /["'`]<leaf>["'`]\s*:/ finds for every quote-free leaf in one pass: such a match
// always closes on the first quote after its opening quote.
function indexQuotedKeys(text: string): Map<string, number> {
  const offsets = new Map<string, number>();
  const quote = /["'`]/g;
  const colon = /\s*:/y;
  let open = quote.exec(text)?.index;
  while (open !== undefined) {
    const close = quote.exec(text)?.index;
    if (close === undefined) break;
    colon.lastIndex = close + 1;
    if (colon.test(text)) {
      const leaf = text.slice(open + 1, close);
      if (!offsets.has(leaf)) offsets.set(leaf, open);
    }
    open = close;
  }
  return offsets;
}

function isLocaleFileName(name: string): boolean {
  return LOCALE_EXTENSIONS.some((extension) => name.endsWith(extension));
}

function stripExtension(name: string): string {
  return basename(name).replace(/\.(json|[cm]?[jt]s)$/, "");
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
