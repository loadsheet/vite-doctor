import { dirname, join, relative, resolve } from "pathe";
import { createRouter, toRouteMatcher } from "radix3";
import type { RuleContext } from "../../../../core/index.js";
import { pageNeverRendersOnServer } from "../../../../core/internal/route-rules.js";
import { parseScript } from "../../../../core/internal/script.js";
import type { AnyNode } from "../../../../core/rule-authoring.js";
import { unwrapConfig } from "../../../nitro/rules/server-layout.js";
import { readNuxtConfigFile } from "./app-source-directory.js";
import { componentOnlyRendersOnClient } from "./browser-global-callers.js";
import { conventionalPagesDirectory } from "./page-structure.js";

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
  const route = `/${stem.replace(/\.vue$/, "")}`.replace(/\/index$/, "") || "/";
  const scripts: AnyNode[] = program.body ?? [];
  const meta = scripts.flatMap((statement) =>
    statement.type === "ExpressionStatement" &&
    statement.expression?.type === "CallExpression" &&
    statement.expression.callee?.name === "definePageMeta"
      ? [statement.expression.arguments[0]]
      : [],
  );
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
  return paths.every((path) => matcher.matchAll(path).at(-1)?.ssr === false);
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
          if (ssr.type !== "Literal" || typeof ssr.value !== "boolean") {
            ctx.cache.set(key, null);
            return null;
          }
          routes[option.key.name ?? option.key.value] = { ssr: ssr.value };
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
