import type {
  RuleContext,
  TemplateElementNode,
  TemplateParentNode,
} from "../../../../core/index.js";
import { pascalCase } from "../../../../core/internal/component-facts.js";
import { parseSfcFile } from "../../../../core/internal/sfc.js";
import { TemplateNodeType, walkTemplate } from "../../../../core/rule-authoring.js";
import { diagnostics } from "../../diagnostics.js";
import { componentMounts } from "./component-mounts.js";
import { createRule, isClientOnlyPath, isNuxtRuntimeFile, rendersOnServer } from "./shared.js";

const RULE_ID = "nuxt/hydration/require-clientonly-fallback";

const FALLBACK_TEXT_PROPS = ["fallback", "placeholder"];
const FALLBACK_TAG_PROPS = ["fallback-tag", "fallbackTag", "placeholder-tag", "placeholderTag"];
const FALLBACK_SLOTS = ["fallback", "placeholder"];

// Overlays render outside the layout, so an empty server placeholder does not move content.
const OVERLAY_TAG_RE =
  /^(?:teleport|Teleport|.*(?:Modal|Dialog|Drawer|Slideover|Toast|Toaster|Notifications)|.*-(?:modal|dialog|drawer|slideover|toast|toaster|notifications))$/;
const CLIENT_ONLY_TAGS = new Set(["ClientOnly", "client-only"]);

export const requireClientOnlyFallback = createRule({
  meta: {
    id: RULE_ID,
    title: "Give ClientOnly a server fallback",
    category: "hydration",
    severity: "info",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/components/client-only",
    requires: { template: true, nuxt: true, crossFile: true },
    cacheScope: "none",
  },
  async create(ctx) {
    const root = ctx.file.templateAst;
    if (
      !root ||
      !/\b(?:ClientOnly|client-only)\b/.test(ctx.file.text) ||
      !isNuxtRuntimeFile(ctx) ||
      isClientOnlyPath(ctx.file.relativePath) ||
      ctx.helpers.isNuxtServerFile(ctx.file.relativePath) ||
      !rendersOnServer(ctx)
    )
      return;
    const graph = await ctx.inventory.componentUsage();
    const mounts = componentMounts(ctx, graph);
    if (mounts.clientOnly(ctx.file.path)) return;
    const candidates: Array<{ node: TemplateElementNode; parent?: TemplateParentNode }> = [];
    walkTemplate(root, (node, parent) => {
      if (node.type !== TemplateNodeType.ELEMENT || !CLIENT_ONLY_TAGS.has(node.tag)) return;
      if (!hasContent(node) || hasFallback(ctx.helpers, node)) return;
      const edge = mounts.usage(ctx.file.path, node.loc.start.offset);
      if (!edge?.clientOnlySlot) candidates.push({ node, parent });
    });
    const layout = new ClientOnlyLayout(ctx, mounts);
    for (const { node, parent } of candidates) {
      if (reservesIframeSpace(ctx, node, parent)) continue;
      if (await layout.rendersOutsideFlow(node, ctx.file.path, new Set([ctx.file.path]))) continue;
      ctx.helpers.report(
        ctx,
        node,
        diagnostics.NUXT0086({
          why: "<ClientOnly> without a fallback renders an empty <span> on the server. Its content appears after hydration and may shift the surrounding layout.",
          fix: "Add a #fallback slot with a placeholder of the same size, such as a skeleton, or a fallback-tag with classes that reserve the space.",
        }),
        { ruleId: RULE_ID, severity: ctx.severity, category: "hydration" },
      );
    }
  },
});

function hasFallback(helpers: RuleContext["helpers"], node: TemplateElementNode) {
  for (const name of FALLBACK_TEXT_PROPS) {
    if (helpers.getStaticVueAttributeValue(node, name)?.trim()) return true;
    if (helpers.hasVueDirective(node, "bind", name)) return true;
  }
  for (const name of FALLBACK_TAG_PROPS) {
    if (helpers.hasVueAttribute(node, name) || helpers.hasVueDirective(node, "bind", name))
      return true;
  }
  // Component-level slots use the component children as their slot body.
  // Require visible content so an empty `#fallback`/`v-slot:fallback` does not
  // mask the missing server placeholder.
  const directSlot = FALLBACK_SLOTS.find((name) => helpers.hasVueDirective(node, "slot", name));
  if (directSlot) {
    // If an explicit child fallback slot is present, its body is the slot content;
    // an empty one must not be accepted just because default children exist.
    const explicit = node.children.find(
      (child) =>
        child.type === TemplateNodeType.ELEMENT &&
        child.tag === "template" &&
        helpers.hasVueDirective(child, "slot", directSlot),
    );
    return explicit ? hasContent(explicit as TemplateElementNode) : hasContent(node);
  }
  // `v-bind="props"`, `:[name]` and `#[name]` can supply a fallback Doctor cannot see.
  if (hasUnknownArgument(node, "bind") || hasUnknownArgument(node, "slot")) return true;
  return node.children.some(
    (child) =>
      child.type === TemplateNodeType.ELEMENT &&
      child.tag === "template" &&
      (hasUnknownArgument(child, "slot") ||
        (hasContent(child) &&
          FALLBACK_SLOTS.some((name) => helpers.hasVueDirective(child, "slot", name)))),
  );
}

function hasUnknownArgument(node: TemplateElementNode, directive: "bind" | "slot") {
  return node.props.some((prop) => {
    if (prop.type !== TemplateNodeType.DIRECTIVE || prop.name !== directive) return false;
    // An argument-less v-bind spreads an object; an argument-less v-slot is the default slot.
    if (!prop.arg) return directive === "bind";
    return (prop.arg as { isStatic?: boolean }).isStatic !== true;
  });
}

function hasContent(node: TemplateElementNode) {
  return node.children.some(
    (child) => child.type !== TemplateNodeType.COMMENT && !isWhitespace(child),
  );
}

class ClientOnlyLayout {
  private templates = new Map<string, TemplateParentNode | null>();

  constructor(
    private ctx: RuleContext,
    private mounts: ReturnType<typeof componentMounts>,
  ) {}

  async rendersOutsideFlow(node: TemplateParentNode, file: string, seen: ReadonlySet<string>) {
    for (const child of visibleChildren(node)) {
      if (child.type !== TemplateNodeType.ELEMENT || !(await this.outsideFlow(child, file, seen)))
        return false;
    }
    return true;
  }

  private async outsideFlow(
    node: TemplateElementNode,
    file: string,
    seen: ReadonlySet<string>,
  ): Promise<boolean> {
    const { helpers } = this.ctx;
    const caller = this.mounts.graph.components.get(file);
    const edge = this.mounts.usage(file, node.loc.start.offset);
    const target = edge && this.mounts.target(edge);
    const binding = caller?.facts.imports.find(({ local }) => local === pascalCase(node.tag));
    if (node.tag === "template") return this.rendersOutsideFlow(node, file, seen);
    if (node.tagType === 0 && hasOutOfFlowPosition(this.ctx, node)) return true;
    if (target) {
      if (seen.has(target)) return false;
      if (!this.templates.has(target)) {
        const text = this.ctx.fs.readText(target);
        const template = text && (await parseSfcFile(target, text)).getTemplateAst();
        this.templates.set(target, template || null);
      }
      const template = this.templates.get(target);
      if (!template) return false;
      const children = visibleChildren(template);
      const root = children.length === 1 ? children[0] : undefined;
      if (
        root?.type === TemplateNodeType.ELEMENT &&
        root.tag === "slot" &&
        !hasContent(root) &&
        !helpers.hasVueAttribute(root, "name") &&
        !helpers.hasVueDirective(root, "bind")
      )
        return this.rendersOutsideFlow(node, file, seen);
      return this.rendersOutsideFlow(template, target, new Set([...seen, target]));
    }
    if (
      (binding?.source === "@vercel/analytics/vue" && binding.imported === "Analytics") ||
      (binding?.source === "@vercel/speed-insights/vue" && binding.imported === "SpeedInsights")
    )
      return true;
    const hasModule = (name: string) =>
      this.ctx.project.nuxt?.modules?.some((module) => module.name === name);
    if (edge?.unresolvedNuxtName === "UContentSearch" && hasModule("@nuxt/ui") && !hasContent(node))
      return true;
    if (
      edge?.unresolvedNuxtName === "HeadlessTransitionRoot" &&
      hasModule("nuxt-headlessui") &&
      helpers.getStaticVueAttributeValue(node, "as") === "template" &&
      !helpers.hasVueDirective(node, "bind", "as") &&
      !hasUnknownArgument(node, "bind")
    )
      return this.rendersOutsideFlow(node, file, seen);
    return OVERLAY_TAG_RE.test(node.tag);
  }
}

function visibleChildren(node: TemplateParentNode) {
  return node.children.filter(
    (child) => child.type !== TemplateNodeType.COMMENT && !isWhitespace(child),
  );
}

function hasOutOfFlowPosition(ctx: RuleContext, node: TemplateElementNode) {
  const { helpers } = ctx;
  if (
    hasUnknownArgument(node, "bind") ||
    helpers.hasVueDirective(node, "bind", "class") ||
    helpers.hasVueDirective(node, "bind", "style") ||
    /\bposition\s*:/.test(helpers.getStaticVueAttributeValue(node, "style") ?? "")
  )
    return false;
  const classes = ctx.helpers.getStaticVueAttributeValue(node, "class")?.split(/\s+/) ?? [];
  return (
    classes.some((name) => name === "fixed" || name === "absolute") &&
    !classes.some((name) => /(?:^|:)(?:static|relative|sticky)$/.test(name))
  );
}

function reservesIframeSpace(
  ctx: RuleContext,
  node: TemplateElementNode,
  parent: TemplateParentNode | undefined,
) {
  if (parent?.type !== TemplateNodeType.ELEMENT || parent.tag !== "div") return false;
  const { helpers } = ctx;
  const child = visibleChildren(node)[0];
  if (
    visibleChildren(parent).length !== 1 ||
    visibleChildren(node).length !== 1 ||
    child?.type !== TemplateNodeType.ELEMENT ||
    child.tag !== "iframe" ||
    helpers.hasVueDirective(parent, "bind", "class") ||
    hasUnknownArgument(parent, "bind")
  )
    return false;
  const height = helpers.getStaticVueAttributeValue(parent, "class")?.split(/\s+/) ?? [];
  return (
    height.some((name) => /^h-(?:\d+(?:\.\d+)?|\[(?!auto\])[^\]]+\])$/.test(name)) &&
    !height.some((name) => /(?:^|:)h-(?:auto|fit|min|max)$/.test(name)) &&
    helpers.getStaticVueAttributeValue(child, "height") === "100%" &&
    helpers.getStaticVueAttributeValue(child, "width") === "100%"
  );
}

function isWhitespace(node: { type: number; content?: unknown }) {
  return (
    node.type === TemplateNodeType.TEXT && typeof node.content === "string" && !node.content.trim()
  );
}
