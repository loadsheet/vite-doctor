import { join, relative } from "pathe";
import { literalValueOf } from "../../../../core/ast.js";
import type { RuleContext } from "../../../../core/index.js";
import { readExportedNuxtOption } from "../../../../core/internal/runtime-graph.js";
import { workspaceViewRoot } from "../../../../core/internal/workspace-nuxt.js";

const defaultTemplatePath = /^components\/(?:OgImage|OgImageTemplate|OgImageCommunity|og-image)\//;
const rendererTemplateSuffix = /\.(?:satori|browser|takumi)\.vue$/;

export async function isServerOnlyOgImageTemplate(ctx: RuleContext): Promise<boolean> {
  const nuxt = ctx.project.nuxt;
  if (!nuxt || !defaultTemplatePath.test(relative(nuxt.appDir, ctx.file.path))) return false;
  if (nuxt.ssrDisabled || nuxt.manifest?.componentIslands === false) return false;

  const components = nuxt.manifest?.resolvedComponents;
  if (components) {
    const registrations = components.filter(({ file }) => file === ctx.file.path);
    if (
      !registrations.length ||
      registrations.some(
        ({ name, mode }) =>
          mode !== "server" ||
          components.some((entry) => entry.name === name && entry.mode === "client"),
      )
    )
      return false;
  } else {
    const root = join(ctx.project.root, workspaceViewRoot(ctx.project) ?? ".");
    const registration = defaultTemplateRegistration(ctx, root);
    if (
      !registration ||
      (registration === "renderer-only" && !rendererTemplateSuffix.test(ctx.file.path))
    )
      return false;
  }

  const graph = await ctx.inventory.importGraph();
  return !graph
    .importersOf(ctx.file.path)
    .some((edge) => !edge.typeOnly && edge.clientReachable !== false);
}

type DefaultRegistration = "all" | "renderer-only" | false;

function defaultTemplateRegistration(ctx: RuleContext, root: string): DefaultRegistration {
  const key = `nuxt/fetch/no-raw-fetch-in-setup:og-image:${root}`;
  const cached = ctx.cache.get<DefaultRegistration>(key);
  if (cached !== undefined) return cached;
  const registered = readDefaultRegistration(ctx, root);
  ctx.cache.set(key, registered);
  return registered;
}

function readDefaultRegistration(ctx: RuleContext, root: string): DefaultRegistration {
  for (const extension of ["ts", "mts", "js", "mjs", "cjs", "cts"]) {
    const file = join(root, `nuxt.config.${extension}`);
    const text = ctx.fs.readText(file);
    if (text === undefined) continue;
    const read = (option: string, nested?: string) =>
      readExportedNuxtOption(file, text, option, nested);
    const modules = read("modules");
    const ogImage = read("ogImage");
    const enabled = read("ogImage", "enabled");
    const islands = read("experimental", "componentIslands");
    const ssr = read("ssr");
    const active =
      modules?.type === "ArrayExpression" &&
      modules.elements.some(
        (entry: { type?: string; value?: unknown } | null) =>
          entry?.type === "Literal" &&
          (entry.value === "nuxt-og-image" || entry.value === "@nuxtjs/seo"),
      ) &&
      (ogImage === undefined || ogImage?.type === "ObjectExpression") &&
      (enabled === undefined || literalValueOf(enabled) === true) &&
      read("ogImage", "componentDirs") === undefined &&
      (ssr === undefined || literalValueOf(ssr) === true);
    if (!active) return false;
    const islandsValue = literalValueOf(islands);
    if (islandsValue === false) return "renderer-only";
    return islands === undefined || islandsValue === true || islandsValue === "auto"
      ? "all"
      : false;
  }
  return false;
}
