import { join, relative } from "pathe";
import {
  createRule,
  defineRulePack,
  type DoctorRule,
  type RuleFileSystem,
} from "../../../core/index.js";
import { analyzeScript, scopeDialect } from "../../../core/internal/script-scope.js";
import { diagnostics } from "../diagnostics.js";
import {
  exportedConfigObject,
  objectExpression,
  propertyName,
  propertyValue,
  topLevelBindings,
} from "./nuxt/nuxt-config-ast.js";

type AnyNode = any;

const ALLOWED_DOCUS_APP_CONFIG_KEYS = new Set([
  "docus",
  "ui",
  "seo",
  "header",
  "navigation",
  "socials",
  "toc",
  "github",
  "assistant",
]);

export const noBrokenInternalToLink = createRule({
  meta: {
    id: "nuxt-content/links/no-broken-internal-to-link",
    title: "Do not link to missing content routes",
    category: "content",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    execution: "manifest",
    requires: { nuxt: true, crossFile: true },
  },
  create(ctx) {
    return {
      onProjectEnd() {
        const contentRoot = join(ctx.project.root, "content");
        if (!ctx.fs.exists(contentRoot)) return;
        const routes = collectContentRoutes(ctx.fs, contentRoot);
        const servedElsewhere = otherRouteOwners(
          ctx.fs,
          ctx.project.root,
          redirectPatterns(ctx.fs, ctx.project.root, ctx.project.nuxt?.routeRules),
        );
        for (const file of collectMarkdownFiles(ctx.fs, contentRoot)) {
          const text = ctx.fs.readText(file) ?? "";
          for (const link of findInternalLinks(text)) {
            const route = normalizeRoute(link.value);
            if (!route || routes.has(route) || servedElsewhere(route)) continue;
            const withoutHtml = route.replace(/\.html$/, "");
            const htmlSuffix = withoutHtml !== route && routes.has(withoutHtml || "/");
            ctx.report(
              diagnostics.NUXT0004({
                why: `Internal content link "${link.value}" does not resolve to a content route.`,
                fix: htmlSuffix
                  ? `Link to "${withoutHtml}" without ".html"; content pages are served without the extension.`
                  : "Update the link target or add the missing content page.",
              }),
              {
                ruleId: "nuxt-content/links/no-broken-internal-to-link",
                severity: "warn",
                category: "content",
                file,
                range: ctx.helpers.rangeFromOffsets(file, text, link.start, link.end),
              },
            );
          }
        }
      },
    };
  },
});

export const noEmptyAppVueShadow = createRule({
  meta: {
    id: "docus/layers/no-empty-app-vue-shadow",
    title: "Do not shadow Docus app.vue with an empty app shell",
    category: "layers",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    requires: { nuxt: true, sfc: true },
  },
  create(ctx) {
    if (ctx.file.relativePath !== "app/app.vue") return;
    return {
      SFC() {
        if (!isTrivialAppVue(ctx.file.text)) return;
        ctx.report(
          diagnostics.NUXT0002({
            why: "This app/app.vue shadows Docus' app shell but does not preserve its layout, header, footer, navigation, or search wiring.",
            fix: "Remove app/app.vue or port the Docus app shell behavior into the override.",
          }),
          {
            ruleId: "docus/layers/no-empty-app-vue-shadow",
            severity: "error",
            category: "layers",
            file: ctx.file.path,
            range: ctx.range(0, Math.max(1, ctx.file.text.length)),
          },
        );
      },
    };
  },
});

export const noUnknownAppConfigKey = createRule({
  meta: {
    id: "docus/appconfig/no-unknown-key",
    title: "Use app.config keys read by Docus",
    category: "app-config",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    requires: { nuxt: true, script: true },
  },
  create(ctx) {
    if (ctx.file.relativePath !== "app/app.config.ts" && ctx.file.relativePath !== "app.config.ts")
      return;
    return {
      Property(node: AnyNode) {
        if (node.computed) return;
        if (!isTopLevelDefineAppConfigProperty(node)) return;
        const key = staticPropertyKey(node);
        if (!key || ALLOWED_DOCUS_APP_CONFIG_KEYS.has(key)) return;
        ctx.helpers.report(
          ctx,
          node,
          diagnostics.NUXT0001({
            why: `Docus does not read app.config.${key}.`,
            fix: "Remove this key or move it under a Docus-supported app.config section.",
          }),
          {
            ruleId: "docus/appconfig/no-unknown-key",
            severity: "warn",
            category: "app-config",
          },
        );
      },
    };
  },
});

export const rules: DoctorRule[] = [
  noBrokenInternalToLink,
  noEmptyAppVueShadow,
  noUnknownAppConfigKey,
];

export const docusRulePack = defineRulePack({
  name: "vite-doctor/docus",
  version: "0.0.0",
  activation: { nuxt: ">=4", packages: ["docus"], modules: ["docus"] },
  rules,
  presets: { recommended: rules.map((rule) => rule.meta.id) },
});

export default docusRulePack;

function collectMarkdownFiles(fs: RuleFileSystem, root: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readDir(root) ?? []) {
    const absolute = join(root, entry.name);
    if (entry.isDirectory()) files.push(...collectMarkdownFiles(fs, absolute));
    else if (/\.(md|mdc)$/.test(entry.name)) files.push(absolute);
  }
  return files;
}

function collectContentRoutes(fs: RuleFileSystem, root: string): Set<string> {
  const routes = new Set<string>();
  for (const file of collectMarkdownFiles(fs, root)) {
    routes.add(contentFileToRoute(root, file));
  }
  return routes;
}

function contentFileToRoute(root: string, file: string): string {
  const withoutExtension = relative(root, file).replace(/\.(md|mdc)$/, "");
  const segments = withoutExtension
    .split("/")
    .map((segment) => segment.replace(/^\d+\./, ""))
    .filter((segment) => segment !== "index");
  return normalizeRoute(`/${segments.join("/")}`) ?? "/";
}

function findInternalLinks(text: string): Array<{ value: string; start: number; end: number }> {
  const prose = text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$|`[^`\n]*`/gm, (code) =>
    " ".repeat(code.length),
  );
  const links: Array<{ value: string; start: number; end: number }> = [];
  const patterns = [
    /\bto:\s*(["']?)(\/[^"'\s}\]]*)\1/g,
    /\bto=(["'])(\/[^"']+)\1/g,
    /(?<!!)\[[^\]\n]*\]\(()(\/[^)\s]*)(?:\s+"[^"\n]*")?\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of prose.matchAll(pattern)) {
      const value = match[2];
      if (!value) continue;
      const start = (match.index ?? 0) + match[0].indexOf(value);
      links.push({ value, start, end: start + value.length });
    }
  }
  return links;
}

/**
 * Whether something other than a content page can answer a route: a public file, a server route,
 * an app page or a redirect or proxy route rule.
 */
function otherRouteOwners(
  fs: RuleFileSystem,
  root: string,
  redirects: string[] | null,
): (route: string) => boolean {
  const topLevel = (dir: string) => {
    const names = (fs.readDir(join(root, dir)) ?? []).map((entry) =>
      entry.name.replace(/\.[^.]+$/, ""),
    );
    return {
      names: new Set(names),
      dynamic: names.some((name) => name.startsWith("[") && !name.startsWith("[...")),
    };
  };
  const owners = ["app/pages", "pages", "server/routes"].map(topLevel);
  return (route) => {
    if (!redirects) return true;
    const last = route.slice(route.lastIndexOf("/") + 1);
    if (/\.(?!html$)[^.]+$/.test(last)) return true;
    if (fs.exists(join(root, "public", decodeURI(route)))) return true;
    if (
      redirects.some((pattern) =>
        pattern.endsWith("/**")
          ? route === pattern.slice(0, -3) || route.startsWith(pattern.slice(0, -2))
          : route === pattern.replace(/\/+$/, "") || pattern.includes(":") || pattern.includes("*"),
      )
    )
      return true;
    const first = route.split("/")[1] ?? "";
    return owners.some(({ names, dynamic }) => dynamic || names.has(first || "index"));
  };
}

/**
 * Route rule patterns that redirect or proxy, from the resolved rules or a literal `routeRules`
 * in nuxt.config; `null` when Doctor cannot read them.
 */
function redirectPatterns(
  fs: RuleFileSystem,
  root: string,
  routeRules: Record<string, unknown> | undefined,
): string[] | null {
  if (!routeRules?.__staticDetection)
    return Object.entries(routeRules ?? {})
      .filter(([, rule]) => !isPlainRule(rule) || "redirect" in rule || "proxy" in rule)
      .map(([pattern]) => pattern);
  const files = NUXT_CONFIG_FILES.map((name) => join(root, name)).filter((file) => fs.exists(file));
  const file = files[0];
  const text = files.length === 1 && file ? fs.readText(file) : undefined;
  const scope = text ? analyzeScript(text, scopeDialect(file!)) : undefined;
  if (!scope) return null;
  const bindings = topLevelBindings(scope.ast);
  const rules = objectExpression(
    propertyValue(exportedConfigObject(scope.ast, bindings), "routeRules"),
    bindings,
  );
  if (!rules) return null;
  const patterns: string[] = [];
  for (const property of rules.properties) {
    const pattern = property.type === "Property" ? propertyName(property) : null;
    if (pattern === null) return null;
    const rule = objectExpression(property.value, bindings);
    if (
      !rule ||
      rule.properties.some(
        (entry: AnyNode) =>
          entry.type !== "Property" || ["redirect", "proxy"].includes(propertyName(entry) ?? ""),
      )
    )
      patterns.push(pattern);
  }
  return patterns;
}

const NUXT_CONFIG_FILES = ["ts", "mts", "cts", "js", "mjs", "cjs"].map(
  (extension) => `nuxt.config.${extension}`,
);

function isPlainRule(rule: unknown): rule is Record<string, unknown> {
  return typeof rule === "object" && rule !== null && !Array.isArray(rule);
}

function normalizeRoute(value: string): string | null {
  if (!value || value.startsWith("//") || value.startsWith("/api/")) return null;
  const [path] = value.split(/[?#]/);
  if (!path || path === "#") return null;
  if (path.includes(":")) return null;
  const normalized = `/${path.replace(/^\/+|\/+$/g, "")}`;
  return normalized === "/" ? "/" : normalized;
}

function isTrivialAppVue(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const withoutComments = trimmed.replace(/<!--[\s\S]*?-->/g, "").trim();
  const template = withoutComments
    .match(/<template(?:\s[^>]*)?>([\s\S]*?)<\/template>/)?.[1]
    ?.trim();
  const script = withoutComments
    .replace(/<template(?:\s[^>]*)?>[\s\S]*?<\/template>/g, "")
    .replace(/<style(?:\s[^>]*)?>[\s\S]*?<\/style>/g, "")
    .trim();
  if (!template && !script) return true;
  if (script && !/^<script(?:\s[^>]*)?>\s*<\/script>$/.test(script)) return false;
  if (!template) return true;
  const normalizedTemplate = template.replace(/\s+/g, " ").trim();
  return /^<(NuxtPage|NuxtLayout)(?:\s[^>]*)?\s*\/?>$/.test(normalizedTemplate);
}

function isTopLevelDefineAppConfigProperty(node: AnyNode): boolean {
  const parent = node.__doctorParent;
  const grandparent = parent?.__doctorParent;
  return (
    parent?.type === "ObjectExpression" &&
    grandparent?.type === "CallExpression" &&
    grandparent.arguments?.[0] === parent &&
    grandparent.callee?.type === "Identifier" &&
    grandparent.callee.name === "defineAppConfig"
  );
}

function staticPropertyKey(node: AnyNode): string | null {
  if (node.key?.type === "Identifier") return node.key.name;
  if (typeof node.key?.value === "string") return node.key.value;
  return null;
}
