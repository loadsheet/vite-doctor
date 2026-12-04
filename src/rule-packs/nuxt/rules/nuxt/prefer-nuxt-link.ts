import mime from "mime";
import {
  literalValueOf,
  propertyName,
  unwrapExpression,
  TYPE_AND_PARENS,
} from "../../../../core/ast.js";
import { join, resolve } from "pathe";
import { createRouter } from "radix3";
import type {
  RuleContext,
  TemplateAttributeNode,
  TemplateElementNode,
} from "../../../../core/index.js";
import { findTemplateAttribute } from "../../../../core/rule-authoring.js";
import { resolvedRouteRulesForPath } from "../../../../core/internal/route-rules.js";
import { parseScript } from "../../../../core/internal/script.js";
import { createRule, isNuxtRoutedAppFile } from "./shared.js";
import { nuxtAppSources, nuxtInventoryRoot } from "./file-classification.js";
import { exportedConfigObject, objectExpression, topLevelBindings } from "./nuxt-config-ast.js";
import { isScannedNuxtFile } from "./page-structure.js";
import { diagnostics } from "../../diagnostics.js";

const RULE_ID = "nuxt/routing/prefer-nuxtlink";
const LINK_ORIGIN = "https://doctor.invalid";
const ROUTE_FILE = /\.[cm]?[jt]sx?$/;
const ENV_SUFFIX = /\.(?:dev|prod|prerender)$/;
const METHOD_SUFFIX = /\.(get|post|put|patch|delete|head|options|connect|trace)$/;

export const preferNuxtLink = createRule({
  meta: {
    id: "nuxt/routing/prefer-nuxtlink",
    title: "Use NuxtLink for internal navigation",
    cacheScope: "none",
    category: "routing",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "safe",
    docsUrl: "https://nuxt.com/docs/4.x/api/components/nuxt-link#nuxtlink",
    requires: { template: true, nuxt: true },
  },
  async create(ctx) {
    const routed = await isNuxtRoutedAppFile(ctx);
    const destinations = routed ? linkDestinations(ctx) : undefined;
    const sourcePath = destinations?.pageByFile.get(ctx.file.path);
    return {
      template: {
        element(node) {
          if (node.tag !== "a") return;
          if (findTemplateAttribute(node, "target") || findTemplateAttribute(node, "download"))
            return;

          const href = findTemplateAttribute(node, "href");
          const hrefValue = href?.value?.content;
          if (!href || hrefValue === undefined || !isInternalNavigationHref(hrefValue)) return;
          if (!destinations) return;
          const rootRelative = hrefValue.startsWith("/");
          const paths = rootRelative
            ? [linkPath(hrefValue, "/")]
            : sourcePath
              ? [
                  linkPath(hrefValue, sourcePath),
                  linkPath(hrefValue, `${sourcePath.replace(/\/$/, "")}/`),
                ]
              : [];
          if (paths.includes(null)) return;
          const routeRules = paths.map((path) =>
            path ? resolvedRouteRulesForPath(ctx.project, path) : undefined,
          );
          const knownPage =
            paths.length > 0 && paths.every((path) => path && destinations.pages.has(path));
          if (
            routeRules.some((rules) => rules?.proxy) ||
            paths.some(
              (path) =>
                path &&
                (destinations.handlers.lookup(path) ||
                  isPublicFile(ctx, destinations.publicDirs, path)),
            )
          )
            return;
          const extension = hrefValue.split(/[?#]/, 1)[0]?.match(/\.([^./]+)\/?$/)?.[1];
          if (!knownPage && extension && mime.getType(extension)) return;
          const path = paths[0];
          const safe =
            rootRelative &&
            path &&
            routeRules[0] !== undefined &&
            destinations.rewritablePages.has(path) &&
            hrefValue.split(/[?#]/, 1)[0] === path &&
            new URL(hrefValue, LINK_ORIGIN).href === `${LINK_ORIGIN}${hrefValue}`;

          ctx.report(
            diagnostics.NUXT0050({
              why: "Raw <a> tags skip NuxtLink routing behavior for internal navigation.",
              fix: "Use <NuxtLink> with a to prop for internal app links.",
            }),
            {
              ruleId: RULE_ID,
              severity: "warn",
              category: "routing",
              file: ctx.file.path,
              range: ctx.range(node),
              fix: safe ? staticNuxtLinkFix(ctx.file.text, node, href) : null,
            },
          );
        },
      },
    };
  },
});

function isInternalNavigationHref(value: string) {
  return (
    (value.startsWith("/") && !value.startsWith("//")) ||
    value.startsWith("./") ||
    value.startsWith("../")
  );
}

function linkPath(href: string, from: string) {
  try {
    const url = new URL(href, `${LINK_ORIGIN}${from}`);
    return url.origin === LINK_ORIGIN ? url.pathname.replace(/(.)\/$/, "$1") : null;
  } catch {
    return null;
  }
}

function isPublicFile(ctx: RuleContext, dirs: string[], path: string) {
  try {
    const parts = path.slice(1).split("/").map(decodeURIComponent);
    if (parts.some((part) => part === "." || part === ".." || /[/\\\0]/.test(part))) return false;
    return dirs.some((dir) => ctx.fs.stat(join(dir, ...parts))?.isFile());
  } catch {
    return false;
  }
}

type LinkDestinations = ReturnType<typeof collectDestinations>;

function linkDestinations(ctx: RuleContext) {
  const key = "nuxt:prefer-nuxtlink:destinations";
  const cached = ctx.cache.get<LinkDestinations>(key);
  if (cached) return cached;
  const destinations = collectDestinations(ctx);
  ctx.cache.set(key, destinations);
  return destinations;
}

function collectDestinations(ctx: RuleContext) {
  const pages = new Set<string>();
  const rewritablePages = new Set<string>();
  const pageByFile = new Map<string, string>();
  const handlers = createRouter<{ matched: true }>();
  const publicDirs: string[] = [];
  const nuxt = ctx.project.nuxt;
  const manifest = nuxt?.manifest;
  const primaryRoot = nuxtInventoryRoot(ctx);
  const resolvedHandlers = manifest?.isCurrent ? manifest.resolvedServerHandlers : undefined;
  const resolvedPages =
    manifest?.isCurrent && manifest.resolvedAppCurrent?.pages
      ? (manifest.routes ??
        (manifest.resolvedApp?.pagesResolved
          ? manifest.pages?.map((page) => ({ path: page.fullPath ?? page.path, file: page.file }))
          : undefined))
      : undefined;

  if (
    manifest?.isCurrent &&
    manifest.resolvedAppCurrent?.pages &&
    manifest.rootPageRouter &&
    resolvedHandlers
  ) {
    for (const route of manifest.routes ?? []) {
      if (route.file && route.redirect === undefined && !route.dynamic?.length) {
        rewritablePages.add(route.path);
      }
    }
  }

  const addPage = (path: string, file?: string) => {
    if (!path.startsWith("/") || /[:*]/.test(path)) return;
    const normalized = linkPath(path, "/");
    if (!normalized) return;
    pages.add(normalized);
    if (file) pageByFile.set(resolve(primaryRoot, file), normalized);
  };

  for (const source of nuxtAppSources(ctx)) {
    const layer = manifest?.isCurrent
      ? nuxt?.layers.find((layer) => resolve(ctx.project.root, layer.root) === source.root)
      : undefined;
    const config = readLinkConfig(ctx, source.root);
    publicDirs.push(resolve(source.root, layer?.publicDir ?? config.publicDir ?? "public"));

    if (!resolvedPages && !config.pagesDisabled) {
      const directory = resolve(source.srcDir, config.pagesDir ?? "pages");
      for (const file of ctx.fs.readDirRecursive(directory) ?? []) {
        if (!isScannedNuxtFile(file) || !ctx.fs.stat(join(directory, file))?.isFile()) continue;
        const path = `/${file}`.replace(/\.[^.]+$/, "").replace(/\.(?:client|server)$/, "");
        if (/[()[\]]/.test(path)) continue;
        addPage(path.replace(/\/index$/, "") || "/", join(directory, file));
      }
    }

    if (resolvedHandlers) continue;
    const configuredDir = layer?.serverDir ?? config.serverDir;
    const serverDirs = configuredDir
      ? [resolve(source.root, configuredDir)]
      : [source.serverDir, join(source.root, "app/server")];
    for (const serverDir of serverDirs) {
      for (const [category, prefix] of [
        ["routes", ""],
        ["api", "/api"],
      ] as const) {
        const directory = join(serverDir, category);
        for (const file of ctx.fs.readDirRecursive(directory) ?? []) {
          if (!ROUTE_FILE.test(file) || !ctx.fs.stat(join(directory, file))?.isFile()) continue;
          const stem = file.replace(ROUTE_FILE, "");
          if (ENV_SUFFIX.test(stem)) continue;
          const method = stem.match(METHOD_SUFFIX)?.[1];
          if (method && method !== "get") continue;
          const route = `${prefix}/${stem.replace(METHOD_SUFFIX, "")}`
            .replace(/\([^/]+\)\//g, "")
            .replace(/\[\.\.\.(\w*)\]/g, (_, name: string) => (name ? `**:${name}` : "**"))
            .replace(/\[([^/\]]+)\]/g, ":$1")
            .replace(/\/index$/, "");
          handlers.insert(route || "/", { matched: true });
        }
      }
    }
  }

  for (const page of resolvedPages ?? []) if (page.path) addPage(page.path, page.file);
  for (const handler of resolvedHandlers ?? []) {
    if (
      !handler.route ||
      handler.middleware ||
      (handler.method && handler.method.toLowerCase() !== "get")
    )
      continue;
    handlers.insert(handler.route, { matched: true });
  }

  return { pages, rewritablePages, pageByFile, handlers, publicDirs };
}

function readLinkConfig(ctx: RuleContext, root: string) {
  const configFile = ["ts", "mts", "js", "mjs", "cjs", "cts"]
    .map((extension) => join(root, `nuxt.config.${extension}`))
    .find((file) => ctx.fs.exists(file));
  const text = configFile ? ctx.fs.readText(configFile) : undefined;
  const program = configFile && text ? parseScript(configFile, text) : undefined;
  const bindings = program ? topLevelBindings(program) : new Map();
  const options = program ? exportedConfigObject(program, bindings) : undefined;
  const value = (object: typeof options, key: string) => {
    const property = object?.properties.findLast((property) => propertyName(property) === key);
    return property?.type === "Property"
      ? unwrapExpression(property.value, TYPE_AND_PARENS)
      : undefined;
  };
  const stringValue = (object: typeof options, key: string): string | undefined => {
    const node = value(object, key);
    return node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
  };
  const dirs = objectExpression(value(options, "dir"), bindings);
  return {
    serverDir: stringValue(options, "serverDir"),
    publicDir: stringValue(dirs, "public"),
    pagesDir: stringValue(dirs, "pages"),
    pagesDisabled: literalValueOf(value(options, "pages")) === false,
  };
}

function staticNuxtLinkFix(text: string, node: TemplateElementNode, href: TemplateAttributeNode) {
  const start = node.loc.start.offset;
  const end = node.loc.end.offset;
  const hrefStart = href.nameLoc.start.offset;
  const hrefEnd = href.nameLoc.end.offset;
  const snippet = text.slice(start, end);
  const replacement = `${text.slice(start, hrefStart)}to${text.slice(hrefEnd, end)}`
    .replace(/^<a\b/, "<NuxtLink")
    .replace(/<\/a\s*>$/, "</NuxtLink>");

  if (replacement === snippet) return null;
  return {
    kind: "safe" as const,
    edits: [{ range: { start, end }, text: replacement }],
  };
}
