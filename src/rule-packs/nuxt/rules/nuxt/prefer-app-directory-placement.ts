import { join, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { readExportedNuxtOption } from "../../../../core/internal/runtime-graph.js";
import { parseScript } from "../../../../core/internal/script.js";
import {
  NUXT_CONFIG_FILES,
  inferNuxtAppSourceDirectory,
  readNuxtConfigFile,
} from "./app-source-directory.js";
import { NUXT_APP_DIRS, createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";

export const preferAppDirectoryPlacement = createRule({
  meta: {
    id: "nuxt/project/prefer-app-directory-placement",
    title: "Place app directories under app/",
    category: "architecture",
    severity: "info",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/guide/directory-structure/app",
    requires: { nuxt: true },
  },
  create(ctx) {
    if (nuxtMajor(ctx.project.nuxt?.version ?? ctx.project.nuxtVersion) < 4) return;
    if (isExternalComponentRoot(ctx.file.relativePath, ctx.project.nuxt?.modules)) return;
    const [first] = ctx.file.relativePath.split("/");
    if (!first || !NUXT_APP_DIRS.has(first)) return;
    if (!usesAppDirectory(ctx)) return;
    let reported = false;
    const reportOnce = () => {
      if (reported) return;
      reported = true;
      ctx.report(
        diagnostics.NUXT0044({
          why: `Nuxt uses app/ as its source directory. Root ${first}/ is outside the conventional app tree.`,
          fix: `Move ${ctx.file.relativePath} to app/${ctx.file.relativePath} if Nuxt should discover it there.`,
        }),
        {
          ruleId: "nuxt/project/prefer-app-directory-placement",
          severity: "info",
          category: "architecture",
          file: ctx.file.path,
        },
      );
    };
    return {
      SFC: reportOnce,
      Program() {
        reportOnce();
      },
    };
  },
});

function usesAppDirectory(ctx: RuleContext): boolean {
  const key = "nuxt:app-directory-placement:app-is-source";
  const cached = ctx.cache.get<boolean>(key);
  if (cached !== undefined) return cached;
  const usesApp = sourceDirectory(ctx) === join(ctx.project.root, "app");
  ctx.cache.set(key, usesApp);
  return usesApp;
}

function sourceDirectory(ctx: RuleContext): string | undefined {
  const { root, nuxt } = ctx.project;
  if (nuxt?.manifest?.isCurrent) return nuxt.appDir;
  if (ctx.fs.exists(join(root, ".nuxtrc"))) return undefined;
  const config = readNuxtConfigFile(ctx, root);
  if (config) {
    const statements = parseScript(config.file, config.text)?.body;
    if (
      !Array.isArray(statements) ||
      !statements.some((statement) => statement.type === "ExportDefaultDeclaration")
    )
      return undefined;
    const rootDir = readExportedNuxtOption(config.file, config.text, "rootDir");
    if (
      rootDir !== undefined &&
      (rootDir?.type !== "Literal" ||
        typeof rootDir.value !== "string" ||
        resolve(root, rootDir.value) !== root)
    )
      return undefined;
    const srcDir = readExportedNuxtOption(config.file, config.text, "srcDir");
    if (srcDir !== undefined) {
      if (srcDir?.type !== "Literal") return undefined;
      if (typeof srcDir.value === "string" && srcDir.value) return resolve(root, srcDir.value);
    }
    if (readExportedNuxtOption(config.file, config.text, "dir") !== undefined) return undefined;
  } else if (NUXT_CONFIG_FILES.some((name) => ctx.fs.exists(join(root, name)))) {
    return undefined;
  }
  return inferNuxtAppSourceDirectory(ctx, root);
}

function isExternalComponentRoot(
  relativePath: string,
  modules: Array<{ name: string }> | undefined,
) {
  if (!relativePath.startsWith("components/ui/")) return false;
  return modules?.some((module) => module.name === "shadcn-nuxt") ?? false;
}

function nuxtMajor(version?: string): number {
  return Number(version?.match(/\d+/)?.[0] ?? 4);
}
