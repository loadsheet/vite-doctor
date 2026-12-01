import { resolve } from "pathe";
import type { RuleContext, TemplateElementNode } from "../../../../core/index.js";
import { parseScript } from "../../../../core/internal/script.js";
import { TemplateNodeType, walkTemplate } from "../../../../core/rule-authoring.js";
import { componentMounts } from "./component-mounts.js";
import { initiallyInactiveTemplateBranches } from "./execution-evidence.js";
import { nuxtAppSources } from "./file-classification.js";
import {
  exportedConfigObject,
  objectExpression,
  propertyValue,
  topLevelBindings,
  unwrap,
} from "./nuxt-config-ast.js";
import {
  AnyNode,
  createRule,
  isClientOnlyPath,
  isLikelyRenderedTimeExpression,
  isNewDate,
  isNuxtRuntimeFile,
  report,
  rendersOnServer,
} from "./shared.js";

export const noTimeDependentRenderWithoutNuxtTimeOrClientOnly = createRule({
  meta: {
    id: "nuxt/hydration/no-time-dependent-render-without-nuxttime-or-clientonly",
    title: "Use NuxtTime or ClientOnly for time-dependent rendering",
    category: "hydration",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/guide/best-practices/hydration#dynamic-content-based-on-time",
    requires: { script: true, nuxt: true, crossFile: true },
    cacheScope: "none",
    prefilter: { names: ["Date", "Math"] },
  },
  async create(ctx) {
    if (
      !isNuxtRuntimeFile(ctx) ||
      isClientOnlyPath(ctx.file.relativePath) ||
      ctx.helpers.isNuxtServerFile(ctx.file.relativePath) ||
      !rendersOnServer(ctx)
    )
      return;
    const mounts = ctx.file.relativePath.endsWith(".vue")
      ? componentMounts(ctx, await ctx.inventory.componentUsage())
      : undefined;
    if (mounts && (mounts.clientOnly(ctx.file.path) || rendersOnlyAsIsland(ctx, mounts))) return;
    let inactive: ReadonlySet<TemplateElementNode> | undefined;
    const visit = (node: AnyNode) => {
      const name = ctx.helpers.getCalleeName(node);
      if (name !== "Date.now" && name !== "Math.random" && !isNewDate(node)) return;
      if (isInsideUseStateInitializer(ctx, node)) return;
      if (ctx.helpers.isTypeOnlyContext(node)) return;
      inactive ??= initiallyInactiveTemplateBranches(ctx, portaledSlots(ctx, mounts));
      if (!isLikelyRenderedTimeExpression(ctx, node, inactive)) return;
      report(
        ctx,
        node,
        "nuxt/hydration/no-time-dependent-render-without-nuxttime-or-clientonly",
        "warn",
        "hydration",
        "Time-dependent values rendered during SSR can differ by the time the client hydrates.",
        "Use <NuxtTime>, useState() with a stable value, or <ClientOnly> for client-only time output.",
      );
    };
    return { CallExpression: visit, NewExpression: visit };
  },
});

function isInsideUseStateInitializer(
  ctx: { helpers: { isCall(node: AnyNode, name: string): boolean } },
  node: AnyNode,
): boolean {
  let parent = node.__doctorParent;
  while (parent) {
    if (ctx.helpers.isCall(parent, "useState")) {
      const initializer = parent.arguments?.[1];
      return Boolean(initializer && node.start >= initializer.start && node.end <= initializer.end);
    }
    parent = parent.__doctorParent;
  }
  return false;
}

function rendersOnlyAsIsland(ctx: RuleContext, mounts: ReturnType<typeof componentMounts>) {
  const file = ctx.file.path;
  if (!file.endsWith(".server.vue")) return false;
  const target = mounts.graph.components.get(file);
  if (!target || target.hasUntrackedImporter) return false;
  const nuxt = ctx.project.nuxt;
  const islandsEnabled = nuxt?.manifest?.componentIslands ?? hasComponentIslandsConfig(ctx);
  if (!islandsEnabled) return false;
  const global = [...(nuxt?.components.values() ?? [])].some(
    (entry) => entry.global && resolve(ctx.project.root, entry.file) === file,
  );
  let registered = false;
  for (const component of mounts.graph.components.values()) {
    if (global && component.hasUnresolvedDynamicRender) return false;
    for (const edge of component.dynamicRenders ?? []) {
      if (edge.target !== file) continue;
      if (edge.nuxtMode !== "server") return false;
      registered = true;
    }
    for (const edge of component.renders) {
      if (mounts.target(edge) !== file) continue;
      if (edge.resolvedBy === "import" || (edge.resolvedBy && edge.nuxtMode !== "server"))
        return false;
      registered = true;
    }
  }
  return registered;
}

function hasComponentIslandsConfig(ctx: RuleContext) {
  const app = nuxtAppSources(ctx)
    .filter(
      ({ root, srcDir }) =>
        ctx.file.path.startsWith(`${root}/`) && ctx.file.path.startsWith(`${srcDir}/`),
    )
    .sort((a, b) => b.root.length - a.root.length)[0];
  if (!app) return false;
  const cacheKey = `nuxt:component-islands:${app.root}`;
  const cached = ctx.cache.get<boolean>(cacheKey);
  if (cached !== undefined) return cached;
  const enabled = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"].some((extension) => {
    const path = resolve(app.root, `nuxt.config${extension}`);
    const text = ctx.fs.readText(path);
    if (!text?.includes("componentIslands")) return false;
    const program = parseScript(path, text);
    if (!program) return false;
    const bindings = topLevelBindings(program);
    const config = exportedConfigObject(program, bindings);
    if (["$production", "$development", "$test", "$env"].some((key) => propertyValue(config, key)))
      return false;
    const experimental = objectExpression(propertyValue(config, "experimental"), bindings);
    const islands = unwrap(propertyValue(experimental, "componentIslands"));
    return (
      islands?.type === "ObjectExpression" ||
      (islands?.type === "Literal" && (islands.value === true || islands.value === "auto"))
    );
  });
  ctx.cache.set(cacheKey, enabled);
  return enabled;
}

function portaledSlots(ctx: RuleContext, mounts: ReturnType<typeof componentMounts> | undefined) {
  const slots = new Set<TemplateElementNode>();
  const root = ctx.file.templateAst;
  if (!root || !mounts || !/\b(?:USlideover|u-slideover)\b/.test(ctx.file.text)) return slots;
  const ui = ctx.project.nuxt?.modules?.find(({ name }) => name === "@nuxt/ui");
  if (!ui?.version?.startsWith("4.")) return slots;
  for (const { root, srcDir } of nuxtAppSources(ctx)) {
    for (const directory of new Set([root, srcDir])) {
      if (
        ctx.fs
          .readDir(directory)
          ?.some(
            ({ name }) =>
              /^app\.config\./.test(name) &&
              /\b(?:slideover|portal)\b/.test(ctx.fs.readText(`${directory}/${name}`) ?? ""),
          )
      )
        return slots;
    }
  }
  for (const node of mounts.graph.components.values()) {
    if (
      node.renders.some(
        ({ unresolvedNuxtName, usage }) =>
          unresolvedNuxtName === "UTheme" ||
          (unresolvedNuxtName === "UApp" &&
            (usage.spreads.length ||
              usage.bindings.some(({ name }) => name === "portal") ||
              usage.attributes.some(({ name }) => name === "portal"))),
      )
    )
      return slots;
  }
  walkTemplate(root, (node) => {
    if (node.type !== TemplateNodeType.ELEMENT) return;
    const edge = mounts.usage(ctx.file.path, node.loc.start.offset);
    if (edge?.unresolvedNuxtName !== "USlideover" || mounts.target(edge)) return;
    if (
      edge.usage.spreads.length ||
      edge.usage.bindings.some(({ name }) => name === "portal") ||
      edge.usage.attributes.some(({ name }) => name === "portal")
    )
      return;
    // Reka's portal mounts its content after hydration when Nuxt UI's portal is enabled.
    for (const child of node.children) {
      if (
        child.type !== TemplateNodeType.ELEMENT ||
        child.tag !== "template" ||
        child.props.length !== 1
      )
        continue;
      const slot = child.props[0];
      if (
        slot?.type === TemplateNodeType.DIRECTIVE &&
        slot.name === "slot" &&
        slot.arg?.isStatic &&
        slot.arg.content === "content"
      )
        slots.add(child);
    }
  });
  return slots;
}
