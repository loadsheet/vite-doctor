import { relative, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";

export { exportedFunctions } from "./composable-analysis/syntax.js";
export { createSetupContextAnalyzer } from "./composable-analysis/setup-context.js";
export { createModuleScope, mayUseFrameworkApi } from "./composable-analysis/framework-api.js";

export function nuxtSourceDirectory(ctx: RuleContext): "composables" | "utils" | null {
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return null;
  const roots = new Set<string>([nuxt.appDir]);
  for (const layer of nuxt.layers) if (layer.srcDir) roots.add(layer.srcDir);
  for (const root of nuxt.appRoots) {
    roots.add(root);
    roots.add(resolve(root, "app"));
  }
  for (const root of roots) {
    const path = relative(resolve(ctx.project.root, root), ctx.file.path);
    if (path.startsWith("utils/")) return "utils";
    if (path.startsWith("composables/")) return "composables";
  }
  return null;
}

export function isAnalyzableScript(ctx: RuleContext) {
  return (
    !ctx.file.isVueSfc &&
    /\.(?:[cm]?[jt]s|[jt]sx)$/.test(ctx.file.path) &&
    !/\.d\.[cm]?ts$/.test(ctx.file.path)
  );
}
