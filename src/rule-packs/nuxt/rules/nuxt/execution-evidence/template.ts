import type {
  RuleContext,
  TemplateElementNode,
  TemplateExpressionNode,
  TemplateParentNode,
  TemplateRootNode,
} from "../../../../../core/index.js";
import {
  templateDirectiveBindings,
  templateExpressionReferences,
  TemplateNodeType,
} from "../../../../../core/rule-authoring.js";
import { type Node, type NodeOf, parentOf, propertyKeyOrIndex } from "../../../../../core/ast.js";
import { EMPTY_BRANCHES } from "./initial-values.js";

const TEMPLATE_DIRECTIVE_RE_G = /[@:]\w+(?:\.[\w.]+)?\s*=\s*["']([^"']+)["']/g;

export const TEMPLATE_EVENT_RE_G = /(?:@|v-on:)[\w:-]+(?:\.[\w.]+)?\s*=\s*["']([^"']+)["']/g;

export const IDENT_RE_G = /\b[A-Za-z_$][\w$]*\b/g;

const RENDERED_DIRECTIVES = new Set([
  "bind",
  "model",
  "if",
  "else-if",
  "show",
  "text",
  "html",
  "for",
]);

const renderedReferenceCache = new WeakMap<
  TemplateRootNode | ReadonlySet<TemplateElementNode>,
  NodeOf<"Identifier">[]
>();

// What a template expression sits in, for the positions that consume its value.
type TemplateContainer =
  | { type: "VExpressionContainer"; expression: Node }
  | { type: "VForExpression"; right: Node };

// The expression containers stand in for template positions that consume a value.
const templateContainers = new WeakMap<Node, TemplateContainer>();

export function templateParent(node: Node): Node | TemplateContainer | undefined {
  return parentOf(node) ?? templateContainers.get(node);
}

/** Whether a rendered template expression reads the script binding `name`. */
export function isRenderedTemplateName(
  ctx: RuleContext,
  name: string,
  member?: string,
  inactive?: ReadonlySet<TemplateElementNode>,
) {
  return getRenderedReferences(ctx, inactive).some((reference) => {
    if (reference.name !== name) return false;
    if (member === undefined) return true;
    const parent = templateParent(reference);
    return (
      parent?.type === "MemberExpression" &&
      parent.object === reference &&
      propertyKeyOrIndex(parent.property, parent.computed) === member
    );
  });
}

/** Identifiers that rendered template expressions read from script, skipping template locals. */
export function getRenderedReferences(
  ctx: RuleContext,
  inactive = EMPTY_BRANCHES,
  root = ctx.file.templateAst,
): NodeOf<"Identifier">[] {
  if (!root) return [];
  const key = inactive.size ? inactive : root;
  const cached = renderedReferenceCache.get(key);
  if (cached) return cached;
  const references: NodeOf<"Identifier">[] = [];
  const collect = (
    expression: TemplateExpressionNode | undefined,
    locals: Set<string>,
    container: (expression: Node) => TemplateContainer,
  ) => {
    const ast = expression && ctx.helpers.parseTemplateExpression(expression);
    if (!ast) return;
    templateContainers.set(ast, container(ast));
    for (const { id, mode } of templateExpressionReferences(ast))
      if (mode !== "w" && !locals.has(id.name)) references.push(id);
  };
  const expressionContainer = (expression: Node): TemplateContainer => ({
    type: "VExpressionContainer",
    expression,
  });
  const visitChildren = (parent: TemplateParentNode, locals: Set<string>) => {
    for (const child of parent.children) {
      if (child.type === TemplateNodeType.INTERPOLATION)
        collect(child.content, locals, expressionContainer);
      else if (child.type === TemplateNodeType.ELEMENT) visitElement(child, locals);
    }
  };
  const visitElement = (element: TemplateElementNode, outer: Set<string>) => {
    if (inactive.has(element)) return;
    const nuxtTime = NUXT_TIME_TAGS.has(element.tag);
    let locals = outer;
    for (const prop of element.props) {
      if (prop.type !== TemplateNodeType.DIRECTIVE) continue;
      const bindings = templateDirectiveBindings(prop);
      if (bindings.length) locals = new Set([...locals, ...bindings]);
    }
    for (const prop of element.props) {
      if (prop.type !== TemplateNodeType.DIRECTIVE || !RENDERED_DIRECTIVES.has(prop.name)) continue;
      // NuxtTime renders its own values without a mismatch, but its conditions still shape SSR markup.
      if (nuxtTime && !CONTROL_DIRECTIVES.has(prop.name)) continue;
      if (prop.name === "for")
        collect(prop.forParseResult?.source, outer, (right) => ({ type: "VForExpression", right }));
      // Vue evaluates conditionals before introducing same-element loop aliases.
      else
        collect(
          prop.exp,
          prop.name === "if" || prop.name === "else-if" ? outer : locals,
          expressionContainer,
        );
      if (prop.name === "bind" && prop.arg && !prop.arg.isStatic)
        collect(prop.arg, locals, expressionContainer);
    }
    if (nuxtTime) return;
    // SSR renders ClientOnly's own bindings and fallback slots, but not its default content.
    if (CLIENT_ONLY_TAGS.has(element.tag)) {
      const fallback = getServerFallbackSlot(element);
      if (fallback) visitElement(fallback, locals);
    } else visitChildren(element, locals);
  };
  visitChildren(root, new Set());
  renderedReferenceCache.set(key, references);
  return references;
}

export function getTemplateBlock(ctx: RuleContext) {
  return (
    // The handle types the descriptor as unknown; this reads only the template block's text and offset.
    (
      ctx.file.sfc?.descriptor as
        | { template?: { content: string; loc: { start: { offset: number } } } }
        | undefined
    )?.template
  );
}

export const CLIENT_ONLY_TAGS: ReadonlySet<string> = new Set(["ClientOnly", "client-only"]);

const NUXT_TIME_TAGS = new Set(["NuxtTime", "nuxt-time"]);

const CONTROL_DIRECTIVES = new Set(["if", "else-if", "show", "for"]);

function isServerFallbackSlot(element: TemplateElementNode) {
  return element.props.some(
    (prop) =>
      prop.type === TemplateNodeType.DIRECTIVE &&
      prop.name === "slot" &&
      ["fallback", "placeholder"].includes(prop.arg?.isStatic ? prop.arg.content : ""),
  );
}

/** Nuxt renders the fallback slot when present, otherwise the placeholder slot. */
function getServerFallbackSlot(element: TemplateElementNode) {
  const slots = element.children.filter(
    (child): child is TemplateElementNode =>
      child.type === TemplateNodeType.ELEMENT && isServerFallbackSlot(child),
  );
  return (
    slots.find((slot) =>
      slot.props.some(
        (prop) =>
          prop.type === TemplateNodeType.DIRECTIVE &&
          prop.name === "slot" &&
          prop.arg?.isStatic &&
          prop.arg.content === "fallback",
      ),
    ) ??
    slots.find((slot) =>
      slot.props.some(
        (prop) =>
          prop.type === TemplateNodeType.DIRECTIVE &&
          prop.name === "slot" &&
          prop.arg?.isStatic &&
          prop.arg.content === "placeholder",
      ),
    )
  );
}

/** Template text with subtrees that SSR does not hydrate from script values blanked out. */
export function getServerRenderedTemplateSource(
  ctx: RuleContext,
  inactive: ReadonlySet<TemplateElementNode>,
): string {
  const key = `nuxt:server-template:${ctx.file.path}:${ctx.file.hash}`;
  const cached = ctx.cache.get<string>(key);
  if (cached !== undefined) return cached;
  let value = getTemplateSource(ctx);
  const block = getTemplateBlock(ctx);
  const root = ctx.file.templateAst;
  if (
    block &&
    root &&
    (inactive.size || /<\s*(ClientOnly|client-only|NuxtTime|nuxt-time)\b/.test(value))
  ) {
    const offset = block.loc.start.offset;
    const blank = (node: { loc: { start: { offset: number }; end: { offset: number } } }) => {
      const start = node.loc.start.offset - offset;
      const end = node.loc.end.offset - offset;
      value = value.slice(0, start) + " ".repeat(end - start) + value.slice(end);
    };
    const visit = (parent: TemplateParentNode) => {
      if (parent.type === TemplateNodeType.ELEMENT && inactive.has(parent)) {
        blank(parent);
        return;
      }
      for (const child of parent.children) {
        if (child.type !== TemplateNodeType.ELEMENT) continue;
        if (inactive.has(child) || NUXT_TIME_TAGS.has(child.tag)) blank(child);
        else if (CLIENT_ONLY_TAGS.has(child.tag)) {
          const fallback = getServerFallbackSlot(child);
          for (const slot of child.children)
            if (slot !== fallback) blank(slot);
            else visit(slot);
        } else visit(child);
      }
    };
    visit(root);
  }
  ctx.cache.set(key, value);
  return value;
}

export function getTemplateSource(ctx: RuleContext): string {
  const key = `nuxt:template:${ctx.file.hash}`;
  const cached = ctx.cache.get<string>(key);
  if (cached !== undefined) return cached;
  const value = getTemplateBlock(ctx)?.content ?? "";
  ctx.cache.set(key, value);
  return value;
}

export function getTemplateBoundIdentifiers(ctx: RuleContext): Set<string> {
  const key = `nuxt:template-refs:${ctx.file.hash}`;
  const cached = ctx.cache.get<Set<string>>(key);
  if (cached) return cached;
  const set = new Set<string>();
  for (const match of getTemplateSource(ctx).matchAll(TEMPLATE_DIRECTIVE_RE_G)) {
    for (const id of match[1].matchAll(IDENT_RE_G)) set.add(id[0]);
  }
  ctx.cache.set(key, set);
  return set;
}
