import type { SourceCode } from "eslint";
import type { AST } from "vue-eslint-parser";
import { isNode, isNodeOf, type NodeOf } from "../../../core/ast.js";
import type { RuleContext } from "../../../core/index.js";
import { TemplateNodeType, walkTemplate } from "../../../core/internal/template.js";
import { parseRgb, samePaint } from "./paint.js";
import type { LintNode } from "./shadcn-lint.js";

const svgPaint = /^(?:fill|stroke|color|stop-?color|flood-?color|lighting-?color)$/i;
const noPaint = /^(?:none|transparent)$/i;

/** currentColor fits only an `<svg>` that paints one color outside its masks. */
export function attributeFix(
  ctx: RuleContext,
  data: Partial<Record<string, string>> | undefined,
  evidence: SvgPaintEvidence | undefined,
  offset: number,
  bomOffset: number,
): string | undefined {
  if (!data?.attribute || !data.value) return undefined;
  const { attribute, value } = data;
  const rgb = parseRgb(value);
  const percent = opacityPercent(rgb?.[3]);
  const mix = (variable: string) => `color-mix(in srgb, ${variable} ${percent}, transparent)`;
  const variable = percent
    ? `${mix("var(--color-<name>)")}, where --color-<name> is an opaque theme variable with the same color`
    : "a theme variable with the same color, declaring --color-<name> in the theme stylesheet if none exists";
  const twins = rgb
    ? (evidence?.paints ?? []).filter((paint) => {
        if (offset >= paint.start && offset < paint.end) return false;
        const other = parseRgb(paint.value);
        return other && samePaint(rgb, other);
      })
    : [];
  const lines = [...new Set(twins.map((paint) => lineAt(ctx.file.text, paint.start + bomOffset)))];
  const shared = lines.length
    ? ` Use the same variable for the other paint attributes set to ${value} on line${lines.length === 1 ? "" : "s"} ${lines.join(", ")}, so they stay matched.`
    : "";
  const multicolor =
    evidence &&
    [...evidence.values].some((other) => {
      if (other.toLowerCase() === value.toLowerCase()) return false;
      const otherRgb = parseRgb(other);
      return !rgb || !otherRgb || !samePaint(rgb, otherRgb);
    });
  if (evidence?.values.size && !evidence.unknown && !multicolor && !percent)
    return `Use currentColor with a text color class, or ${variable}.${shared}`;
  const reason = evidence?.unknown
    ? " Doctor could not establish that the <svg> paints a single color, so change only this paint."
    : multicolor
      ? " The <svg> paints several colors, so currentColor would give its shapes the same color."
      : "";
  return `Replace ${attribute}="${value}" on this shape with ${variable}.${shared}${reason}`;
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (
    let index = text.indexOf("\n");
    index !== -1 && index < offset;
    index = text.indexOf("\n", index + 1)
  )
    line++;
  return line;
}

type SvgPaint = SourceSpan & { value: string };
export interface SvgPaintEvidence {
  paints: SvgPaint[];
  values: Set<string>;
  unknown: boolean;
}
const svgPaintCache = new WeakMap<object, SvgPaintEvidence>();
const fillableSvgTag = /^(?:circle|ellipse|path|polygon|polyline|rect|text|textpath|tspan)$/i;
const svgContainerTag =
  /^(?:svg|g|a|switch|line|defs|mask|clippath|title|desc|metadata|lineargradient|radialgradient|stop)$/i;

type SvgAttribute =
  | AST.VAttribute
  | AST.VDirective
  | NodeOf<"JSXAttribute">
  | NodeOf<"JSXSpreadAttribute">;

function tagName(element: LintNode): string | undefined {
  if (element.type === "VElement") return element.name;
  if (element.type === "JSXElement" && element.openingElement.name.type === "JSXIdentifier")
    return element.openingElement.name.name;
  return undefined;
}

/**
 * The attribute's static name. Undefined for a spread or a `v-bind` whose name is not static, and
 * null for any other attribute without a plain name, such as `v-on` or `xlink:href` in JSX.
 */
function attributeName(attr: SvgAttribute): string | null | undefined {
  if (attr.type === "JSXSpreadAttribute") return undefined;
  if (attr.type === "JSXAttribute")
    return attr.name.type === "JSXIdentifier" ? attr.name.name : null;
  if (!attr.directive) return attr.key.name;
  if (attr.key.name.name !== "bind") return null;
  return attr.key.argument?.type === "VIdentifier" ? attr.key.argument.name : undefined;
}

function attributeValue(attr: SvgAttribute): string | undefined {
  if (attr.type === "JSXSpreadAttribute") return undefined;
  if (attr.type === "JSXAttribute")
    return staticValue(
      attr.value?.type === "JSXExpressionContainer" ? attr.value.expression : attr.value,
    );
  if (!attr.directive) return attr.value?.value;
  return staticValue(attr.value?.expression ?? attr.value);
}

function staticValue(node: LintNode | null | undefined): string | undefined {
  if (node?.type === "TemplateLiteral")
    return node.expressions.length ? undefined : (node.quasis.at(0)?.value.cooked ?? undefined);
  if (node?.type === "Literal" || node?.type === "VLiteral")
    return typeof node.value === "string" ? node.value : undefined;
  return undefined;
}

// ESLint parsers set `range` on every node; oxc's types mark it optional because oxc sets it only
// when asked.
function rangeOf(node: { range?: [number, number] }): [number, number] {
  return node.range!;
}

function isLintNode(value: unknown): value is LintNode {
  return isNode(value);
}

export function svgPaintsOf(
  node: LintNode | undefined,
  visitorKeys: SourceCode["visitorKeys"],
): SvgPaintEvidence | undefined {
  let svg: LintNode | undefined;
  for (let parent = node?.parent; parent; parent = parent.parent) {
    if (tagName(parent) === "svg") svg = parent;
  }
  if (!svg) return undefined;
  const cached = svgPaintCache.get(svg);
  if (cached) return cached;
  const evidence: SvgPaintEvidence = { paints: [], values: new Set(), unknown: false };
  const addPaint = (value: string) => {
    if (!noPaint.test(value) && parseRgb(value)?.[3] !== 0) evidence.values.add(value);
  };
  const visit = (child: LintNode | null | undefined, inheritedFill: string): void => {
    if (!child) return;
    const element = tagName(child);
    if (element === "mask") return;
    let fill = inheritedFill;
    if (child.type === "VElement" || child.type === "JSXElement") {
      if (!element || (!fillableSvgTag.test(element) && !svgContainerTag.test(element)))
        evidence.unknown = true;
      const attrs: SvgAttribute[] =
        child.type === "VElement" ? child.startTag.attributes : child.openingElement.attributes;
      for (const attr of attrs) {
        const name = attributeName(attr);
        if (typeof name !== "string") {
          if (name === undefined) evidence.unknown = true;
          continue;
        }
        if (/^(?:style|class|classname)$/i.test(name)) evidence.unknown = true;
        if (!svgPaint.test(name)) continue;
        const value = attributeValue(attr)?.trim();
        if (!value || /^(?:url\(|var\(|initial$|unset$|revert)/i.test(value)) {
          evidence.unknown = true;
          continue;
        }
        if (value.toLowerCase() === "inherit") continue;
        if (name.toLowerCase() === "fill") fill = value;
        else addPaint(value);
        if (!noPaint.test(value) && parseRgb(value)?.[3] !== 0) {
          const [start, end] = rangeOf(attr);
          evidence.paints.push({ start, end, value });
        }
      }
      if (element && fillableSvgTag.test(element)) addPaint(fill);
      for (const nested of child.children) visit(nested, fill);
      return;
    }
    if (child.type === "JSXExpressionContainer" || child.type === "VExpressionContainer")
      evidence.unknown = true;
    // The parser's keys can leave out node types it does not produce.
    const keys = Object.hasOwn(visitorKeys, child.type) ? visitorKeys[child.type] : [];
    for (const key of keys) {
      const children: unknown = Reflect.get(child, key);
      for (const nested of Array.isArray(children) ? children : [children])
        visit(isLintNode(nested) ? nested : undefined, fill);
    }
  };
  visit(svg, "black");
  svgPaintCache.set(svg, evidence);
  return evidence;
}

export interface SourceSpan {
  start: number;
  end: number;
}

interface SvgGradient extends SourceSpan {
  /** The id as call sites spell it inside `url(#...)`, such as `fade` or `${id}-fade`. */
  id: string;
}

const gradientTags = new Set(["linearGradient", "radialGradient"]);
const paintAttribute = /^(?:fill|stroke|style|(?:xlink:?)?href)$/i;
const fragmentUrl = /^\s*url\(\s*(['"]?)#(.+?)\1\s*\)\s*$/i;

/**
 * The source spans of `<mask>` elements in the file's Vue template or JSX, and of gradients that
 * only masks reference, since a mask reads luminance and never paints those colors.
 */
export function svgMasks(ctx: RuleContext): SourceSpan[] {
  const text = ctx.file.text;
  if (!text.includes("<mask")) return [];
  const masks: SourceSpan[] = [];
  const gradients: SvgGradient[] = [];
  const references: (SourceSpan & { name: string; value: string; id?: string })[] = [];
  // An object, so the closures' writes stay visible to the type checker.
  const state = { ambiguous: false };
  const attribute = (
    name: string,
    source: string | undefined,
    bound: boolean,
    span: SourceSpan,
  ) => {
    if (name === "id" || !source) return;
    const value = bound ? /^`([^`\\]*)`$/.exec(source.trim())?.[1] : source;
    if (value === undefined) {
      state.ambiguous ||= paintAttribute.test(name);
      return;
    }
    if (/^(?:xlink:?)?href$/i.test(name) && value.includes("#")) state.ambiguous = true;
    if (paintAttribute.test(name) && /[\\%]/.test(value) && /url|\\/i.test(value))
      state.ambiguous = true;
    if (value.includes("#"))
      references.push({ name, value, id: fragmentUrl.exec(value)?.[2], ...span });
  };
  const template = ctx.file.sfc?.getTemplateAst();
  if (template) {
    walkTemplate(template, (node) => {
      if (node.type !== TemplateNodeType.ELEMENT) return;
      const span = { start: node.loc.start.offset, end: node.loc.end.offset };
      if (node.ns === 1 && node.tag === "mask") masks.push(span);
      let id: string | undefined;
      for (const prop of node.props) {
        const range = { start: prop.loc.start.offset, end: prop.loc.end.offset };
        if (prop.type === TemplateNodeType.ATTRIBUTE) {
          if (prop.name === "id") id = prop.value?.content;
          attribute(prop.name, prop.value?.content, false, range);
        } else if (prop.name === "bind") {
          if (!prop.arg?.isStatic) state.ambiguous = true;
          else {
            if (prop.arg.content === "id") id = boundId(prop.exp?.content);
            attribute(prop.arg.content, prop.exp?.content, true, range);
          }
        } else if (prop.name === "html") {
          state.ambiguous = true;
        }
      }
      if (id && node.ns === 1 && gradientTags.has(node.tag)) gradients.push({ id, ...span });
    });
  } else {
    const visit = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) visit(child);
        return;
      }
      if (isNodeOf(node, "JSXElement")) {
        const { start, end } = node;
        const name =
          node.openingElement.name.type === "JSXIdentifier"
            ? node.openingElement.name.name
            : undefined;
        if (name === "mask") masks.push({ start, end });
        let id: string | undefined;
        for (const prop of node.openingElement.attributes) {
          if (prop.type === "JSXSpreadAttribute") {
            state.ambiguous = true;
            continue;
          }
          const propName = jsxAttributeName(prop);
          if (propName === "dangerouslySetInnerHTML") {
            state.ambiguous = true;
            continue;
          }
          const expression =
            prop.value?.type === "JSXExpressionContainer" ? prop.value.expression : undefined;
          const source = expression
            ? text.slice(expression.start, expression.end)
            : prop.value?.type === "Literal"
              ? prop.value.value
              : undefined;
          if (propName === "id") id = expression ? boundId(source) : source;
          attribute(propName, source, !!expression, { start: prop.start, end: prop.end });
        }
        if (id && name && gradientTags.has(name)) gradients.push({ id, start, end });
      }
      for (const [key, value] of Object.entries(node))
        if (key !== "parent" && value && typeof value === "object") visit(value);
    };
    visit(ctx.file.scriptAst);
  }
  if (state.ambiguous || !masks.length || /<style[\s>]/i.test(text)) return masks;
  const maskGradients: SourceSpan[] = [];
  for (const gradient of gradients) {
    const fragment = `#${gradient.id}`;
    const uses = references.filter((reference) => reference.value.includes(fragment));
    if (
      !uses.length ||
      uses.some(
        (reference) =>
          reference.id !== gradient.id ||
          !/^(?:fill|stroke)$/.test(reference.name) ||
          !masks.some((mask) => reference.start >= mask.start && reference.end <= mask.end),
      )
    )
      continue;
    let unaccounted = false;
    for (let at = text.indexOf(fragment); at !== -1; at = text.indexOf(fragment, at + 1)) {
      if (uses.some((use) => at >= use.start && at + fragment.length <= use.end)) continue;
      unaccounted = true;
      break;
    }
    if (!unaccounted) maskGradients.push(gradient);
  }
  return [...masks, ...maskGradients];
}

/** A JSX attribute's name as `svgMasks` reads it. Every `xlink:` attribute counts as `xlink:href`. */
function jsxAttributeName(prop: NodeOf<"JSXAttribute">): string {
  const { name } = prop;
  if (name.type === "JSXIdentifier") return name.name;
  return name.namespace.name === "xlink"
    ? "xlink:href"
    : `${name.namespace.name}:${name.name.name}`;
}

/** A bound id as `url(#...)` spells it: the body of a template literal, or `${expression}`. */
function boundId(expression: string | undefined): string | undefined {
  const source = expression?.trim();
  if (!source) return undefined;
  if (/^`[^`]*`$/.test(source)) return source.slice(1, -1);
  return /^[\w$.]+$/.test(source) ? `\${${source}}` : undefined;
}

export function opacityPercent(alpha: number | undefined): string | undefined {
  return alpha !== undefined && alpha < 1 ? `${Number((alpha * 100).toPrecision(15))}%` : undefined;
}
