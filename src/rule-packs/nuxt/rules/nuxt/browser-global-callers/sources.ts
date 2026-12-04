import type { Program } from "oxc-parser";
import { isNodeOf, setParent, walk, type Node } from "../../../../../core/ast.js";
import { dirname, join, resolve } from "pathe";
import type { RuleContext, NuxtProjectInfo, TemplateRootNode } from "../../../../../core/index.js";
// oxlint-disable-next-line no-restricted-imports -- callers must respect the authored source exclusions.
import { DEFAULT_EXCLUDE } from "../../../../../core/internal/source-inventory.js";
import { loadVueCompilerSfc } from "../../../../../core/internal/lazy-parsers.js";
import { parseVueScripts } from "../../../../../core/internal/sfc.js";
import {
  SFC_TEMPLATE_PARSE_OPTIONS,
  templateAstFromDescriptor,
} from "../../../../../core/internal/template.js";
import { parseScript } from "../../../../../core/internal/script.js";
import { aliasLayers, NUXT_CONFIG_FILES } from "../app-source-directory.js";

const SOURCE_GLOB = "**/*.{vue,ts,tsx,mts,cts,js,jsx,mjs,cjs}";

const SOURCE_EXCLUDE = [...DEFAULT_EXCLUDE, "**/*.config.*", "**/{scripts,build}/**"];

export const AUTO_IMPORTED_PATH =
  /(?:^|\/)(?:utils|composables)\/(?:[^/]+|[^/]+\/index)\.[cm]?[jt]sx?$/;

export const MAX_DEPTH = 4;

export interface Source {
  file: string;
  text: string;
  program: Program;
  template: TemplateRootNode | null;
  isModule: boolean;
  setupRange?: readonly [number, number];
}

/** Where a function runs or escapes: a call, an argument, a template render call, or a binding. */
export type Use = ScriptUse | RenderedUse;

interface ScriptUse {
  source: Source;
  node: Node;
  callee: string;
  rendered?: undefined;
  passed?: boolean;
}

/** A call the template renders. `node` is the element's range when no script node holds it. */
interface RenderedUse {
  source: Source;
  node: Node | TemplateSpan;
  callee: string;
  rendered: true;
  passed?: undefined;
}

/** Source offsets of a template element, which is not an oxc node. */
export interface TemplateSpan {
  start: number;
  end: number;
}

/** A name in scope whose value holds the traced function at `path`: `[]` is the function itself. */
export interface Root {
  name: string;
  path: string[];
}

/** Shared across one trace, so following consumers terminates. */
export interface Trace {
  ctx: RuleContext;
  seen: Set<string>;
  hops: number;
  registrationReferences?: Set<Node>;
  positive?: boolean;
}

export interface Owner {
  name: string;
  target?: Node;
  /** Names other modules import it by, `default` included. */
  exports: string[];
  exportPaths?: { name: string; paths: string[][] };
  registrationReferences?: Set<Node>;
}

/** The file the rule runs on, or `null` when it has no script. */
export function fileSource(ctx: RuleContext): Source | null {
  const program = ctx.file.scriptAst;
  if (!isNodeOf(program, "Program")) return null;
  return {
    file: ctx.file.path,
    text: ctx.file.text,
    program,
    template: ctx.file.templateAst ?? null,
    isModule: !ctx.file.isVueSfc,
  };
}

export function sameSource(ctx: RuleContext, left: string, right: string) {
  return (
    withoutExtension(resolve(ctx.project.root, left)) ===
    withoutExtension(resolve(ctx.project.root, right))
  );
}

export function moduleName(file: string): string {
  const name = file.replace(/^.*\//, "").replace(/\.[^.]+$/, "");
  return name === "index" ? dirname(file).replace(/^.*\//, "") : name;
}

export function readSource(ctx: RuleContext, file: string) {
  const text = ctx.fs.readText(file);
  return text ? parsedSource(ctx, file, text) : null;
}

export function vueFiles(ctx: RuleContext, file: string): string[] {
  return sourceFiles(ctx, sourceRoot(ctx, file)).filter((candidate) => candidate.endsWith(".vue"));
}

export function sourcesMentioning(ctx: RuleContext, file: string, pattern: RegExp): Source[] {
  return sourceFiles(ctx, sourceRoot(ctx, file)).flatMap((candidate) => {
    const text = ctx.fs.readText(candidate);
    if (!text || !pattern.test(text)) return [];
    const source = parsedSource(ctx, candidate, text);
    return source ? [source] : [];
  });
}

export function withoutExtension(path: string) {
  return path.replace(/\.(?:[cm]?[jt]sx?|vue)$/, "");
}

/**
 * Where callers of `file` live: the nearest Nuxt app or package around it. Doctor resolves relative
 * imports, Nuxt aliases, and auto-imports, which all stay inside one app or package.
 */
export function sourceRoot(ctx: RuleContext, file: string): string {
  const projectRoot = resolve(ctx.project.root);
  let dir = dirname(resolve(projectRoot, file));
  while (dir.startsWith(projectRoot) && dir !== projectRoot) {
    if ([...NUXT_CONFIG_FILES, "package.json"].some((name) => ctx.fs.exists(join(dir, name))))
      return dir;
    dir = dirname(dir);
  }
  return projectRoot;
}

export function callerNuxt(ctx: RuleContext, file: string) {
  if (file === ctx.file.path) return ctx.project.nuxt;
  const root = sourceRoot(ctx, file);
  const active = ctx.project.nuxt;
  if (belongsToRegisteredLayer(ctx, file, root, active)) return active;
  const workspaces = ctx.project.workspaceNuxt ?? [];
  const workspace = workspaces.find((entry) => resolve(ctx.project.root, entry.root) === root);
  return (
    workspace?.nuxt ??
    workspaces.find(({ nuxt }) => belongsToRegisteredLayer(ctx, file, root, nuxt))?.nuxt ??
    (root === sourceRoot(ctx, ctx.file.path) ? active : undefined)
  );
}

export function registeredLayerRoots(ctx: RuleContext, nuxt?: NuxtProjectInfo): string[] {
  if (!nuxt) return [];
  return [
    ...new Set(
      [...nuxt.layers, ...aliasLayers(ctx, nuxt)].map(({ root }) =>
        resolve(ctx.project.root, root),
      ),
    ),
  ];
}

function belongsToRegisteredLayer(
  ctx: RuleContext,
  file: string,
  sourceRoot: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const path = resolve(ctx.project.root, file);
  return registeredLayerRoots(ctx, nuxt).some(
    (layer) =>
      (layer === sourceRoot || layer.startsWith(`${sourceRoot}/`)) && path.startsWith(`${layer}/`),
  );
}

export function sourceFiles(ctx: RuleContext, root: string): string[] {
  const key = `nuxt:browser-global-callers:files:${root}`;
  let files = ctx.cache.get<string[]>(key);
  if (!files) {
    files = ctx.fs.glob(SOURCE_GLOB, { cwd: root, exclude: SOURCE_EXCLUDE }).sort();
    ctx.cache.set(key, files);
  }
  return files;
}

export function parsedSource(ctx: RuleContext, file: string, text: string): Source | null {
  const key = `nuxt:browser-global-callers:source:${file}`;
  const cached = ctx.cache.get<Source | null>(key);
  if (cached !== undefined) return cached;
  const source = file.endsWith(".vue") ? parsedSfc(file, text) : parsedModule(file, text);
  ctx.cache.set(key, source);
  return source;
}

function parsedModule(file: string, text: string): Source | null {
  const program = parseScript(file, text);
  return isNodeOf(program, "Program")
    ? { file, text, program: withParents(program), template: null, isModule: true }
    : null;
}

function parsedSfc(file: string, text: string): Source | null {
  const { descriptor, errors } = loadVueCompilerSfc().parse(text, {
    filename: file,
    sourceMap: false,
    templateParseOptions: SFC_TEMPLATE_PARSE_OPTIONS,
  });
  if (errors.length) return null;
  const program = parseVueScripts(file, descriptor, text);
  const template = templateAstFromDescriptor(descriptor);
  if (!program && !template) return null;
  return {
    file,
    text,
    program: withParents(
      program ?? {
        type: "Program",
        body: [],
        sourceType: "module",
        hashbang: null,
        start: 0,
        end: 0,
      },
    ),
    template,
    isModule: false,
    setupRange: descriptor.scriptSetup
      ? [descriptor.scriptSetup.loc.start.offset, descriptor.scriptSetup.loc.end.offset]
      : undefined,
  };
}

function withParents(program: Program): Program {
  walk(program, (node, parent) => {
    if (parent) setParent(node, parent);
  });
  return program;
}
