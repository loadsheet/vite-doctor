import { join, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { readExportedNuxtOption } from "../../../../core/internal/runtime-graph.js";

export const NUXT_CONFIG_FILES = ["ts", "mts", "js", "mjs", "cjs", "cts"].map(
  (extension) => `nuxt.config.${extension}`,
);

export function readNuxtConfigFile(ctx: RuleContext, root: string) {
  for (const name of NUXT_CONFIG_FILES) {
    const file = join(root, name);
    const text = ctx.fs.readText(file);
    if (text !== undefined) return { file, text };
  }
  return undefined;
}

export function readNuxtAppSourceDirectory(
  ctx: RuleContext,
  root: string,
  config = readNuxtConfigFile(ctx, root),
): string | undefined {
  const srcDir = config && readExportedNuxtOption(config.file, config.text, "srcDir");
  if (typeof srcDir?.value === "string") return resolve(root, srcDir.value);
  return srcDir === undefined ? inferNuxtAppSourceDirectory(ctx, root) : undefined;
}

export function inferNuxtAppSourceDirectory(ctx: RuleContext, root: string): string | undefined {
  const app = join(root, "app");
  const entries = ctx.fs.readDir(app);
  if (!entries) return ctx.fs.exists(app) ? undefined : root;
  if (
    entries.some(
      ({ name }) => name !== "spa-loading-template.html" && !name.startsWith("router.options"),
    )
  ) {
    return app;
  }
  const legacyPaths = ["app.vue", "App.vue", "assets", "layouts", "middleware", "pages", "plugins"];
  return legacyPaths.some((name) => ctx.fs.exists(join(root, name))) ? root : app;
}
