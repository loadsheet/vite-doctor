// Static reads of a Nuxt app's exported nuxt.config: options Doctor can prove without running Nuxt.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "pathe";
import type { Expression, ObjectExpression } from "oxc-parser";
import { defaultExportOf, type Node, unwrapExpression, type WrapperSet } from "../ast.js";
import { parseScriptResult } from "./script.js";
import { RuleInputs } from "./rule-inputs.js";
import type { RuleFileSystem } from "../primitives.js";

/** nuxt.config sources keyed by layer root, scoped to one Doctor Run. */
export type NuxtConfigCache = Map<string, NuxtConfigSource | null>;

interface NuxtConfigSource {
  file: string;
  text: string;
}

export function autoRegisteredNuxtLayers(
  root: string,
  fs: RuleFileSystem = new RuleInputs(root).frame().fs,
): string[] {
  const directory = join(root, "layers");
  return (fs.readDir(directory) ?? [])
    .filter(
      (entry) =>
        entry.isDirectory() ||
        (entry.isSymbolicLink() && fs.stat(join(directory, entry.name))?.isDirectory() === true),
    )
    .map((entry) => entry.name)
    .sort();
}

export function readNuxtConfig(root: string, configs: NuxtConfigCache): NuxtConfigSource | null {
  const key = resolve(root);
  let config = configs.get(key);
  if (config === undefined) {
    config = findNuxtConfig(root);
    configs.set(key, config);
  }
  return config;
}

export function findNuxtConfig(root: string): NuxtConfigSource | null {
  for (const extension of ["ts", "mts", "js", "mjs", "cjs", "cts"]) {
    const file = join(root, `nuxt.config.${extension}`);
    if (!existsSync(file)) continue;
    try {
      return { file, text: readFileSync(file, "utf8") };
    } catch {
      return null;
    }
  }
  return null;
}

export function configModifiedTime(file: string): number | undefined {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

type CompatibilityValue =
  | { state: "absent" }
  | { state: "resolved"; version: number }
  | { state: "unknown"; reason: string };

export function readExportedCompatibilityVersion(file: string, text: string): CompatibilityValue {
  const program = parseScriptResult(file, text).ast;
  if (!program) {
    return /\bfuture\s*:[\s\S]{0,200}\bcompatibilityVersion\s*:/.test(text)
      ? {
          state: "unknown",
          reason: `Doctor found future.compatibilityVersion in ${file} but could not parse the exported Nuxt config safely.`,
        }
      : { state: "absent" };
  }
  const exported = defaultExportOf(program);
  if (!exported) return { state: "absent" };
  const config = exportedConfigObject(exported);
  if (!config) {
    return {
      state: "unknown",
      reason: `The exported Nuxt config in ${file} is computed, so Doctor cannot prove the effective future.compatibilityVersion.`,
    };
  }

  const future = objectProperty(config, "future");
  if (future.state === "absent") return future;
  if (future.state === "unknown") {
    return {
      state: "unknown",
      reason: `A spread in the exported Nuxt config at ${file} may define or override future.compatibilityVersion.`,
    };
  }
  const futureObject = unwrapExpression(future.value, CONFIG_WRAPPERS);
  if (futureObject.type !== "ObjectExpression") {
    return {
      state: "unknown",
      reason: `Nuxt future in ${file} is computed, so Doctor cannot prove the effective compatibilityVersion.`,
    };
  }
  const compatibility = objectProperty(futureObject, "compatibilityVersion");
  if (compatibility.state === "absent") return compatibility;
  if (compatibility.state === "unknown") {
    return {
      state: "unknown",
      reason: `A spread in Nuxt future at ${file} may define or override compatibilityVersion.`,
    };
  }
  const value = unwrapExpression(compatibility.value, CONFIG_WRAPPERS);
  return value.type === "Literal" && (value.value === 4 || value.value === 5)
    ? { state: "resolved", version: value.value }
    : {
        state: "unknown",
        reason: `Nuxt future.compatibilityVersion in ${file} is not a static 4 or 5 literal.`,
      };
}

/** Returns the boolean `ssr` option that the root's exported Nuxt config sets statically. */
export function readNuxtConfigSsr(root: string, configs: NuxtConfigCache): boolean | undefined {
  const ssr = readNuxtConfigHydrationSsr(root, configs, false);
  return ssr ?? undefined;
}

/** `null` means config may override the default but Doctor cannot prove its value. */
export function readNuxtConfigHydrationSsr(
  root: string,
  configs: NuxtConfigCache,
  strict = true,
): boolean | null | undefined {
  const config = readNuxtConfig(root, configs);
  if (!config) return undefined;
  const options = exportedConfig(config);
  if (!options) return null;
  if (
    strict &&
    (options.properties.some((property) => property.type === "Property" && property.computed) ||
      ["extends", ...NUXT_ENVIRONMENT_OVERRIDES].some(
        (key) => objectProperty(options, key).state !== "absent",
      ))
  )
    return null;
  const ssr = objectProperty(options, "ssr");
  if (ssr.state === "absent") return undefined;
  if (ssr.state === "unknown") return null;
  const value = unwrapExpression(ssr.value, CONFIG_WRAPPERS);
  return value.type === "Literal" && typeof value.value === "boolean" ? value.value : null;
}

/**
 * `experimental.granularCachedData` as the root's exported Nuxt config sets it statically: unset
 * when the config leaves it to Nuxt's default, `null` when the config could set it in a way Doctor
 * cannot read.
 */
export function readNuxtConfigGranularCachedData(
  root: string,
  configs: NuxtConfigCache,
): { enabled: boolean; source: "config" } | null | undefined {
  const config = readNuxtConfig(root, configs);
  return config ? readExportedGranularCachedData(config.file, config.text) : undefined;
}

export function readNuxtConfigExperimentalBoolean(
  root: string,
  configs: NuxtConfigCache,
  option: string,
): boolean | null | undefined {
  const config = readNuxtConfig(root, configs);
  if (!config) return undefined;
  const value = readExportedExperimentalOption(config.file, config.text, option);
  if (value === undefined) return undefined;
  return value?.type === "Literal" && typeof value.value === "boolean" ? value.value : null;
}

export function readNuxtConfigImportResolver(
  root: string,
  configs: NuxtConfigCache,
): "configured" | "possible" | undefined {
  const config = readNuxtConfig(root, configs);
  const resolver = configOption(config, "imports", "resolveId");
  if (resolver && resolver.type !== "Literal") return "configured";
  if (autoRegisteredNuxtLayers(root).length) return "possible";
  const modules = new RuleInputs(root).frame().fs.readDir(join(root, "modules"));
  if (modules?.some((entry) => entry.isDirectory() || /\.[cm]?[jt]s$/.test(entry.name)))
    return "possible";
  if (!config) return undefined;
  const mayLoadEntries = (value: Expression | null | undefined) =>
    value !== undefined && !(value?.type === "ArrayExpression" && !value.elements.length);
  const hooks = configOption(config, "hooks");
  if (
    mayLoadEntries(configOption(config, "extends")) ||
    mayLoadEntries(configOption(config, "modules")) ||
    mayLoadEntries(configOption(config, "_modules")) ||
    (hooks !== undefined && !(hooks?.type === "ObjectExpression" && !hooks.properties.length)) ||
    resolver !== undefined
  )
    return "possible";
}

const NUXT_ENVIRONMENT_OVERRIDES = ["$development", "$production", "$test", "$env"];

export function nuxtConfigMayRegisterAutoImport(
  root: string,
  configs: NuxtConfigCache,
  name: string,
): boolean {
  const config = readNuxtConfig(root, configs);
  if (!config) return false;
  const imports = readExportedNuxtOption(config.file, config.text, "imports", "imports");
  if (imports === undefined) return false;
  if (imports?.type !== "ArrayExpression") return true;
  return imports.elements.some((element) => {
    if (!element) return false;
    const entry =
      element.type === "SpreadElement" ? element : unwrapExpression(element, CONFIG_WRAPPERS);
    if (!hasStaticProperties(entry)) return true;
    const alias = objectProperty(entry, "as");
    const exported = alias.state === "absent" ? objectProperty(entry, "name") : alias;
    const value =
      exported.state === "resolved" ? unwrapExpression(exported.value, CONFIG_WRAPPERS) : undefined;
    return value?.type !== "Literal" || typeof value.value !== "string" || value.value === name;
  });
}

/** Without a registry, accept built-in wrappers only when source config leaves providers alone. */
export function readNuxtConfigBuiltinImports(root: string, configs: NuxtConfigCache) {
  const hasAutoLayers = autoRegisteredNuxtLayers(root).length > 0;
  const config = readNuxtConfig(root, configs);
  if (!config) return { autoImport: true, includeWrappers: !hasAutoLayers };
  const options = exportedConfig(config);
  if (
    !hasStaticProperties(options) ||
    ["hooks", ...NUXT_ENVIRONMENT_OVERRIDES].some(
      (key) => objectProperty(options, key).state !== "absent",
    )
  )
    return null;
  const hasLayers = hasAutoLayers || objectProperty(options, "extends").state !== "absent";
  const imports = objectProperty(options, "imports");
  if (imports.state === "absent") return { autoImport: true, includeWrappers: !hasLayers };
  if (imports.state !== "resolved") return null;
  const value = unwrapExpression(imports.value, CONFIG_WRAPPERS);
  if (!hasStaticProperties(value)) return null;
  const includeWrappers =
    !hasLayers &&
    ["imports", "presets", "dirs"].every((key) => objectProperty(value, key).state === "absent");
  const injection = objectProperty(value, "autoImport");
  if (injection.state === "absent") return { autoImport: true, includeWrappers };
  const setting =
    injection.state === "resolved" ? unwrapExpression(injection.value, CONFIG_WRAPPERS) : null;
  if (setting?.type === "Literal" && typeof setting.value === "boolean")
    return { autoImport: setting.value, includeWrappers };
  return null;
}

function readExportedGranularCachedData(
  file: string,
  text: string,
): { enabled: boolean; source: "config" } | null | undefined {
  const value = readExportedExperimentalOption(file, text, "granularCachedData");
  if (!value) return value;
  return value.type === "Literal" && typeof value.value === "boolean"
    ? { enabled: value.value, source: "config" }
    : null;
}

/**
 * The value node of `experimental.<option>` in an exported Nuxt config: unset when the config
 * leaves it to Nuxt's default, `null` when the config could set it in a way Doctor cannot read.
 */
function readExportedExperimentalOption(
  file: string,
  text: string,
  option: string,
): Expression | null | undefined {
  return readExportedNuxtOption(file, text, "experimental", option);
}

export function readExportedNuxtOption(
  file: string,
  text: string,
  option: string,
  nested?: string | readonly string[],
  requireReadableExport = false,
): Expression | null | undefined {
  const nestedPath = typeof nested === "string" ? [nested] : (nested ?? []);
  const leaf = nestedPath.at(-1) ?? option;
  const parsed = parseScriptResult(file, text);
  if (requireReadableExport && (!parsed.ast || parsed.errors.length)) return null;
  const program = parsed.ast;
  if (!program) return new RegExp(`\\b${leaf}\\b`).test(text) ? null : undefined;
  const exported = defaultExportOf(program);
  if (!exported) return requireReadableExport ? null : undefined;
  const config = exportedConfigObject(exported);
  if (!config) return null;
  // An override can set the option for one environment only, which a single answer cannot express.
  for (const name of NUXT_ENVIRONMENT_OVERRIDES) {
    const override = objectProperty(config, name);
    if (override.state === "unknown") return null;
    if (override.state !== "resolved") continue;
    const value = unwrapExpression(override.value, CONFIG_WRAPPERS);
    if (value.type !== "ObjectExpression") return null;
    const source = text.slice(value.start, value.end);
    if (source.includes(leaf) || source.includes("...")) return null;
  }
  let value: Expression = config;
  for (const key of [option, ...nestedPath]) {
    if (value.type !== "ObjectExpression") return null;
    const property = objectProperty(value, key);
    if (property.state === "absent") return undefined;
    if (property.state === "unknown") return null;
    value = unwrapExpression(property.value, CONFIG_WRAPPERS);
  }
  return value;
}

/** Nuxt config reads see through `as` and `satisfies` and parentheses, not through `!` or `<T>`. */
const CONFIG_WRAPPERS: WrapperSet = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "ParenthesizedExpression",
]);

/** The options object of `export default defineNuxtConfig({...})` or `export default {...}`. */
function exportedConfigObject(
  exported: NonNullable<ReturnType<typeof defaultExportOf>>,
): ObjectExpression | undefined {
  let config: Node | undefined = unwrapExpression(exported, CONFIG_WRAPPERS);
  if (
    config.type === "CallExpression" &&
    config.callee.type === "Identifier" &&
    config.callee.name === "defineNuxtConfig"
  ) {
    const argument = config.arguments.at(0);
    config =
      argument && argument.type !== "SpreadElement"
        ? unwrapExpression(argument, CONFIG_WRAPPERS)
        : undefined;
  }
  return config?.type === "ObjectExpression" ? config : undefined;
}

function exportedConfig(config: NuxtConfigSource): ObjectExpression | undefined {
  const program = parseScriptResult(config.file, config.text).ast;
  const exported = program ? defaultExportOf(program) : undefined;
  return exported ? exportedConfigObject(exported) : undefined;
}

export function configOption(
  config: NuxtConfigSource | null,
  name: string,
  nested?: string,
): Expression | null | undefined {
  return config ? readExportedNuxtOption(config.file, config.text, name, nested) : undefined;
}

/** An object literal whose properties are all plain `key: value` entries with static keys. */
function hasStaticProperties(node: Node | undefined): node is ObjectExpression {
  return (
    node?.type === "ObjectExpression" &&
    node.properties.every(
      (property) => property.type === "Property" && property.kind === "init" && !property.computed,
    )
  );
}

type ObjectPropertyValue =
  | { state: "absent" }
  | { state: "unknown" }
  | { state: "resolved"; value: Expression };

function objectProperty(object: ObjectExpression, name: string): ObjectPropertyValue {
  let result: ObjectPropertyValue = { state: "absent" };
  for (const property of object.properties) {
    if (property.type === "SpreadElement") {
      result = { state: "unknown" };
      continue;
    }
    const key = property.key;
    if (property.computed && key.type !== "Literal") {
      result = { state: "unknown" };
      continue;
    }
    const keyName =
      key.type === "Literal" ? key.value : key.type === "Identifier" ? key.name : undefined;
    if (keyName === name) result = { state: "resolved", value: property.value };
  }
  return result;
}
