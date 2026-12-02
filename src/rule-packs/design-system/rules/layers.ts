import { dirname, join, resolve } from "pathe";
import type { RuleContext } from "../../../core/index.js";
import { readExportedNuxtOption } from "../../../core/internal/runtime-graph.js";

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

/** Undefined when the app extends only local layers, which @shadcn/lint already reads. */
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
    const { entries } = nuxtExtends(ctx, root);
    if (entries.every((entry) => localLayer.test(entry))) continue;
    const roots = [`${root}/`];
    for (const entry of entries)
      if (localLayer.test(entry))
        roots.push(`${resolve(root, entry.replace(/^(?:~~|@@)\//, ""))}/`);
    found.push({ roots, layers: readPackageLayers(ctx, root, entries) });
  }
  apps.set(ctx.project, found);
  return found;
}

function readPackageLayers(ctx: RuleContext, root: string, entries: string[]): PackageLayers {
  const unread: string[] = [];
  const classes = new Set<string>();
  const colors = new Set<string>();
  const seen = new Set<string>();
  const visit = (from: string, entry: string) => {
    const dir = localLayer.test(entry) ? resolve(from, entry) : packageDir(ctx, from, entry);
    if (!dir) {
      unread.push(entry);
      return;
    }
    if (seen.has(dir)) return;
    seen.add(dir);
    readStylesheets(ctx, dir, classes, colors);
    const config = nuxtExtends(ctx, dir);
    if (config.unreadable) unread.push(`${entry} (its extends)`);
    for (const next of config.entries) visit(dir, next);
  };
  for (const entry of entries) if (!localLayer.test(entry)) visit(root, entry);
  return {
    unread,
    declares(className) {
      const base = className
        .split(":")
        .pop()!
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
function nuxtExtends(ctx: RuleContext, dir: string): { entries: string[]; unreadable: boolean } {
  for (const ext of configExtensions) {
    const file = join(dir, `nuxt.config.${ext}`);
    const text = ctx.fs.readText(file);
    if (text === undefined) continue;
    const value = readExportedNuxtOption(file, text, "extends");
    const items = value?.type === "ArrayExpression" ? value.elements : value ? [value] : [];
    const entries: string[] = [];
    let unreadable = value === null;
    for (const item of items) {
      const layer = item?.type === "ArrayExpression" ? item.elements?.[0] : item;
      if (layer?.type === "Literal" && typeof layer.value === "string") entries.push(layer.value);
      else if (layer?.type === "TemplateLiteral" && !layer.expressions?.length)
        entries.push(layer.quasis[0].value.cooked);
      else unreadable = true;
    }
    return { entries, unreadable };
  }
  return { entries: [], unreadable: false };
}
