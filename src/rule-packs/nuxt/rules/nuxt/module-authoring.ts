import { resolve } from "pathe";
import type { NuxtModuleDefinition, RuleContext, RuleFileSystem } from "../../../../core/index.js";
import type { ObjectProperty } from "oxc-parser";
import { isNodeOf, type TypedOr } from "../../../../core/ast.js";
import { toPosixPath } from "./shared.js";

export { findDefaultNuxtModuleDefinition } from "../../../../core/internal/nuxt-module-inventory.js";

export const NUXT_KIT_SOURCES = new Set(["@nuxt/kit", "nuxt/kit"]);

const RESOLVABLE_EXTENSIONS = [
  ".ts",
  ".mts",
  ".js",
  ".mjs",
  ".tsx",
  ".jsx",
  ".vue",
  ".cjs",
  ".cts",
];

export function packageModuleEntry(ctx: RuleContext): NuxtModuleDefinition | undefined {
  const file = toPosixPath(ctx.file.path);
  return ctx.project.nuxtModuleDefinitions?.find(
    (definition) => definition.kind === "package" && toPosixPath(definition.entry) === file,
  );
}

export function packageModuleRuntime(ctx: RuleContext): NuxtModuleDefinition | undefined {
  const file = toPosixPath(ctx.file.path);
  return ctx.project.nuxtModuleDefinitions?.find(
    (definition) =>
      definition.kind === "package" &&
      !definition.layer &&
      definition.runtimeDir !== undefined &&
      isInside(definition.runtimeDir, file),
  );
}

export function moduleDefinitionScope(ctx: RuleContext): NuxtModuleDefinition | undefined {
  const file = toPosixPath(ctx.file.path);
  return ctx.project.nuxtModuleDefinitions?.find((definition) => {
    if (toPosixPath(definition.entry) === file) return true;
    if (definition.root === definition.entry) return false;
    if (!isInside(definition.root, file)) return false;
    return !definition.runtimeDir || !isInside(definition.runtimeDir, file);
  });
}

export function isRelativePath(value: string): boolean {
  return value === "." || value === ".." || value.startsWith("./") || value.startsWith("../");
}

export function pathExistsFrom(fs: RuleFileSystem, base: string, path: string): boolean {
  const target = resolve(base, path);
  if (fs.exists(target)) return true;
  if (RESOLVABLE_EXTENSIONS.some((extension) => fs.exists(target + extension))) return true;
  if (!fs.stat(target)?.isDirectory()) return false;
  return RESOLVABLE_EXTENSIONS.some((extension) => fs.exists(resolve(target, `index${extension}`)));
}

export function staticStringValue(node: unknown): string | undefined {
  if (isNodeOf(node, "Literal")) return typeof node.value === "string" ? node.value : undefined;
  if (!isNodeOf(node, "TemplateLiteral") || node.expressions.length > 0) return undefined;
  const quasi = node.quasis.length === 1 ? node.quasis.at(0) : undefined;
  return quasi && (quasi.value.cooked ?? quasi.value.raw);
}

function propertyKeyName(property: ObjectProperty): string | undefined {
  if (property.computed) return undefined;
  const key = property.key;
  if (key.type === "Identifier") return key.name;
  return staticStringValue(key);
}

/** The property `name` of object `object`. Untyped (`AnyNode`) input keeps `any`. */
export function findProperty<T>(object: T, name: string): TypedOr<T, ObjectProperty | undefined>;
export function findProperty(object: unknown, name: string): ObjectProperty | undefined {
  if (!isNodeOf(object, "ObjectExpression")) return undefined;
  for (const property of object.properties)
    if (property.type === "Property" && propertyKeyName(property) === name) return property;
  return undefined;
}

function isInside(directory: string, file: string): boolean {
  const root = toPosixPath(directory).replace(/\/$/, "");
  return file.startsWith(`${root}/`);
}
