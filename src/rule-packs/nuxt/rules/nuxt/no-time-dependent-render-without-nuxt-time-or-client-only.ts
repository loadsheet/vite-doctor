import { resolve } from "pathe";
import type {
  ComponentUsageFact,
  RuleContext,
  TemplateElementNode,
} from "../../../../core/index.js";
import { pascalCase, tagCandidates } from "../../../../core/internal/component-facts.js";
import { TemplateNodeType, walkTemplate } from "../../../../core/rule-authoring.js";
import { componentMounts } from "./component-mounts.js";
import { initiallyInactiveTemplateBranches } from "./execution-evidence.js";
import { nuxtAppSources } from "./file-classification.js";
import {
  createRule,
  isClientOnlyPath,
  isLikelyRenderedTimeExpression,
  isNewDate,
  isNuxtRuntimeFile,
  report,
  rendersOnServer,
} from "./shared.js";
import { parentOf, type Node, type NodeOf } from "../../../../core/ast.js";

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
    const visit = (node: NodeOf<"CallExpression" | "NewExpression">) => {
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

function isInsideUseStateInitializer(ctx: RuleContext, node: Node): boolean {
  let parent = parentOf(node);
  while (parent) {
    if (parent.type === "CallExpression" && ctx.helpers.isCall(parent, "useState")) {
      const initializer = parent.arguments.at(1);
      return Boolean(initializer && node.start >= initializer.start && node.end <= initializer.end);
    }
    parent = parentOf(parent);
  }
  return false;
}

function rendersOnlyAsIsland(ctx: RuleContext, mounts: ReturnType<typeof componentMounts>) {
  const file = ctx.file.path;
  if (!file.endsWith(".server.vue")) return false;
  const target = mounts.graph.components.get(file);
  if (!target || target.hasUntrackedImporter || mounts.hasUnknownMount(file)) return false;
  const manifest = ctx.project.nuxt?.manifest;
  if (!manifest?.componentIslands || !manifest.resolvedComponents) return false;
  const names = new Set(
    manifest.resolvedComponents
      .filter((entry) => resolve(ctx.project.root, entry.file) === file)
      .map((entry) => pascalCase(entry.name)),
  );
  if (!names.size) return false;
  let registered = false;
  for (const component of mounts.graph.components.values()) {
    for (const edge of component.dynamicRenders ?? []) {
      if (edge.target !== file) continue;
      if (edge.nuxtMode !== "server") return false;
      registered = true;
    }
    for (const edge of component.renders) {
      if (edge.unresolvedNuxtName && names.has(edge.unresolvedNuxtName)) return false;
      if (edge.target !== file) continue;
      if (edge.resolvedBy !== "nuxt-components" || edge.nuxtMode !== "server") return false;
      registered = true;
    }
  }
  return registered;
}

function mayOverridePortal(usage: ComponentUsageFact) {
  return (
    usage.spreads.length > 0 ||
    usage.bindings.some(({ name }) => name === "portal") ||
    usage.attributes.some(({ name }) => name === "portal")
  );
}

const UI_COMPONENT =
  /(?:^|\/)@nuxt\/ui\/(?:dist\/|src\/)?runtime\/components\/(App|Theme|Slideover)\.vue$/;
const UI_PROVIDER_EXPORT = /^@nuxt\/ui\/components\/(App|Theme)\.vue$/;

function portaledSlots(ctx: RuleContext, mounts: ReturnType<typeof componentMounts> | undefined) {
  const slots = new Set<TemplateElementNode>();
  const root = ctx.file.templateAst;
  const nuxt = ctx.project.nuxt;
  const registrations = nuxt?.manifest?.resolvedComponents;
  const ui = nuxt?.modules?.find(({ name }) => name === "@nuxt/ui");
  if (!root || !mounts || !registrations || !ui?.version?.startsWith("4.")) return slots;
  const registeredKind = (name: string) => {
    const matches = registrations.filter((entry) => pascalCase(entry.name) === name);
    if (matches.length !== 1) return;
    return matches[0].file.match(UI_COMPONENT)?.[1];
  };
  for (const { root, srcDir } of nuxtAppSources(ctx)) {
    for (const directory of new Set([root, srcDir])) {
      if (
        ctx.fs
          .readDir(directory)
          ?.some(
            ({ name }) =>
              name.startsWith("app.config.") &&
              /\b(?:slideover|portal)\b/.test(ctx.fs.readText(`${directory}/${name}`) ?? ""),
          )
      )
        return slots;
    }
  }
  for (const component of mounts.graph.components.values()) {
    if (
      component.renders.some(({ unresolvedNuxtName, usage }) => {
        const tags = tagCandidates(usage.tag);
        const binding = component.facts.imports.find(({ local }) => tags.includes(local));
        const name = binding?.source === "#components" ? binding.imported : pascalCase(usage.tag);
        const kind =
          binding && binding.source !== "#components"
            ? (binding.source.match(UI_PROVIDER_EXPORT)?.[1] ??
              binding.source.match(UI_COMPONENT)?.[1])
            : registeredKind(name.replace(/^Lazy(?=[A-Z])/, ""));
        return (
          kind === "Theme" ||
          unresolvedNuxtName === "UTheme" ||
          ((kind === "App" || unresolvedNuxtName === "UApp") && mayOverridePortal(usage))
        );
      })
    )
      return slots;
  }
  const component = mounts.graph.components.get(ctx.file.path);
  if (!component) return slots;
  walkTemplate(root, (node) => {
    if (node.type !== TemplateNodeType.ELEMENT) return;
    const edge = mounts.usage(ctx.file.path, node.loc.start.offset);
    if (!edge || mayOverridePortal(edge.usage)) return;
    const tags = tagCandidates(node.tag);
    const binding = component.facts.imports.find(({ local }) => tags.includes(local));
    if (
      (binding && binding.source !== "#components") ||
      tags.some((tag) => edge.usage.scope.includes(tag)) ||
      (!binding && tags.some((tag) => component.facts.localComponents?.includes(tag))) ||
      (!binding &&
        nuxt.componentTransformExclude?.some((pattern) => {
          pattern.lastIndex = 0;
          return pattern.test(ctx.file.path);
        })) ||
      registeredKind((binding?.imported ?? pascalCase(node.tag)).replace(/^Lazy(?=[A-Z])/, "")) !==
        "Slideover"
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
      const slot = child.props.at(0);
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
