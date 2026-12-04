import { resolve } from "pathe";
import type { NuxtModuleDefinition, RuleContext, RuleFileSystem } from "../../../../core/index.js";
import type { ObjectProperty } from "oxc-parser";
import { isNodeOf, propertyName } from "../../../../core/ast.js";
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

/** The property `name` of object `object`. */
export function findProperty(object: unknown, name: string): ObjectProperty | undefined {
  if (!isNodeOf(object, "ObjectExpression")) return undefined;
  for (const property of object.properties)
    if (property.type === "Property" && propertyName(property) === name) return property;
  return undefined;
}

function isInside(directory: string, file: string): boolean {
  const root = toPosixPath(directory).replace(/\/$/, "");
  return file.startsWith(`${root}/`);
}
