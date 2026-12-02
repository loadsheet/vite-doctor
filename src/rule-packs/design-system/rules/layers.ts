import { dirname, join, resolve } from "pathe";
import type { RuleContext } from "../../../core/index.js";
import { readExportedNuxtOption } from "../../../core/internal/runtime-graph.js";
import { baseUtility } from "./tailwind.js";

/** What the package layers a Nuxt app extends declare, as far as Doctor could read them. */
export interface PackageLayers {
  /** Whether a stylesheet of a read layer declares `className` for its utility prefix. */
  declares(className: string): boolean;
  /** Package layers, or `extends` entries of read layers, that Doctor could not read. */
  unread: string[];
}

const localLayer = /^(?:\.{1,2}(?:\/|$)|\/|~~?\/|@@?\/)/;
const configExtensions = ["ts", "js", "mjs", "mts", "cjs", "cts"];
const colorPrefix =
  /^(?:bg|text|border(?:-[xytrblse])?|ring-offset|ring|inset-ring|inset-shadow|shadow|divide|outline|decoration|accent|caret|fill|stroke|from|via|to|placeholder)-(.+)$/;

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
  const visit = (dir: string, name: string | undefined, inPackage: boolean) => {
    const visited = inPackage ? packageLayers : projectLayers;
    if (visited.has(dir)) return;
    visited.add(dir);
    if (inPackage) readStylesheets(ctx, dir, classes, colors);
    else if (dir !== root) roots.push(`${dir}/`);
    const config = nuxtExtends(ctx, dir, inPackage);
    if (config.unreadable) unread.push(`${name ?? config.file} (its extends)`);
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
  if (!packageLayers.size && !unread.length) return undefined;
  return {
    unread,
    declares(className) {
      const base = baseUtility(className)
        .replace(/^!|!$/g, "")
        .replace(/\/[\w.%[\]]+$/, "");
      if (classes.has(base)) return true;
      const color = colorPrefix.exec(base)?.[1];
      return color !== undefined && colors.has(color);
    },
  };
}

/** Every color utility accepts a `--color-*` token, but only `text-` accepts a `--text-*` size. */
function readStylesheets(ctx: RuleContext, dir: string, classes: Set<string>, colors: Set<string>) {
  const files = ctx.fs.glob("**/*.css", { cwd: dir, exclude: ["**/node_modules/**"] });
  for (const file of files) {
    const css = (ctx.fs.readText(file) ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [, name] of css.matchAll(/@utility\s+([\w-]+)/g)) classes.add(name!);
    for (const [, name] of css.matchAll(/(?<![\w-])--color-([\w-]+)\s*:/g)) colors.add(name!);
    for (const [, name] of css.matchAll(/(?<![\w-])--text-([\w-]+)\s*:/g))
      if (!name!.includes("--")) classes.add(`text-${name}`);
    const selectors = css.replace(/\{[^{}]*\}/g, "{}");
    for (const [, name] of selectors.matchAll(/\.(-?[a-z_][\w-]*)/gi)) classes.add(name!);
  }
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
function nuxtExtends(
  ctx: RuleContext,
  dir: string,
  inPackage: boolean,
): { entries: string[]; unreadable: boolean; file?: string } {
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
    return { entries, unreadable, file };
  }
  return { entries: [], unreadable: false };
}
