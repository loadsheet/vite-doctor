import { parse as parseCss } from "postcss";
import type {
  RuleContext,
  TemplateElementNode,
  TemplateParentNode,
} from "../../../../core/index.js";
import { tagCandidates } from "../../../../core/internal/component-facts.js";
import { parseSfcFile, sfcSetupBindings } from "../../../../core/internal/sfc.js";
import { TemplateNodeType, walkTemplate } from "../../../../core/rule-authoring.js";
import { diagnostics } from "../../diagnostics.js";
import { componentLayoutTargets } from "./component-layout-targets.js";
import { componentMounts } from "./component-mounts.js";
import { createRule, isClientOnlyPath, isNuxtRuntimeFile, rendersOnServer } from "./shared.js";

const RULE_ID = "nuxt/hydration/require-clientonly-fallback";

const FALLBACK_TEXT_PROPS = ["fallback", "placeholder"];
const FALLBACK_TAG_PROPS = ["fallback-tag", "fallbackTag", "placeholder-tag", "placeholderTag"];
const FALLBACK_SLOTS = ["fallback", "placeholder"];

// Overlays render outside the layout, so an empty server placeholder does not move content.
const OVERLAY_TAG_RE =
  /^(?:.*(?:Modal|Dialog|Drawer|Slideover|Toast|Toaster|Notifications)|.*-(?:modal|dialog|drawer|slideover|toast|toaster|notifications))$/;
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
    // Without Nuxt's current component registry, a prefixed, renamed, or module-registered tag
    // can mount this file outside ClientOnly where the mount graph cannot see it.
    if (
      ctx.project.nuxt?.manifest?.componentRegistrationStatus === "current" &&
      componentMounts(ctx, graph).clientOnly(ctx.file.path)
    )
      return;
    const targets = componentLayoutTargets(ctx, graph);
    const candidates: Array<{ node: TemplateElementNode; parent?: TemplateParentNode }> = [];
    walkTemplate(root, (node, parent) => {
      if (node.type !== TemplateNodeType.ELEMENT || !CLIENT_ONLY_TAGS.has(node.tag)) return;
      if (!hasContent(node) || hasFallback(ctx.helpers, node)) return;
      const edge = targets.usage(ctx.file.path, node.loc.start.offset);
      if (!edge?.clientOnlySlot) candidates.push({ node, parent });
    });
    const layout = new ClientOnlyLayout(ctx, targets);
    for (const { node, parent } of candidates) {
      if (reservesIframeSpace(ctx, node, parent)) continue;
      if (
        await layout.rendersOutsideFlow(
          node,
          ctx.file.path,
          new Set([ctx.file.path]),
          hasLayoutAttrs(ctx, node),
        )
      )
        continue;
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
  private bindings = new Map<string, ReturnType<typeof sfcSetupBindings>>();

  constructor(
    private ctx: RuleContext,
    private targets: ReturnType<typeof componentLayoutTargets>,
  ) {}

  async rendersOutsideFlow(
    node: TemplateParentNode,
    file: string,
    seen: ReadonlySet<string>,
    forwardedAttrs: boolean,
  ) {
    for (const child of visibleChildren(node)) {
      if (
        child.type !== TemplateNodeType.ELEMENT ||
        !(await this.outsideFlow(child, file, seen, forwardedAttrs))
      )
        return false;
    }
    return true;
  }

  private async outsideFlow(
    node: TemplateElementNode,
    file: string,
    seen: ReadonlySet<string>,
    forwardedAttrs: boolean,
  ): Promise<boolean> {
    const { helpers } = this.ctx;
    const edge = this.targets.usage(file, node.loc.start.offset);
    const target = edge && this.targets.target(edge);
    if (node.tag === "template") return this.rendersOutsideFlow(node, file, seen, forwardedAttrs);
    if (node.tag === "Teleport" || node.tag === "teleport") {
      const disabled = node.props.find(
        (prop) =>
          prop.type === TemplateNodeType.DIRECTIVE &&
          prop.name === "bind" &&
          prop.arg?.isStatic &&
          prop.arg.content === "disabled",
      );
      if (
        !forwardedAttrs &&
        !helpers.hasVueAttribute(node, "disabled") &&
        !hasUnknownArgument(node, "bind") &&
        (!disabled ||
          (disabled.type === TemplateNodeType.DIRECTIVE &&
            disabled.exp?.content.trim() === "false"))
      )
        return true;
      return this.rendersOutsideFlow(node, file, seen, false);
    }
    if (
      node.tagType === 0 &&
      !forwardedAttrs &&
      /^(?:fixed|absolute)$/i.test(inlineStyleValue(this.ctx, node, "position") ?? "")
    )
      return true;
    if (this.rendersVercelSdk(node, file)) return true;
    if (target) {
      const attrs = forwardedAttrs || hasLayoutAttrs(this.ctx, node);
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
        return this.rendersOutsideFlow(node, file, seen, attrs);
      return this.rendersOutsideFlow(template, target, new Set([...seen, target]), attrs);
    }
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
      return this.rendersOutsideFlow(node, file, seen, forwardedAttrs);
    return OVERLAY_TAG_RE.test(node.tag);
  }

  private rendersVercelSdk(node: TemplateElementNode, file: string) {
    if (node.tagType !== 1) return false;
    const candidates = tagCandidates(node.tag);
    const sdkImports = this.targets.graph.components
      .get(file)
      ?.facts.imports.filter(
        ({ local, source, imported }) =>
          candidates.includes(local) &&
          ((source === "@vercel/analytics/vue" && imported === "Analytics") ||
            (source === "@vercel/speed-insights/vue" && imported === "SpeedInsights")),
      );
    if (!sdkImports?.length) return false;
    if (!this.bindings.has(file)) {
      const source = this.ctx.fs.readText(file);
      this.bindings.set(file, source ? sfcSetupBindings(file, source, this.ctx.fs) : undefined);
    }
    const bindings = this.bindings.get(file);
    if (!bindings) return false;
    const local = [
      "setup-const",
      "setup-reactive-const",
      "literal-const",
      "setup-let",
      "setup-ref",
      "setup-maybe-ref",
    ]
      .map((type) => candidates.find((candidate) => bindings[candidate] === type))
      .find((candidate) => candidate !== undefined);
    return sdkImports.some((binding) => binding.local === local);
  }
}

function visibleChildren(node: TemplateParentNode) {
  return node.children.filter(
    (child) => child.type !== TemplateNodeType.COMMENT && !isWhitespace(child),
  );
}

function hasLayoutAttrs(ctx: RuleContext, node: TemplateElementNode) {
  return (
    hasUnknownArgument(node, "bind") ||
    ["class", "style", "id", "disabled"].some(
      (name) =>
        ctx.helpers.hasVueAttribute(node, name) || ctx.helpers.hasVueDirective(node, "bind", name),
    )
  );
}

function inlineStyleValue(
  ctx: RuleContext,
  node: TemplateElementNode,
  property: "position" | "height",
) {
  const { helpers } = ctx;
  if (
    hasUnknownArgument(node, "bind") ||
    helpers.hasVueDirective(node, "bind", "class") ||
    helpers.hasVueDirective(node, "bind", "style")
  )
    return;
  const style = helpers.getStaticVueAttributeValue(node, "style");
  if (!style) return;
  try {
    let value: string | undefined;
    for (const declaration of parseCss(style).nodes) {
      if (declaration.type === "comment") continue;
      if (declaration.type !== "decl") return;
      const name = declaration.prop.toLowerCase();
      if (
        name === "all" ||
        (property === "height" && /^(?:(?:min|max)-height|(?:(?:min|max)-)?block-size)$/.test(name))
      )
        return;
      if (name !== property) continue;
      if (value !== undefined) return;
      value = declaration.value.trim();
    }
    return value;
  } catch {
    return undefined;
  }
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
    hasLayoutAttrs(ctx, node)
  )
    return false;
  const height = inlineStyleValue(ctx, parent, "height") ?? "";
  const length = /^(\d+(?:\.\d+)?|\.\d+)(?:px|em|rem|vh|dvh|svh|lvh)$/i.exec(height);
  return (
    Number(length?.[1]) > 0 &&
    helpers.getStaticVueAttributeValue(child, "height") === "100%" &&
    helpers.getStaticVueAttributeValue(child, "width") === "100%"
  );
}

function isWhitespace(node: { type: number; content?: unknown }) {
  return (
    node.type === TemplateNodeType.TEXT && typeof node.content === "string" && !node.content.trim()
  );
}
