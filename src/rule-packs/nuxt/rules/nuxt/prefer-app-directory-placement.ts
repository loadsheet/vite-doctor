import { join, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { unwrapExpression } from "../../../../core/internal/nuxt-module-inventory.js";
import { autoRegisteredNuxtLayers } from "../../../../core/internal/runtime-graph.js";
import { parseScriptResult } from "../../../../core/internal/script.js";
import type { AnyNode } from "../../../../core/rule-authoring.js";
import { NUXT_CONFIG_FILES, inferNuxtAppSourceDirectory } from "./app-source-directory.js";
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
    const evidence = placementEvidence(ctx);
    if (!evidence || evidence.registered.has(ctx.file.path)) return;
    const option = registrationOption.get(first);
    if (option && evidence.config.has(option)) return;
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

const registrationOption = new Map([
  ["components", "components"],
  ["composables", "imports"],
  ["utils", "imports"],
  ["pages", "pages"],
  ["plugins", "plugins"],
]);

interface PlacementEvidence {
  config: Map<string, AnyNode>;
  registered: Set<string>;
}

function placementEvidence(ctx: RuleContext): PlacementEvidence | null {
  const key = "nuxt:app-directory-placement:evidence";
  const cached = ctx.cache.get<PlacementEvidence | null>(key);
  if (cached !== undefined) return cached;
  const evidence = readPlacementEvidence(ctx);
  ctx.cache.set(key, evidence);
  return evidence;
}

function readPlacementEvidence(ctx: RuleContext): PlacementEvidence | null {
  const { root, nuxt } = ctx.project;
  if (
    [".nuxtrc", ".nuxtignore", "modules"].some((name) => ctx.fs.exists(join(root, name))) ||
    autoRegisteredNuxtLayers(root, ctx.fs).length ||
    (nuxt?.layers.length ?? 0) > 1
  )
    return null;
  const config = readPlacementConfig(ctx, root);
  if (
    !config ||
    ["dir", "extends", "theme", "modules", "hooks", "ignore", "ignorePrefix", "extensions"].some(
      (key) => config.has(key),
    )
  )
    return null;
  const rootDir = config.get("rootDir");
  if (
    rootDir &&
    (rootDir.type !== "Literal" ||
      typeof rootDir.value !== "string" ||
      resolve(root, rootDir.value) !== root)
  )
    return null;
  const srcDir = config.get("srcDir");
  if (srcDir && (srcDir.type !== "Literal" || typeof srcDir.value !== "string")) return null;
  const app = join(root, "app");
  const source = srcDir?.value
    ? resolve(root, srcDir.value)
    : inferNuxtAppSourceDirectory(ctx, root);
  if (source !== app) return null;

  const registered = new Set<string>();
  if (nuxt?.manifest?.isCurrent) {
    const { manifest } = nuxt;
    if (nuxt.appDir !== app) return null;
    for (const file of [
      ...(manifest.pages ?? []).flatMap(({ file, parentFile }) => [file, parentFile]),
      ...Object.values(manifest.resolvedApp?.layouts ?? {}),
      ...Array.from(nuxt.components.values(), ({ file }) => file),
      ...manifest.pluginFiles,
      ...(manifest.middleware ?? []).map(({ path }) => path),
      ...(manifest.scannedComposableFiles ?? []),
    ]) {
      if (file) registered.add(resolve(root, file));
    }
  }
  return { config, registered };
}

function readPlacementConfig(ctx: RuleContext, root: string): Map<string, AnyNode> | null {
  const entries = ctx.fs.readDir(root);
  if (!entries) return null;
  const files = entries.filter(
    ({ name }) => name === "nuxt.config" || name.startsWith("nuxt.config."),
  );
  const options = new Map<string, AnyNode>();
  if (!files.length) return options;
  if (files.length !== 1 || !NUXT_CONFIG_FILES.includes(files[0]!.name)) return null;
  const file = join(root, files[0]!.name);
  const text = ctx.fs.readText(file);
  if (text === undefined) return null;
  const { ast, errors } = parseScriptResult(file, text);
  if (!ast || errors.length || !Array.isArray(ast.body)) return null;
  let config = unwrapExpression(
    ast.body.find((node) => node.type === "ExportDefaultDeclaration")?.declaration,
  );
  if (
    config?.type === "CallExpression" &&
    config.callee?.type === "Identifier" &&
    config.callee.name === "defineNuxtConfig"
  ) {
    config = unwrapExpression(config.arguments[0]);
  }
  if (config?.type !== "ObjectExpression") return null;
  for (const property of config.properties) {
    if (
      property.type !== "Property" ||
      property.computed ||
      property.kind !== "init" ||
      property.method
    )
      return null;
    const key = property.key.name ?? property.key.value;
    if (typeof key !== "string" || key.startsWith("$") || key === "__proto__") return null;
    options.set(key, unwrapExpression(property.value));
  }
  return options;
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
