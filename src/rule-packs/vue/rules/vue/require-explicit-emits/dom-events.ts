import type {
  TemplateDirectiveNode,
  TemplateElementNode,
  TemplateRootNode,
} from "../../../../../core/index.js";
import {
  findTemplateDirective,
  templateDirectiveBindings,
  TemplateNodeType,
} from "../../../../../core/rule-authoring.js";
import { camelize } from "../../../../../core/internal/component-facts.js";
import { readHandler, type EmitCall } from "./handler.js";
import { capitalize } from "../../../../../core/internal/component-facts-template.js";
import { fallthroughEvent, hyphenate } from "./names.js";

// Native events a user action fires, and whether they bubble. Names such as `select`, `scroll` or
// `close` are common custom events, so they stay off the list.
const NATIVE_EVENTS = new Map<string, boolean>([
  ...[
    "click",
    "dblclick",
    "auxclick",
    "contextmenu",
    "mousedown",
    "mouseup",
    "mousemove",
    "mouseover",
    "mouseout",
    "pointerdown",
    "pointerup",
    "pointermove",
    "pointerover",
    "pointerout",
    "touchstart",
    "touchend",
    "touchmove",
    "wheel",
    "keydown",
    "keyup",
    "keypress",
    "focusin",
    "focusout",
    "input",
    "change",
    "submit",
    "reset",
  ].map((name) => [name, true] as const),
  ...["mouseenter", "mouseleave", "focus", "blur", "load", "error"].map(
    (name) => [name, false] as const,
  ),
]);

// Built-in directives that never add a DOM listener which could stop propagation.
const BUILT_IN_DIRECTIVES = new Set([
  "bind",
  "on",
  "if",
  "else",
  "else-if",
  "for",
  "show",
  "model",
  "text",
  "html",
  "slot",
  "once",
  "memo",
  "cloak",
]);
// Built-ins that render their default slot in place, so slot elements stay in the root's DOM.
const IN_PLACE_COMPONENTS = new Set(["Transition", "transition"]);

export interface DomTree {
  /** Native elements the root renders into its own DOM, in document order. */
  native: TemplateElementNode[];
  parents: Map<TemplateElementNode, TemplateElementNode>;
}

/** The template's only root, when it is a native element that inherits attrs. */
export function singleNativeRoot(root: TemplateRootNode): TemplateElementNode | undefined {
  const nodes = root.children.filter((child) => child.type !== TemplateNodeType.COMMENT);
  const only = nodes.length === 1 ? nodes.at(0) : undefined;
  if (only?.type !== TemplateNodeType.ELEMENT) return undefined;
  if (only.tagType !== 0 || only.tag === "template" || findTemplateDirective(only, "for"))
    return undefined;
  return only;
}

/** Elements the root renders into its own DOM, without crossing into child components. */
export function domTree(root: TemplateElementNode): DomTree {
  const tree: DomTree = { native: [], parents: new Map() };
  const visit = (element: TemplateElementNode) => {
    // A plain <template> renders an inert native template element.
    if (element.tagType === 0 && element.tag === "template") return;
    if (element.tagType === 0) tree.native.push(element);
    else if (element.tagType === 1 && !IN_PLACE_COMPONENTS.has(element.tag)) return;
    for (const child of element.children) {
      if (child.type !== TemplateNodeType.ELEMENT) continue;
      tree.parents.set(child, element);
      visit(child);
    }
  };
  visit(root);
  return tree;
}

/** Template `$emit` calls that run in a handler for the native event of the same name. */
export function emitCandidates(dom: DomTree, root: TemplateElementNode) {
  const candidates: Array<{ emit: EmitCall; element: TemplateElementNode; event: string }> = [];
  for (const element of dom.native) {
    for (const prop of element.props) {
      if (prop.type !== TemplateNodeType.DIRECTIVE || prop.name !== "on") continue;
      const listener = templateListener(prop, element);
      if (!listener) continue;
      const { event, capture, once } = listener;
      const bubbles = NATIVE_EVENTS.get(event);
      if (bubbles === undefined || (!bubbles && element !== root)) continue;
      // Capture can run before propagation stops. Once-only emitters need later native callbacks.
      if (capture || once) continue;
      const handler = readHandler(prop);
      if (!handler.readable) continue;
      for (const emit of handler.emits) {
        if (fallthroughEvent(emit.name) !== event) continue;
        if (emitShadowed(element, dom.parents)) continue;
        candidates.push({ emit, element, event });
      }
    }
  }
  return candidates;
}

/** Resolve the compiler's static `v-on` key and runtime-dom's event name and listener options. */
function templateListener(directive: TemplateDirectiveNode, element: TemplateElementNode) {
  const arg = directive.arg;
  if (arg?.type !== TemplateNodeType.SIMPLE_EXPRESSION || !arg.isStatic) return null;
  const preserveCase = element.tagType === 0 && /[A-Z]/.test(arg.content);
  let key = preserveCase ? arg.content : capitalize(camelize(arg.content));
  if (!preserveCase && key === "Click") {
    if (hasModifier(directive, "right")) key = "Contextmenu";
    else if (hasModifier(directive, "middle")) key = "Mouseup";
  }
  let capture = hasModifier(directive, "capture");
  let once = hasModifier(directive, "once");
  const optionSuffix = /(Once|Passive|Capture)$/;
  let suffix = optionSuffix.exec(key);
  while (suffix && suffix.index > 0) {
    capture ||= suffix[0] === "Capture";
    once ||= suffix[0] === "Once";
    key = key.slice(0, suffix.index);
    suffix = optionSuffix.exec(key);
  }
  return { event: preserveCase ? key : hyphenate(key), capture, once };
}

function hasModifier(directive: TemplateDirectiveNode, name: string): boolean {
  return directive.modifiers.some(
    (modifier) =>
      // compiler-dom before Vue 3.5 gives modifiers as plain strings.
      (typeof modifier === "string" ? modifier : modifier.content) === name,
  );
}

function emitShadowed(
  element: TemplateElementNode,
  parents: Map<TemplateElementNode, TemplateElementNode>,
): boolean {
  for (let current: TemplateElementNode | undefined = element; current;) {
    for (const prop of current.props) {
      if (prop.type !== TemplateNodeType.DIRECTIVE) continue;
      if (prop.name !== "for" && prop.name !== "slot") continue;
      if (templateDirectiveBindings(prop).includes("$emit")) return true;
    }
    current = parents.get(current);
  }
  return false;
}

/**
 * Whether the native event that runs the handler on `element` provably reaches the root's
 * fallthrough listener: nothing on the way can stop it, and every listener for it is one Doctor can read.
 */
export function pathIsClear(
  element: TemplateElementNode,
  root: TemplateElementNode,
  event: string,
  parents: Map<TemplateElementNode, TemplateElementNode>,
): boolean {
  for (let current: TemplateElementNode | undefined = element; current;) {
    const isRoot = current === root;
    for (const prop of current.props) {
      if (prop.type === TemplateNodeType.ATTRIBUTE) {
        // Script code can add listeners to a template ref after Vue's own.
        if (!isRoot && prop.name === "ref") return false;
        continue;
      }
      // A custom directive's `created` hook can add a listener before Vue binds the root's own.
      if (!BUILT_IN_DIRECTIVES.has(prop.name)) return false;
      if (prop.name === "bind") {
        const arg = prop.arg;
        if (arg?.type !== TemplateNodeType.SIMPLE_EXPRESSION || !arg.isStatic) return false;
        if (arg.content.startsWith("on") || (!isRoot && arg.content === "ref")) return false;
        continue;
      }
      if (prop.name !== "on") continue;
      const listener = templateListener(prop, current);
      if (!listener) return false;
      if (listener.event !== event) continue;
      // A root capture listener can stop the click before it reaches the descendant emitter.
      if ((!isRoot || (listener.capture && element !== root)) && hasModifier(prop, "stop"))
        return false;
      if (!readHandler(prop).readable) return false;
    }
    if (isRoot) return true;
    current = parents.get(current);
  }
  return false;
}
