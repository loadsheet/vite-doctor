import { resolve } from "pathe";
import type { NuxtProjectInfo, RuleContext } from "../../../../core/index.js";
import type { Expression } from "oxc-parser";
import { parseScriptResult } from "../../../../core/internal/script.js";
import {
  isNodeOf,
  unwrapExpression,
  TYPE_AND_PARENS,
  staticString,
  type Node,
} from "../../../../core/ast.js";
import { setupRuntimes } from "../shared.js";

interface ImportAlias {
  find: string | RegExp;
  replacement?: string;
}

/** Vite's import configuration for one environment, from Runtime Evidence. */
export interface EnvironmentResolution {
  root: string;
  runtime: number;
  extensions: string[];
  aliases?: ImportAlias[];
}

function readImportAliases(value: unknown): ImportAlias[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const aliases: ImportAlias[] = [];
  for (const alias of value) {
    const find = alias?.find;
    const replacement = typeof alias?.replacement === "string" ? alias.replacement : undefined;
    if (typeof find === "string") aliases.push({ find, replacement });
    else if (typeof find?.source === "string" && typeof find.flags === "string") {
      try {
        aliases.push({ find: new RegExp(find.source, find.flags), replacement });
      } catch {
        return undefined;
      }
    } else return undefined;
  }
  return aliases;
}

export function importResolutionEvidence(runtime: unknown): EnvironmentResolution[] {
  if (!runtime || typeof runtime !== "object" || !("importResolution" in runtime)) return [];
  const evidence = runtime.importResolution;
  if (!evidence || typeof evidence !== "object") return [];
  // `typeof === "object"` narrows to `object`, which has no keys to read.
  const { root, environments, aliases } = evidence as Record<string, unknown>;
  if (typeof root !== "string" || !environments || typeof environments !== "object") return [];
  const importAliases = readImportAliases(aliases);
  return Object.values(environments).flatMap((environment) => {
    if (!environment || typeof environment !== "object") return [];
    // `typeof === "object"` narrows to `object`, which has no keys to read.
    const { consumer, extensions } = environment as Record<string, unknown>;
    if (consumer !== "client" && consumer !== "server") return [];
    if (!Array.isArray(extensions) || !extensions.every((ext) => typeof ext === "string"))
      return [];
    return [{ root, runtime: setupRuntimes[consumer], extensions, aliases: importAliases }];
  });
}

export const VITE_EXTENSIONS = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"];

export const NUXT_EXTENSIONS = [
  ".mjs",
  ".js",
  ".cjs",
  ".mts",
  ".ts",
  ".cts",
  ".tsx",
  ".jsx",
  ".vue",
  ".json",
];

export const COMPANION_SUFFIX = /^\.(?:(?:test|spec)\.[cm]?[jt]sx?|d\.[cm]?ts)$/;

export function configCompanionExtensions(ctx: RuleContext, root: string, nuxt?: NuxtProjectInfo) {
  const suffixes = new Set<string>();
  const roots = nuxt ? [root, ...nuxt.layers.map((layer) => resolve(root, layer.root))] : [root];
  for (const directory of new Set(roots)) {
    for (const name of nuxt ? ["nuxt", "vite"] : ["vite"]) {
      for (const extension of ["ts", "mts", "js", "mjs", "cts", "cjs"]) {
        const file = resolve(directory, `${name}.config.${extension}`);
        if (!ctx.fs.stat(file)?.isFile()) continue;
        const text = ctx.fs.readText(file);
        const body = text ? parseScriptResult(file, text).ast?.body : undefined;
        const exported = body?.find((node) => isNodeOf(node, "ExportDefaultDeclaration"));
        let config: Node | undefined = unwrapExpression(exported?.declaration, TYPE_AND_PARENS);
        if (
          config?.type === "CallExpression" &&
          config.callee.type === "Identifier" &&
          config.callee.name === (name === "nuxt" ? "defineNuxtConfig" : "defineConfig")
        )
          config = unwrapExpression(config.arguments.at(0), TYPE_AND_PARENS);
        if (name === "nuxt" && configOption(config, "extends") !== undefined) return null;
        const vite = name === "nuxt" ? configOption(config, "vite") : config;
        if (vite === undefined && name === "nuxt") continue;
        if (configOption(vite, "environments") !== undefined) return null;
        const resolver = configOption(vite, "resolve");
        if (resolver === undefined) continue;
        const order = configOption(resolver, "extensions");
        if (order === undefined) continue;
        if (order?.type !== "ArrayExpression") return null;
        for (const item of order.elements) {
          const suffix = staticString(item, TYPE_AND_PARENS);
          if (suffix === undefined) return null;
          suffixes.add(suffix);
        }
      }
    }
  }
  return suffixes;
}

/** The option's value; `undefined` when it is absent, `null` when it cannot be read statically. */
function configOption(node: Node | null | undefined, name: string): Expression | null | undefined {
  const object = unwrapExpression(node, TYPE_AND_PARENS);
  if (object?.type !== "ObjectExpression") return null;
  for (const property of [...object.properties].reverse()) {
    if (property.type !== "Property") return null;
    const key =
      !property.computed && property.key.type === "Identifier"
        ? property.key.name
        : staticString(property.key, TYPE_AND_PARENS);
    if (key === undefined) return null;
    if (key === name) return unwrapExpression(property.value, TYPE_AND_PARENS);
  }
  return undefined;
}
