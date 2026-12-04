import {
  type Node,
  propertyIdentifier,
  propertyName,
  unwrapExpression,
} from "../../../../../core/ast.js";
import { dirname, isAbsolute, resolve } from "pathe";
import picomatch from "picomatch";
import type { ImportGraph, NuxtProjectInfo, RuleContext } from "../../../../../core/index.js";
import { loadVueCompilerSfc } from "../../../../../core/internal/lazy-parsers.js";
import { appAliases } from "../../../../../core/internal/nuxt-import-paths.js";
import { parseScriptResult } from "../../../../../core/internal/script.js";
import { parseVueScriptsResult } from "../../../../../core/internal/sfc.js";
import { SFC_TEMPLATE_PARSE_OPTIONS } from "../../../../../core/internal/template.js";
import { children, isImportMeta, RESOURCE_WRAPPERS } from "./state.js";

export async function isNuxtClientComponent(ctx: RuleContext): Promise<boolean> {
  const nuxt = ctx.project.nuxt;
  if (
    ctx.project.framework !== "nuxt" ||
    !nuxt?.manifest?.isCurrent ||
    nuxt.ssr === false ||
    !ctx.file.path.endsWith(".client.vue")
  )
    return false;
  const entries = [...nuxt.components.values()].filter(
    (entry) => resolve(ctx.project.root, entry.file) === ctx.file.path,
  );
  if (!entries.length || entries.some((entry) => entry.mode !== "client")) return false;
  const graph = await ctx.inventory.importGraph();
  return (
    graph.files.includes(ctx.file.path) &&
    !graph
      .importersOf(ctx.file.path)
      .some((edge) => !edge.typeOnly && edge.specifier !== "#components") &&
    !globImportsFor(ctx, graph, nuxt).some((matches) => matches(ctx.file.path))
  );
}

const globImportsByGraph = new WeakMap<ImportGraph, Array<(path: string) => boolean>>();

function globImportsFor(ctx: RuleContext, graph: ImportGraph, nuxt: NuxtProjectInfo) {
  const cached = globImportsByGraph.get(graph);
  if (cached) return cached;
  const matchers: Array<(path: string) => boolean> = [];
  for (const file of graph.files) {
    const text = ctx.fs.readText(file);
    if (text == null) {
      matchers.push(() => true);
      break;
    }
    if (!text.includes("import.meta.glob")) continue;
    const script = file.endsWith(".vue")
      ? parseGlobImporterSfc(file, text)
      : parseScriptResult(file, text);
    if (script.incomplete) matchers.push(() => true);
    if (script.ast)
      collectGlobImports(script.ast, globPathResolver(ctx.project.root, nuxt, file), matchers);
  }
  globImportsByGraph.set(graph, matchers);
  return matchers;
}

function parseGlobImporterSfc(file: string, text: string) {
  const { descriptor, errors } = loadVueCompilerSfc().parse(text, {
    filename: file,
    sourceMap: false,
    templateParseOptions: SFC_TEMPLATE_PARSE_OPTIONS,
  });
  const script = parseVueScriptsResult(file, descriptor, text);
  return { ast: script.ast, incomplete: errors.length > 0 || script.incomplete };
}

function globPathResolver(root: string, nuxt: NuxtProjectInfo, file: string) {
  const aliases = new Map(appAliases(nuxt));
  const layer =
    nuxt.localLayerAliases === false
      ? undefined
      : nuxt.layers
          .filter((entry) => entry.srcDir && file.startsWith(`${resolve(root, entry.srcDir)}/`))
          .sort((left, right) => (right.srcDir?.length ?? 0) - (left.srcDir?.length ?? 0))[0];
  if (layer && layer !== nuxt.layers[0]) {
    for (const [alias, dir] of [
      ["~", layer.srcDir],
      ["@", layer.srcDir],
      ["~~", layer.root],
      ["@@", layer.root],
    ] as const) {
      aliases.set(alias, layer.aliases?.[alias] ?? (dir && resolve(root, dir)));
    }
  }
  return (glob: string): { base: string; pattern: string } | undefined => {
    const relativePrefix = /^(?:\.\.?\/)+/.exec(glob)?.[0];
    if (relativePrefix)
      return {
        base: resolve(dirname(file), relativePrefix),
        pattern: glob.slice(relativePrefix.length),
      };
    if (glob.startsWith("/")) return { base: root, pattern: glob.slice(1) };
    for (const [alias, target] of aliases) {
      if (!glob.startsWith(`${alias}/`)) continue;
      if (target && isAbsolute(target))
        return { base: target, pattern: glob.slice(alias.length + 1) };
      break;
    }
  };
}

function resolvedGlobMatcher(base: string, pattern: string) {
  if (!/^[\w./*?{},-]+$/.test(pattern)) return;
  const segments = pattern.split("/");
  const wildcard = segments.findIndex((segment) => /[*?{]/.test(segment));
  const prefix = wildcard === -1 ? segments.slice(0, -1) : segments.slice(0, wildcard);
  const suffix = segments.slice(prefix.length);
  if (suffix.some((segment) => !segment || segment === "." || segment === "..")) return;

  const directory = `${resolve(base, ...prefix).replace(/\/$/, "")}/`;
  const matches = picomatch(suffix.join("/"), { dot: true });
  return (path: string) => path.startsWith(directory) && matches(path.slice(directory.length));
}

function collectGlobImports(
  node: Node,
  resolveGlob: ReturnType<typeof globPathResolver>,
  matchers: Array<(path: string) => boolean>,
) {
  const callee =
    node.type === "CallExpression" ? unwrapExpression(node.callee, RESOURCE_WRAPPERS) : undefined;
  if (
    node.type === "CallExpression" &&
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    propertyIdentifier(callee) === "glob" &&
    isImportMeta(callee.object)
  ) {
    const arg = node.arguments.at(0);
    const options = node.arguments.at(1);
    const patterns: Array<Node | null | undefined> =
      arg?.type === "ArrayExpression" ? arg.elements : [arg];
    const unknownResolution =
      !!options &&
      (options.type !== "ObjectExpression" ||
        options.properties.some(
          (prop) =>
            prop.type === "SpreadElement" ||
            propertyName(prop) === "base" ||
            (propertyName(prop) === "caseSensitive" &&
              (prop.value.type !== "Literal" || prop.value.value !== true)) ||
            prop.computed,
        ));
    const includes: Array<(path: string) => boolean> = [];
    const excludes: Array<(path: string) => boolean> = [];
    let unknownInclude = false;
    for (const patternNode of patterns) {
      const pattern =
        patternNode?.type === "TemplateLiteral" && !patternNode.expressions.length
          ? patternNode.quasis.at(0)?.value.raw
          : patternNode?.type === "Literal"
            ? patternNode.value
            : undefined;
      if (typeof pattern !== "string") {
        if (patternNode) unknownInclude = true;
        continue;
      }
      const excluded = pattern.startsWith("!");
      const glob = excluded ? pattern.slice(1) : pattern;
      const resolved = unknownResolution ? undefined : resolveGlob(glob);
      const match = resolved && resolvedGlobMatcher(resolved.base, resolved.pattern);
      if (!match) {
        if (!excluded) unknownInclude = true;
        continue;
      }
      (excluded ? excludes : includes).push(match);
    }
    if (unknownInclude) matchers.push(() => true);
    else if (includes.length)
      matchers.push(
        (path) => includes.some((match) => match(path)) && !excludes.some((match) => match(path)),
      );
  }
  for (const child of children(node)) collectGlobImports(child, resolveGlob, matchers);
}
