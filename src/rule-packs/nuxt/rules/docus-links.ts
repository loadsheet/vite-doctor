import { propertyName } from "../../../core/ast.js";
import { defu } from "defu";
import { fromMarkdown } from "mdast-util-from-markdown";
import { pathToRegexp } from "path-to-regexp";
import { join, relative } from "pathe";
import { createRouter, toRouteMatcher } from "radix3";
import type { Expression, ObjectExpression } from "oxc-parser";
import type { ProjectInfo, RuleFileSystem } from "../../../core/index.js";
import { analyzeScript, scopeDialect } from "../../../core/internal/script-scope.js";
import {
  exportedConfigObject,
  objectExpression,
  topLevelBindings,
} from "./nuxt/nuxt-config-ast.js";

export function collectMarkdownFiles(fs: RuleFileSystem, root: string): string[] {
  return (fs.readDirRecursive(root) ?? [])
    .filter((name) => /\.(md|mdc)$/.test(name) && fs.stat(join(root, name))?.isFile())
    .map((name) => join(root, name))
    .sort();
}

export function contentFileToRoute(root: string, file: string): string {
  const segments = relative(root, file)
    .replace(/\.(md|mdc)$/, "")
    .split("/")
    .map((segment) => segment.replace(/^\d+\./, ""))
    .filter((segment) => segment !== "index");
  return normalizeRoute(`/${segments.join("/")}`) ?? "/";
}

export function normalizeRoute(value: string): string | null {
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/api/")) return null;
  const [path] = value.split(/[?#]/, 1);
  if (!path || path.includes(":")) return null;
  return path.replace(/\/+$/, "") || "/";
}

type Span = { start: number; end: number };
type FoundLink = Span & { value: string };
type MarkdownNode = {
  type: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  url?: string;
  identifier?: string;
};

export function findInternalLinks(text: string): FoundLink[] {
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n(?:[^\r\n]*\r?\n)*?---[ \t]*(?:\r?\n|$)/.exec(text);
  const bodyOffset = frontmatter?.[0].length ?? 0;
  text = text.slice(bodyOffset);
  const tree = fromMarkdown(text);
  const definitions = new Map<string, string>();
  const references: Array<Span & { identifier: string }> = [];
  const links: FoundLink[] = [];
  const excluded: Span[] = [];
  function visit(node: MarkdownNode) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      switch (node.type) {
        case "definition":
          if (node.identifier && node.url !== undefined && !definitions.has(node.identifier))
            definitions.set(node.identifier, node.url);
          break;
        case "link":
          if (node.url?.startsWith("/")) links.push({ value: node.url, start, end });
          break;
        case "linkReference":
          if (node.identifier) references.push({ identifier: node.identifier, start, end });
          break;
      }
      if (
        [
          "code",
          "inlineCode",
          "image",
          "imageReference",
          "link",
          "linkReference",
          "definition",
        ].includes(node.type)
      ) {
        excluded.push({ start, end });
        return;
      }
    }
    node.children?.forEach(visit);
  }
  visit(tree);
  for (const { identifier, start, end } of references) {
    const value = definitions.get(identifier);
    if (value?.startsWith("/")) links.push({ value, start, end });
  }
  const prose: string[] = [];
  let offset = 0;
  for (const { start, end } of excluded) {
    prose.push(text.slice(offset, start), " ".repeat(end - start));
    offset = end;
  }
  const source = prose.join("") + text.slice(offset);
  for (const pattern of [/\bto:\s*(["']?)(\/[^"'\s}\]]*)\1/g, /\bto=(["'])(\/[^"']+)\1/g]) {
    for (const match of source.matchAll(pattern)) {
      const value = match[2];
      if (!value) continue;
      const start = match.index + match[0].indexOf(value);
      links.push({ value, start, end: start + value.length });
    }
  }
  return links
    .sort((left, right) => left.start - right.start)
    .map(({ value, start, end }) => ({ value, start: start + bodyOffset, end: end + bodyOffset }));
}

export function otherRouteOwners(fs: RuleFileSystem, project: ProjectInfo) {
  const { root, nuxt } = project;
  const manifest = nuxt?.manifest?.isCurrent ? nuxt.manifest : undefined;
  const rules =
    (manifest?.inlineRouteRules && !manifest.routeRulePagesCurrent
      ? undefined
      : manifest?.resolvedRouteRules) ??
    staticRouteRules(fs, root, manifest ? nuxt?.routeRules : undefined);
  if (!rules) return null;
  const routeRules = toRouteMatcher(createRouter({ routes: rules }));
  const pages = pagePatterns(fs, root, manifest);
  const resolvedHandlers = manifest?.resolvedServerHandlers;
  const getHandlers = (resolvedHandlers ?? manifest?.serverHandlers ?? []).flatMap(
    ({ route, method, middleware }) =>
      route && !middleware && (!method || method.toLowerCase() === "get") ? [route] : [],
  );
  if (!resolvedHandlers) getHandlers.push(...nitroRoutePatterns(fs, root));
  const serverRoutes = toRouteMatcher(
    createRouter({
      routes: Object.fromEntries(getHandlers.map((path) => [path, { get: true }])),
    }),
  );
  const publicDir = join(root, "public");
  return (route: string) => {
    const last = route.slice(route.lastIndexOf("/") + 1);
    if (/\.(?!html$)[^.]+$/.test(last)) return true;
    const file = join(publicDir, decodePath(route));
    if (file.startsWith(`${publicDir}/`) && fs.stat(file)?.isFile()) return true;
    // radix3 drops the route data type in `toRouteMatcher`; only `redirect` and `proxy` are read.
    const rule = defu({}, ...routeRules.matchAll(route).reverse()) as RouteRule;
    return (
      Boolean(rule.redirect || rule.proxy) ||
      pages.some((pattern) => pattern.test(route)) ||
      serverRoutes.matchAll(route).length > 0
    );
  };
}

function decodePath(path: string) {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

function pagePatterns(
  fs: RuleFileSystem,
  root: string,
  manifest: NonNullable<ProjectInfo["nuxt"]>["manifest"],
) {
  const resolved =
    manifest?.resolvedApp?.inputs?.pages && !manifest.resolvedAppCurrent?.pages
      ? undefined
      : (manifest?.routes ??
        (manifest?.pages?.length || manifest?.resolvedApp?.pagesResolved
          ? manifest.pages?.map(({ fullPath, path }) => ({
              path: fullPath ?? path,
              alias: undefined,
            }))
          : undefined));
  const paths = resolved
    ? resolved.flatMap(({ path, alias }) => [path, ...(Array.isArray(alias) ? alias : [alias])])
    : ["app/pages", "pages"].flatMap((dir) =>
        routeFiles(fs, join(root, dir), /\.(vue|[cm]?[jt]sx?)$/).map(filePagePath),
      );
  return paths.flatMap((path) => {
    if (typeof path !== "string" || !path.startsWith("/") || /^\/:\w+\(\.\*\)[*+?]?\/?$/.test(path))
      return [];
    try {
      const pattern = path.replace(/\\.|(:\w+)\(\)/g, (token, parameter) =>
        parameter ? `${parameter}([^/]+?)` : token,
      );
      return [pathToRegexp(pattern, [], { delimiter: "/" })];
    } catch {
      return [];
    }
  });
}

function filePagePath(file: string) {
  let parameter = 0;
  return `/${file
    .replace(/(?:^|\/)index$/, "")
    .split("/")
    .map((segment) =>
      segment.replace(
        /\[\[(\w+)\]\]|\[\.\.\.(\w*)\]|\[(\w+)\]|[\\:*+?(){}]/g,
        (token, optional, catchAll, required) => {
          if (optional || required) return `:param${parameter++}([^/]+)${optional ? "?" : ""}`;
          if (catchAll !== undefined) return `:param${parameter++}(.*)*`;
          return `\\${token}`;
        },
      ),
    )
    .join("/")}`;
}

function nitroRoutePatterns(fs: RuleFileSystem, root: string) {
  return routeFiles(fs, join(root, "server/routes"), /\.[cm]?[jt]sx?$/).flatMap((file) => {
    const suffix =
      /(?:\.(connect|delete|get|head|options|patch|post|put|trace))?(?:\.(dev|prod|prerender))?$/.exec(
        file,
      );
    if (suffix?.[1] && suffix[1] !== "get") return [];
    return [
      `/${file.slice(0, suffix?.index).replace(/(?:^|\/)index$/, "")}`
        .replace(/\[\.\.\.(\w*)\]/g, (_, name) => (name ? `**:${name}` : "**"))
        .replace(/\[([^/\]]+)\]/g, ":$1"),
    ];
  });
}

function routeFiles(fs: RuleFileSystem, directory: string, extension: RegExp) {
  return (fs.readDirRecursive(directory) ?? []).flatMap((file) =>
    extension.test(file) && fs.stat(join(directory, file))?.isFile()
      ? [file.replace(extension, "").replace(/\([^/]+\)\//g, "")]
      : [],
  );
}

type RouteRule = { redirect?: unknown; proxy?: unknown };
type RouteRules = Record<string, RouteRule>;
const configFiles = ["ts", "mts", "cts", "js", "mjs", "cjs"].map((ext) => `nuxt.config.${ext}`);

function staticRouteRules(
  fs: RuleFileSystem,
  root: string,
  known: Record<string, unknown> | undefined,
): RouteRules | null {
  // Nuxt route rules are objects; only `redirect` and `proxy` are read.
  const knownRules = known as RouteRules | undefined;
  const files = configFiles.map((name) => join(root, name)).filter((file) => fs.exists(file));
  if (!files.length) return knownRules ?? {};
  if (files.length !== 1) return null;
  const file = files[0];
  const text = fs.readText(file);
  const scope = text !== undefined ? analyzeScript(text, scopeDialect(file)) : undefined;
  if (!scope) return null;
  const bindings = topLevelBindings(scope.ast);
  const config = properties(exportedConfigObject(scope.ast, bindings));
  if (!config) return null;
  const nitro = config.has("nitro")
    ? properties(objectExpression(config.get("nitro"), bindings))
    : new Map<string, Expression>();
  if (!nitro) return null;
  function readRules(options: Map<string, Expression>): RouteRules | null {
    if (!options.has("routeRules")) return {};
    const rules = properties(objectExpression(options.get("routeRules"), bindings));
    if (!rules) return null;
    return Object.fromEntries(
      [...rules].map(([pattern, node]) => {
        const rule = properties(objectExpression(node, bindings));
        return [
          pattern,
          rule
            ? Object.fromEntries(
                ["redirect", "proxy"]
                  .filter((key) => rule.has(key))
                  .map((key) => {
                    const value = rule.get(key);
                    return [key, value?.type === "Literal" ? Boolean(value.value) : true];
                  }),
              )
            : { redirect: true },
        ];
      }),
    );
  }
  const appRules = knownRules ?? readRules(config);
  const nitroRules = readRules(nitro);
  return appRules && nitroRules ? defu<RouteRules, [RouteRules]>(nitroRules, appRules) : null;
}

function properties(object: ObjectExpression | null): Map<string, Expression> | null {
  if (!object) return null;
  const entries = new Map<string, Expression>();
  for (const property of object.properties) {
    if (property.type !== "Property") return null;
    const name = propertyName(property);
    if (name === undefined) return null;
    entries.set(name, property.value);
  }
  return entries;
}
