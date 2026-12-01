import mime from "mime";
import { relative } from "pathe";
import type {
  RuleContext,
  TemplateAttributeNode,
  TemplateElementNode,
} from "../../../../core/index.js";
import { findTemplateAttribute } from "../../../../core/rule-authoring.js";
import { createRule, isNuxtRoutedAppFile, toPosixPath } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";

const RULE_ID = "nuxt/routing/prefer-nuxtlink";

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
    return {
      template: {
        element(node) {
          if (node.tag !== "a") return;
          if (findTemplateAttribute(node, "target") || findTemplateAttribute(node, "download"))
            return;

          const href = findTemplateAttribute(node, "href");
          const hrefValue = href?.value?.content;
          if (!href || hrefValue === undefined || !isInternalNavigationHref(hrefValue)) return;
          if (!routed || isServedByServer(ctx, hrefValue)) return;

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
              fix: staticNuxtLinkFix(ctx.file.text, node, href),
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

// The client router has no route for files or Nitro handlers, so NuxtLink would render its 404.
function isServedByServer(ctx: RuleContext, href: string) {
  if (!href.startsWith("/")) return false;
  const path = href.replace(/[?#].*$/, "").replace(/(.)\/$/, "$1");
  const extension = path.match(/\.([^./]+)$/)?.[1];
  return Boolean(extension && mime.getType(extension)) || serverRoutePaths(ctx).has(path);
}

function serverRoutePaths(ctx: RuleContext): Set<string> {
  const key = "nuxt:prefer-nuxtlink:server-routes";
  let paths = ctx.cache.get<Set<string>>(key);
  if (paths) return paths;
  paths = new Set();
  const dirs = ctx.project.nuxt?.serverDirs;
  for (const [files, prefix] of [
    [dirs?.routes ?? [], ""],
    [dirs?.api ?? [], "/api"],
  ] as const) {
    for (const file of files) {
      const route = toPosixPath(relative(ctx.project.root, file))
        .replace(/^(?:app\/)?server\/(?:routes|api)\//, `${prefix}/`)
        .replace(/\([^/]+\)\//g, "")
        .replace(/\.[cm]?[jt]s$/, "")
        .replace(/\.(?:dev|prod|prerender)$/, "")
        .replace(/\.(?:get|post|put|patch|delete|head|options|connect|trace)$/i, "")
        .replace(/\/index$/, "");
      if (!route.includes("[")) paths.add(route || "/");
    }
  }
  ctx.cache.set(key, paths);
  return paths;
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
