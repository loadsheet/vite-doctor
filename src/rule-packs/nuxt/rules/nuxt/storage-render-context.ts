import { dirname, join, relative, resolve } from "pathe";
import { createRouter, toRouteMatcher } from "radix3";
import type { RuleContext } from "../../../../core/index.js";
import { pageNeverRendersOnServer } from "../../../../core/internal/route-rules.js";
import { parseScript } from "../../../../core/internal/script.js";
import { walkScriptLocal, type AnyNode } from "../../../../core/rule-authoring.js";
import { unwrapConfig } from "../../../nitro/rules/nitro-static-config.js";
import { readNuxtConfigFile } from "./app-source-directory.js";
import { componentOnlyRendersOnClient } from "./browser-global-callers.js";
import { conventionalPagesDirectory, isScannedNuxtFile } from "./page-structure.js";

export function storageRendersOnServer(ctx: RuleContext, file: string) {
  const cached = ctx.cache.get<boolean>(`nuxt:storage-ssr:${file}`);
  if (cached !== undefined) return cached;
  const manifest = ctx.project.nuxt?.manifest;
  const renders = !componentOnlyRendersOnClient(
    ctx,
    file,
    (page, program) =>
      pageNeverRendersOnServer(ctx.project, page) ||
      (!manifest?.isCurrent && staticClientOnlyPage(ctx, page, program)),
  );
  ctx.cache.set(`nuxt:storage-ssr:${file}`, renders);
  return renders;
}

function staticClientOnlyPage(ctx: RuleContext, file: string, program: AnyNode) {
  const matcher = staticSsrRules(ctx);
  if (!matcher) return false;
  const directory = conventionalPagesDirectory(ctx);
  if (!directory) return false;
  const stem = relative(directory, resolve(ctx.project.root, file));
  if (!/^(?:[\w-]+\/)*[\w-]+\.vue$/.test(stem)) return false;
  for (let parent = dirname(stem); parent !== "."; parent = dirname(parent))
    if (ctx.fs.exists(join(directory, `${parent}.vue`))) return false;
  const pageStem = stem.slice(0, -".vue".length);
  if (ctx.fs.glob(`${pageStem}/**/*`, { cwd: directory }).some(isScannedNuxtFile)) return false;
  const route = `/${pageStem}`.replace(/\/index$/, "") || "/";
  const meta: AnyNode[] = [];
  let hasInlineRules = false;
  walkScriptLocal(program, (node) => {
    if (node.type !== "CallExpression") return;
    if (node.callee?.name === "defineRouteRules") hasInlineRules = true;
    if (node.callee?.name === "definePageMeta") meta.push(node.arguments[0]);
  });
  if (hasInlineRules) return false;
  if (meta.some((argument) => !propertiesAreStatic(argument))) return false;
  if (meta.some((argument) => property(argument, "path"))) return false;
  const paths = [route];
  for (const argument of meta) {
    const alias = property(argument, "alias");
    if (!alias) continue;
    for (const path of alias.type === "ArrayExpression" ? alias.elements : [alias]) {
      if (
        path?.type !== "Literal" ||
        typeof path.value !== "string" ||
        !/^\/[\w/-]*$/.test(path.value)
      )
        return false;
      paths.push(path.value);
    }
  }
  return paths.every((path) => matcher.matchAll(normalizeRoute(path)).at(-1)?.ssr === false);
}

function normalizeRoute(path: string) {
  return path.replace(/\/+$/, "").toLowerCase() || "/";
}

function staticSsrRules(ctx: RuleContext) {
  const key = "nuxt:storage-static-ssr-rules";
  const cached = ctx.cache.get<ReturnType<typeof toRouteMatcher> | null>(key);
  if (cached !== undefined) return cached;
  const source = readNuxtConfigFile(ctx, ctx.project.root);
  const app = ctx.project.nuxt?.appDir ?? ctx.project.root;
  const customRouter = (ctx.fs.readDir(app) ?? []).some(({ name }) =>
    name.startsWith("router.options."),
  );
  let matcher: ReturnType<typeof toRouteMatcher> | null = null;
  if (
    source &&
    !customRouter &&
    !ctx.fs.exists(join(ctx.project.root, ".nuxtignore")) &&
    !/pages:(?:extend|resolved)|router:options/.test(source.text)
  ) {
    const program = parseScript(source.file, source.text);
    const config = unwrapConfig(
      (program?.body as AnyNode[] | undefined)?.find(
        (statement) => statement.type === "ExportDefaultDeclaration",
      )?.declaration,
    );
    const nitro = property(config, "nitro");
    if (
      propertiesAreStatic(config) &&
      !property(config, "extends") &&
      !property(config, "hooks") &&
      !property(config, "router") &&
      !property(config, "ignore") &&
      (!nitro || propertiesAreStatic(nitro))
    ) {
      const topRules = property(config, "routeRules");
      const nitroRules = property(nitro, "routeRules");
      const rules = topRules ?? nitroRules;
      if (propertiesAreStatic(rules) && !(topRules && nitroRules)) {
        const routes: Record<string, { ssr: boolean }> = {};
        for (const option of rules.properties) {
          if (!propertiesAreStatic(option.value)) {
            ctx.cache.set(key, null);
            return null;
          }
          const ssr = property(option.value, "ssr");
          if (!ssr) continue;
          const path = option.key.name ?? option.key.value;
          if (
            ssr.type !== "Literal" ||
            typeof ssr.value !== "boolean" ||
            typeof path !== "string" ||
            !/^\/(?:[\w*-]+\/)*[\w*-]*$/.test(path) ||
            Object.hasOwn(routes, normalizeRoute(path))
          ) {
            ctx.cache.set(key, null);
            return null;
          }
          routes[normalizeRoute(path)] = { ssr: ssr.value };
        }
        matcher = toRouteMatcher(createRouter({ routes }));
      }
    }
  }
  ctx.cache.set(key, matcher);
  return matcher;
}

function propertiesAreStatic(node: AnyNode) {
  return (
    node?.type === "ObjectExpression" &&
    node.properties.every(
      (option: AnyNode) => option.type === "Property" && !option.computed && option.kind === "init",
    )
  );
}

function property(node: AnyNode, name: string): AnyNode {
  if (node?.type !== "ObjectExpression") return undefined;
  return node.properties.findLast(
    (option: AnyNode) => (option.key?.name ?? option.key?.value) === name,
  )?.value;
}
