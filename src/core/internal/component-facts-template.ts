// Walks the template of a component once and records its roots, usages, slot outlets, dynamic
// renders and the script names the template references.
import type {
  ComponentFacts,
  ComponentRootBranch,
  ComponentSlotHost,
  ComponentUsageFact,
  SourceRange,
  TemplateChildNode,
  TemplateDirectiveNode,
  TemplateElementNode,
  TemplateRootNode,
} from "../primitives.js";
import {
  attributeMayHide,
  bindDirectiveMayHide,
  bindingVnodeKey,
} from "./component-facts-bindings.js";
import { bindingMaySet, camelize, tagCandidates } from "./component-facts.js";
import type { RangeOf } from "./component-facts.js";
import type { setupComponentLookups } from "./component-facts-script.js";
import {
  findTemplateDirective,
  parseTemplateExpression,
  TemplateNodeType,
  templateDirectiveBindings,
  templateRoots,
} from "./template.js";

const BUILT_IN_COMPONENTS = new Set([
  "component",
  "transition",
  "transitiongroup",
  "keepalive",
  "teleport",
  "suspense",
]);
const CONDITIONAL_DIRECTIVES = new Set(["if", "else-if", "else", "show"]);
// A `<template>` with one of these renders markup of its own.
const TEMPLATE_STRUCTURE_DIRECTIVES = new Set(["if", "else-if", "else", "for"]);
// Closed until the user opens them.
const CLOSED_ELEMENTS = new Set(["dialog", "details"]);
const MEMBER_PATH = String.raw`[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*`;
const COMPARISON = new RegExp(
  String.raw`(?<![\w$.])(${MEMBER_PATH})\s*(?:===|!==|==|!=)\s*(${MEMBER_PATH})(?![\w$(\[])`,
  "g",
);
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;

type ElementProp = TemplateElementNode["props"][number];

interface TemplateWalk {
  facts: ComponentFacts;
  references: Set<string>;
  lookups: ReturnType<typeof setupComponentLookups>;
  rangeOf: RangeOf;
  visitAttribute: (name: string, value: string | undefined, start: number, end: number) => void;
}

/** Where a template node sits: what encloses it and whether it always renders. */
interface WalkPlace {
  scope: string[];
  inFor: boolean;
  conditional: boolean;
  parent: ComponentUsageFact["parent"];
  host?: ComponentSlotHost;
  builtInHosts: string[];
  wrappers: ComponentUsageFact["wrappers"];
}

/** What an element adds to the place of its own props, directives and children. */
interface ElementPlace {
  /** Names in scope for the element's own props: those of its `v-for`. */
  scope: string[];
  /** Names in scope for its children: also those of its `v-slot`. */
  childScope: string[];
  inFor: boolean;
  conditional: boolean;
}

/** A dynamic `<component :is>`: whether its target is a literal, and the import it tracks. */
interface DynamicTarget {
  prop: ElementProp | undefined;
  literal: boolean;
  tracked: string | undefined;
}

export function walkComponentTemplate(
  facts: ComponentFacts,
  root: TemplateRootNode,
  references: Set<string>,
  lookups: TemplateWalk["lookups"],
  rangeOf: RangeOf,
  visitAttribute: TemplateWalk["visitAttribute"],
): void {
  const walk: TemplateWalk = { facts, references, lookups, rangeOf, visitAttribute };
  for (const node of templateRoots(root)) {
    if (node.type === "comment") continue;
    const branches =
      node.type === "text"
        ? [{ kind: "text" as const, range: locRange(rangeOf, node.node) }]
        : node.branches.map((branch) => rootBranch(branch, rangeOf));
    facts.roots.push({ branches });
  }
  facts.rootNodes = facts.roots.length;
  for (const child of root.children)
    walkChild(walk, child, {
      scope: [],
      inFor: false,
      conditional: false,
      parent: undefined,
      builtInHosts: [],
      wrappers: [],
    });
}

function rootBranch(element: TemplateElementNode, rangeOf: RangeOf): ComponentRootBranch {
  const range = locRange(rangeOf, element);
  if (findTemplateDirective(element, "for")) return { kind: "fragment", range };
  if (element.tagType === 0) return { kind: "element", tag: element.tag, range };
  if (element.tagType === 1) return { kind: "component", tag: element.tag, range };
  return { kind: element.tagType === 2 ? "slot" : "fragment", range };
}

function locRange(rangeOf: RangeOf, node: TemplateChildNode): SourceRange {
  return rangeOf(node.loc.start.offset, node.loc.end.offset);
}

function walkChild(walk: TemplateWalk, node: TemplateChildNode, place: WalkPlace): void {
  if (node.type === TemplateNodeType.TEXT) {
    if (node.content.trim()) walk.facts.ownMarkup = true;
    return;
  }
  if (node.type === TemplateNodeType.INTERPOLATION) {
    walk.facts.ownMarkup = true;
    readExpression(walk, node.content.content);
    return;
  }
  if (node.type !== TemplateNodeType.ELEMENT) return;
  walkElement(walk, node, place);
}

function walkElement(walk: TemplateWalk, element: TemplateElementNode, place: WalkPlace): void {
  const { parent, wrappers } = place;
  const own = elementPlace(element, place);
  const kind = elementKind(element);
  if (kind === "markup") walk.facts.ownMarkup = true;
  const dynamic = readDynamicRender(walk, element, own.scope, wrappers);
  const here = {
    inFor: own.inFor,
    conditional: own.conditional,
    ...(place.host && { host: place.host }),
    builtInHosts: place.builtInHosts,
  };
  const usage =
    kind === "component"
      ? createUsage(walk, element, own.scope, here, parent, wrappers)
      : undefined;
  if (kind === "slot")
    walk.facts.slotOutlets.push({
      name: slotOutletName(element),
      ...here,
      range: locRange(walk.rangeOf, element),
    });
  for (const prop of element.props) readProp(walk, { element, kind, usage, dynamic }, prop);
  const usageIndex = walk.facts.usages.length;
  if (usage) walk.facts.usages.push(usage);
  const builtIn = element.tagType === 1 && kind === "markup";
  const childPlace: WalkPlace = {
    scope: own.childScope,
    inFor: own.inFor,
    // Fallback content of a <slot> renders only when the caller passes nothing.
    conditional: own.conditional || kind === "slot",
    parent:
      element.tagType === 3
        ? parent
        : {
            tag: element.tag,
            element: element.tagType === 0,
            ...(element.ns !== 0 && { foreign: true as const }),
          },
    wrappers: childWrappers(walk, element, own.scope, place),
    ...(place.host && { host: place.host }),
    builtInHosts: builtIn ? [...place.builtInHosts, element.tag] : place.builtInHosts,
  };
  const ownSlot = slotName(findTemplateDirective(element, "slot"));
  for (const child of element.children) {
    const slot = child.type === TemplateNodeType.ELEMENT ? slotTemplateName(child) : undefined;
    if (usage)
      walkChild(walk, child, {
        ...childPlace,
        host: {
          usage: usageIndex,
          slot: slot === undefined ? (ownSlot === undefined ? "default" : ownSlot) : slot,
        },
      });
    else if (builtIn && slot !== undefined && slot !== "default")
      walkChild(walk, child, { ...childPlace, conditional: true });
    else walkChild(walk, child, childPlace);
  }
}

/** The scopes an element's `v-for` and `v-slot` open, and whether it may not render. */
function elementPlace(element: TemplateElementNode, place: WalkPlace): ElementPlace {
  let scope = place.scope;
  let inFor = place.inFor;
  let conditional = place.conditional;
  for (const prop of element.props) {
    if (prop.type !== TemplateNodeType.DIRECTIVE) continue;
    if (prop.name === "for" && prop.forParseResult) {
      scope = [...place.scope, ...templateDirectiveBindings(prop)];
      inFor = true;
    }
    if (CONDITIONAL_DIRECTIVES.has(prop.name)) conditional = true;
  }
  if (mayHide(element)) conditional = true;
  let childScope = scope;
  for (const prop of element.props) {
    if (prop.type === TemplateNodeType.DIRECTIVE && prop.name === "slot" && prop.exp)
      childScope = [...childScope, ...identifiers(prop.exp.content)];
  }
  return { scope, childScope, inFor, conditional };
}

function isExplicitDynamic(element: TemplateElementNode): boolean {
  return element.tagType === 1 && (element.tag === "component" || element.tag === "Component");
}

/** The `is` of a component: `is="x"`, `:is="x"`. */
function findIsProp(element: TemplateElementNode): ElementProp | undefined {
  if (element.tagType !== 1) return undefined;
  return element.props.find((prop) =>
    prop.type === TemplateNodeType.ATTRIBUTE
      ? prop.name === "is"
      : prop.name === "bind" && prop.arg?.isStatic === true && prop.arg.content === "is",
  );
}

/** Records the target of a `<component is>` or `<component :is>` as a dynamic render. */
function readDynamicRender(
  walk: TemplateWalk,
  element: TemplateElementNode,
  scope: string[],
  wrappers: ComponentUsageFact["wrappers"],
): DynamicTarget {
  const prop = isExplicitDynamic(element) ? findIsProp(element) : undefined;
  if (!prop) return { prop, literal: false, tracked: undefined };
  if (prop.type === TemplateNodeType.ATTRIBUTE) {
    if (prop.value) walk.facts.dynamicRenders.push({ wrappers, name: prop.value.content });
    return { prop, literal: false, tracked: undefined };
  }
  const target = prop.exp && parseTemplateExpression(prop.exp);
  const identifier = target?.type === "Identifier" ? target.name : !prop.exp ? "is" : undefined;
  const binding = identifier && !scope.includes(identifier) ? identifier : undefined;
  const name =
    target?.type === "Literal" && typeof target.value === "string" ? target.value : undefined;
  walk.facts.dynamicRenders.push({ wrappers, binding, name });
  const tracked =
    binding &&
    (walk.lookups.has(binding) || walk.facts.imports.some((item) => item.local === binding))
      ? binding
      : undefined;
  return { prop, literal: name !== undefined, tracked };
}

interface PropContext {
  element: TemplateElementNode;
  kind: ReturnType<typeof elementKind>;
  usage: ComponentUsageFact | undefined;
  dynamic: DynamicTarget;
}

/** Reads one attribute or directive of an element into the facts. */
function readProp(walk: TemplateWalk, context: PropContext, prop: ElementProp): void {
  const { kind, usage, dynamic } = context;
  if (prop.type === TemplateNodeType.ATTRIBUTE) {
    walk.visitAttribute(prop.name, prop.value?.content, prop.loc.start.offset, prop.loc.end.offset);
    usage?.attributes.push({
      name: prop.name,
      value: prop.value?.content,
      range: walk.rangeOf(prop.loc.start.offset, prop.loc.end.offset),
    });
    return;
  }
  const isDynamicIs = prop === dynamic.prop;
  if (prop.name === "for" || prop.name === "slot") readLookupReferences(walk, prop.exp?.content);
  if (prop.exp && prop.name !== "for" && prop.name !== "slot" && !(isDynamicIs && dynamic.literal))
    readExpression(walk, prop.exp.content, isDynamicIs ? dynamic.tracked : undefined);
  if (prop.name === "bind" && !prop.exp && prop.arg?.isStatic && !isDynamicIs) {
    const name = camelize(prop.arg.content);
    if (walk.lookups.has(name)) walk.references.add(name);
  }
  if (prop.name === "for" && prop.forParseResult)
    readExpression(walk, prop.forParseResult.source.content);
  if (prop.arg && !prop.arg.isStatic) readExpression(walk, prop.arg.content);
  if (kind === "template" && TEMPLATE_STRUCTURE_DIRECTIVES.has(prop.name))
    walk.facts.ownMarkup = true;
  if (usage) readUsageDirective(walk, usage, prop);
}

/** The wrappers in effect for the children of an element: a component, `<slot>`, or built-in. */
function childWrappers(
  walk: TemplateWalk,
  element: TemplateElementNode,
  scope: string[],
  place: WalkPlace,
): ComponentUsageFact["wrappers"] {
  const { parent, wrappers } = place;
  const isComponent = element.tagType === 1;
  const explicitDynamic = isExplicitDynamic(element);
  const slot = findTemplateDirective(element, "slot");
  const defaultSlot = !slot?.arg || (slot.arg.isStatic && slot.arg.content === "default");
  if (isComponent || element.tagType === 2) {
    const isProp = findIsProp(element);
    const staticOverride =
      !explicitDynamic && isProp?.type === TemplateNodeType.ATTRIBUTE
        ? isProp.value?.content
        : undefined;
    const renderTag = staticOverride?.startsWith("vue:") ? staticOverride.slice(4) : element.tag;
    if (walk.lookups.size && isComponent && !explicitDynamic) {
      for (const name of tagCandidates(renderTag.split(".").at(0) ?? renderTag))
        if (walk.lookups.has(name)) walk.references.add(name);
    }
    return [
      ...wrappers,
      {
        tag: element.tag,
        renderTag,
        offset: element.loc.start.offset,
        defaultSlot,
        shadowed:
          tagCandidates(renderTag).some((tag) => scope.includes(tag)) ||
          element.props.some(
            (prop) => prop.type !== TemplateNodeType.ATTRIBUTE && prop.name === "is",
          ),
      },
    ];
  }
  if (element.tagType === 3 && slot && !defaultSlot && !parent?.element) {
    const wrapper = wrappers.at(-1);
    if (wrapper && wrapper.tag === parent?.tag)
      return [...wrappers.slice(0, -1), { ...wrapper, defaultSlot: false }];
  }
  return wrappers;
}

/**
 * Whether an element or component usage may render without showing its content: a closed native
 * element, a `hidden` or `popover` attribute, inline style, or a potentially hiding class or spread.
 */
function mayHide(element: TemplateElementNode): boolean {
  if (element.tagType === 0 && CLOSED_ELEMENTS.has(element.tag.toLowerCase())) return true;
  if (element.tagType !== 0 && elementKind(element) !== "component") return false;
  return element.props.some((prop) =>
    prop.type === TemplateNodeType.ATTRIBUTE ? attributeMayHide(prop) : bindDirectiveMayHide(prop),
  );
}

/** The slot a `<template v-slot>` fills: its static name, null when dynamic, undefined if none. */
function slotTemplateName(element: TemplateElementNode): string | null | undefined {
  if (element.tagType !== 3) return undefined;
  return slotName(findTemplateDirective(element, "slot"));
}

function slotName(slot: TemplateDirectiveNode | undefined): string | null | undefined {
  if (!slot) return undefined;
  if (!slot.arg) return "default";
  return slot.arg.isStatic ? slot.arg.content : null;
}

function slotOutletName(element: TemplateElementNode): string | null {
  let name = "default";
  for (const prop of element.props) {
    if (prop.type === TemplateNodeType.ATTRIBUTE && prop.name === "name")
      name = prop.value?.content || "default";
    if (
      prop.type === TemplateNodeType.DIRECTIVE &&
      prop.name === "bind" &&
      (prop.arg
        ? !prop.arg.isStatic || prop.arg.content === "name"
        : bindingMaySet(prop.exp?.content ?? "", ["name"]))
    )
      return null;
  }
  return name;
}

function elementKind(element: TemplateElementNode): "component" | "markup" | "slot" | "template" {
  if (element.tagType === 2) return "slot";
  if (element.tagType === 3) return "template";
  if (element.tagType !== 1) return "markup";
  return BUILT_IN_COMPONENTS.has(element.tag.replaceAll("-", "").toLowerCase())
    ? "markup"
    : "component";
}

function createUsage(
  walk: TemplateWalk,
  element: TemplateElementNode,
  scope: string[],
  place: Pick<ComponentUsageFact, "inFor" | "conditional" | "host" | "builtInHosts">,
  parent: ComponentUsageFact["parent"],
  wrappers: ComponentUsageFact["wrappers"],
): ComponentUsageFact {
  const start = element.loc.start.offset + 1;
  return {
    ...(parent && { parent }),
    tag: element.tag,
    range: walk.rangeOf(start, start + element.tag.length),
    attributes: [],
    bindings: [],
    spreads: [],
    listeners: [],
    directives: [],
    wrappers,
    hasSlotContent: element.children.some(
      (child) =>
        child.type !== TemplateNodeType.COMMENT &&
        (child.type !== TemplateNodeType.TEXT || child.content.trim() !== ""),
    ),
    scope,
    ...place,
  };
}

function readUsageDirective(
  walk: TemplateWalk,
  usage: ComponentUsageFact,
  prop: TemplateDirectiveNode,
): void {
  const range = walk.rangeOf(prop.loc.start.offset, prop.loc.end.offset);
  const expression = prop.exp?.content.trim() ?? "";
  const argument = prop.arg?.isStatic ? prop.arg.content : undefined;
  if (prop.name === "bind" || prop.name === "on") {
    if (prop.arg && argument === undefined) {
      usage.spreads.push({ directive: prop.name, expression: `[${prop.arg.content}]`, range });
      return;
    }
    if (argument === undefined) {
      usage.spreads.push({ directive: prop.name, expression, range });
      return;
    }
    const modifiers = prop.modifiers.map((modifier) => modifier.content);
    if (prop.name === "bind") {
      usage.bindings.push({
        name: argument,
        rawName: prop.rawName ?? prop.loc.source.split(/[\s=]/, 1).at(0),
        vnodeKey: bindingVnodeKey(argument, modifiers),
        expression: expression || argument,
        range,
      });
      return;
    }
    usage.listeners.push({
      event: argument,
      modifiers,
      vnodeKey: listenerKey(argument, modifiers),
      expression: expression || undefined,
      range,
    });
    return;
  }
  if (prop.name === "model") {
    if (prop.arg && argument === undefined) {
      usage.spreads.push({ directive: "bind", expression: `[${prop.arg.content}]`, range });
      return;
    }
    usage.bindings.push({
      name: argument ?? "modelValue",
      vnodeKey: argument ?? "modelValue",
      expression,
      model: true,
      modifiers: prop.modifiers.length > 0,
      modifiersKey: prop.modifiers.length
        ? argument
          ? `${argument}Modifiers`
          : "modelModifiers"
        : undefined,
      range,
    });
    return;
  }
  usage.directives.push(prop.name);
}

function listenerKey(event: string, modifiers: string[]): string {
  const name = event.startsWith("vue:") ? `vnode-${event.slice(4)}` : event;
  let key = name ? `on${capitalize(camelize(name))}` : "";
  if (key.toLowerCase() === "onclick") {
    if (modifiers.includes("right")) key = "onContextmenu";
    else if (modifiers.includes("middle")) key = "onMouseup";
  }
  return (
    key +
    modifiers
      .filter((modifier) => ["once", "capture", "passive"].includes(modifier))
      .map(capitalize)
      .join("")
  );
}

export function capitalize(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function readExpression(
  walk: TemplateWalk,
  content: string | undefined,
  trackedImport?: string,
): void {
  if (!content) return;
  if (!trackedImport) readLookupReferences(walk, content);
  for (const name of content.match(IDENTIFIER) ?? []) {
    if (name === "$attrs") walk.facts.readsAttrs = true;
    if (name !== trackedImport) walk.references.add(name);
  }
  if (!content.includes("==") && !content.includes("!=")) return;
  for (const [, left, right] of content.matchAll(COMPARISON))
    walk.facts.comparisons.push({
      left: left.replaceAll("?.", "."),
      right: right.replaceAll("?.", "."),
      in: "template",
    });
}

function readLookupReferences(walk: TemplateWalk, content: string | undefined): void {
  if (!content || !walk.lookups.size) return;
  const names = content.includes("\\u")
    ? walk.lookups.keys()
    : (content.match(/[$_\p{ID_Start}][$\p{ID_Continue}‌‍]*/gu) ?? []);
  for (const name of names) if (walk.lookups.has(name)) walk.references.add(name);
}

function identifiers(content: string | undefined): string[] {
  if (!content) return [];
  return [...new Set(content.match(IDENTIFIER) ?? [])];
}
