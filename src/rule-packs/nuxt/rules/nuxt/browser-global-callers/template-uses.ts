import type { Node, NodeOf } from "../../../../../core/ast.js";
import type {
  TemplateAstNode,
  TemplateAttributeNode,
  TemplateDirectiveNode,
  TemplateElementNode,
  TemplateExpressionNode,
} from "../../../../../core/index.js";
import {
  parseTemplateExpression,
  parseTemplateParameter,
} from "../../../../../core/internal/template.js";
import {
  TemplateNodeType,
  templateExpressionReferences,
} from "../../../../../core/rule-authoring.js";
import {
  componentConsumers,
  normalizeTag,
  rendersComponent,
  resolveComponent,
} from "./components.js";
import { type Root, type Source, type TemplateSpan, type Trace, type Use } from "./sources.js";
import {
  calleeName,
  destructured,
  propertyName,
  staticMemberName,
  walk,
  walkWithParent,
} from "./syntax.js";
import { bindingUses, consumerHop } from "./uses.js";

const CLIENT_ONLY_TAGS = new Set(["ClientOnly", "client-only"]);

export const COMPONENT = 1;

const SLOT = 2;

/** Each element with whether SSR skips it: inside `<ClientOnly>` and outside its fallback. */
export function walkTemplate(
  nodes: TemplateAstNode[],
  clientOnly: boolean,
  visit: (node: TemplateAstNode, clientOnly: boolean) => boolean | void,
) {
  for (const node of nodes) {
    if (visit(node, clientOnly) === false) continue;
    if (node.type !== TemplateNodeType.ELEMENT) continue;
    if (CLIENT_ONLY_TAGS.has(node.tag)) {
      for (const child of node.children)
        walkTemplate(
          [child],
          clientOnly || child.type !== TemplateNodeType.ELEMENT || !isServerFallbackSlot(child),
          visit,
        );
    } else walkTemplate(node.children, clientOnly, visit);
  }
}

/** Template expressions that run the traced function during SSR or hand it on. */
export function templateUses(
  trace: Trace,
  source: Source,
  nodes: TemplateAstNode[],
  roots: Root[],
  clientOnly: boolean,
  uses: Use[],
) {
  walkTemplate(nodes, clientOnly, (node, skipped) => {
    if (skipped) return;
    if (node.type === TemplateNodeType.INTERPOLATION)
      expressionUses(trace, source, node.content, roots, null, uses);
    if (node.type !== TemplateNodeType.ELEMENT) return;
    for (const prop of node.props) {
      if (prop.type !== TemplateNodeType.DIRECTIVE) continue;
      const arg = prop.arg;
      if (
        arg &&
        "isStatic" in arg &&
        !arg.isStatic &&
        (prop.name !== "on" || node.tagType === COMPONENT)
      )
        expressionUses(trace, source, arg, roots, null, uses);
      if (prop.name === "slot" || (prop.name === "on" && (arg || node.tagType !== COMPONENT)))
        continue;
      const expression = prop.name === "for" ? prop.forParseResult?.source : prop.exp;
      if (expression)
        expressionUses(
          trace,
          source,
          expression,
          roots,
          prop.name === "bind" ? { node, prop } : null,
          uses,
        );
    }
  });
}

function expressionUses(
  trace: Trace,
  source: Source,
  expression: TemplateExpressionNode,
  roots: Root[],
  binding: TemplateBinding | null,
  uses: Use[],
) {
  const parsed = parseTemplateExpression(expression);
  if (!parsed) return;
  const parents = new Map<Node, Node>();
  walkWithParent(parsed, null, (node, parent) => parent && parents.set(node, parent));
  for (const { id } of templateExpressionReferences(parsed)) {
    const root = roots.find((item) => item.name === id.name);
    if (!root) continue;
    let value: Node | null = id;
    let path = root.path;
    for (;;) {
      const parent = parents.get(value);
      if (parent?.type === "ChainExpression" || parent?.type === "TSNonNullExpression") {
        value = parent;
        continue;
      }
      if (parent?.type !== "MemberExpression" || parent.object !== value) break;
      if (!path.length || staticMemberName(parent) !== path[0]) {
        value = null;
        break;
      }
      value = parent;
      path = path.slice(1);
    }
    if (!value) continue;
    const parent = parents.get(value);
    const rendered = (node: Node) => uses.push({ source, node, callee: root.name, rendered: true });
    if (
      parent?.type === "CallExpression" &&
      (parent.callee === value || parent.arguments.some((argument) => argument === value))
    ) {
      if (parent.callee === value && path.length) continue;
      if (trace.positive && parent.callee !== value) continue;
      // A call inside an inline function runs only when something calls that function.
      const fn = outermostTemplateFunction(value, parents);
      if (!fn) {
        rendered(parent.callee === value ? parent : value);
        continue;
      }
      const fnParent = parents.get(fn);
      if (
        fnParent?.type === "CallExpression" &&
        (fnParent.callee === fn ||
          (!trace.positive && fnParent.arguments.some((argument) => argument === fn)))
      )
        rendered(fn);
      else if (binding && fn === parsed) boundUses(binding, fn, [], rendered);
      continue;
    }
    if (binding && value === parsed) boundUses(binding, value, path, rendered);
  }

  function boundUses(
    binding: TemplateBinding,
    value: Node,
    path: string[],
    rendered: (node: Node) => void,
  ) {
    const element = binding.node;
    const arg = binding.prop.arg;
    const key = arg?.isStatic ? camelize(arg.content) : null;
    if (element.tagType === SLOT) {
      if (key) slotUses(trace, source, slotName(element), [key, ...path], value, uses);
      else rendered(value);
    } else if (element.tagType === COMPONENT) {
      if (key) propUses(trace, source, element, key, path, value, uses);
      else rendered(value);
    }
  }
}

/** A `v-bind` directive and the element it sits on. */
interface TemplateBinding {
  node: TemplateElementNode;
  prop: TemplateDirectiveNode;
}

function outermostTemplateFunction(
  node: Node,
  parents: Map<Node, Node>,
): NodeOf<"ArrowFunctionExpression" | "FunctionExpression"> | null {
  let fn: NodeOf<"ArrowFunctionExpression" | "FunctionExpression"> | null = null;
  for (let current = parents.get(node); current; current = parents.get(current))
    if (current.type === "ArrowFunctionExpression" || current.type === "FunctionExpression")
      fn = current;
  return fn;
}

export function camelize(name: string) {
  return name.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
}

function slotName(element: TemplateElementNode): string {
  const name = element.props.find(
    (prop): prop is TemplateAttributeNode =>
      prop.type === TemplateNodeType.ATTRIBUTE && prop.name === "name",
  );
  return name?.value?.content ?? "default";
}

/**
 * A slot prop runs during SSR when a parent's slot content calls it. Parents that pass no slot
 * props, or none Doctor finds, never call it.
 */
function slotUses(
  trace: Trace,
  source: Source,
  name: string,
  path: string[],
  bound: Node,
  uses: Use[],
) {
  if (!consumerHop(trace)) {
    uses.push({ source, node: bound, callee: path[0], rendered: true });
    return;
  }
  for (const consumer of componentConsumers(trace.ctx, source)) {
    if (!consumer.template) continue;
    walkTemplate(consumer.template.children, false, (node, skipped) => {
      if (
        skipped ||
        node.type !== TemplateNodeType.ELEMENT ||
        !rendersComponent(trace.ctx, consumer, node, source.file)
      )
        return;
      for (const element of [node, ...node.children]) {
        if (element.type !== TemplateNodeType.ELEMENT) continue;
        const slot = slotDirective(element);
        if (!slot?.exp || (slot.arg?.isStatic && slot.arg.content !== name)) continue;
        if (!slot.arg && name !== "default") continue;
        const roots = slotRoots(parseTemplateParameter(slot.exp), path);
        if (roots) templateUses(trace, consumer, element.children, roots, false, uses);
        else
          uses.push({
            source: consumer,
            node: templateNode(element),
            callee: path[0],
            rendered: true,
          });
      }
    });
  }
  trace.hops--;
}

function templateNode(element: TemplateElementNode): TemplateSpan {
  return { start: element.loc.start.offset, end: element.loc.end.offset };
}

function slotDirective(element: TemplateElementNode): TemplateDirectiveNode | undefined {
  return element.props.find(
    (prop): prop is TemplateDirectiveNode =>
      prop.type === TemplateNodeType.DIRECTIVE && prop.name === "slot",
  );
}

function slotRoots(pattern: Node | null, path: string[]): Root[] | null {
  if (pattern?.type === "AssignmentPattern") return slotRoots(pattern.left, path);
  if (pattern?.type === "Identifier") return [{ name: pattern.name, path }];
  if (pattern?.type !== "ObjectPattern") return null;
  const roots: Root[] = [];
  for (const property of pattern.properties) {
    if (property.type !== "Property" || property.computed) return null;
    if (propertyName(property.key) !== path[0]) continue;
    const value =
      property.value.type === "AssignmentPattern" ? property.value.left : property.value;
    if (value.type !== "Identifier") return null;
    roots.push({ name: value.name, path: path.slice(1) });
  }
  return roots;
}

/**
 * A component prop runs during SSR when the child calls it while it sets up or renders. A child
 * Doctor can't resolve, or one that doesn't declare the prop, counts as calling it.
 */
function propUses(
  trace: Trace,
  source: Source,
  element: TemplateElementNode,
  key: string,
  path: string[],
  bound: Node,
  uses: Use[],
) {
  if (reusableTemplateUses(trace, source, element, key, path, bound, uses)) return;
  const child = resolveComponent(trace.ctx, source, element.tag);
  const kebab = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  if (
    !child ||
    !/\bdefineProps\b/.test(child.text) ||
    !new RegExp(`\\b(?:${key}|${kebab})\\b`).test(child.text) ||
    !consumerHop(trace)
  ) {
    uses.push({ source, node: bound, callee: key, rendered: true });
    return;
  }
  const roots: Root[] = [
    { name: key, path },
    { name: "$props", path: [key, ...path] },
  ];
  walk(child.program, (node) => {
    if (node.type !== "VariableDeclarator" || !isDefinePropsCall(node.init)) return;
    if (node.id.type === "Identifier")
      bindingUses(trace, child, { name: node.id.name, path: [key, ...path] }, node.id, uses);
    const local = destructured(node.id, key);
    if (local) bindingUses(trace, child, { name: local.name, path }, local, uses);
  });
  if (child.template) templateUses(trace, child, child.template.children, roots, false, uses);
  trace.hops--;
}

/**
 * VueUse's `createReusableTemplate()` renders the `Define` slot where `Reuse` is used, passing
 * Reuse's props as slot props.
 */
function reusableTemplateUses(
  trace: Trace,
  source: Source,
  element: TemplateElementNode,
  key: string,
  path: string[],
  bound: Node,
  uses: Use[],
): boolean {
  const wanted = normalizeTag(element.tag);
  const defines: string[] = [];
  walk(source.program, (node) => {
    if (node.type !== "VariableDeclarator" || node.init?.type !== "CallExpression") return;
    if (calleeName(node.init) !== "createReusableTemplate") return;
    const [first, second] = node.id.type === "ArrayPattern" ? node.id.elements : [];
    if (first?.type === "Identifier" && second?.type === "Identifier")
      if (normalizeTag(second.name) === wanted) defines.push(normalizeTag(first.name));
  });
  const define = defines.at(0);
  if (!define || !source.template) return false;
  walkTemplate(source.template.children, false, (node) => {
    if (node.type !== TemplateNodeType.ELEMENT || normalizeTag(node.tag) !== define) return;
    const slot = slotDirective(node);
    if (!slot?.exp) return false;
    const roots = slotRoots(parseTemplateParameter(slot.exp), [key, ...path]);
    if (roots) templateUses(trace, source, node.children, roots, false, uses);
    else uses.push({ source, node: bound, callee: key, rendered: true });
    return false;
  });
  return true;
}

function isDefinePropsCall(node: Node | null | undefined): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = calleeName(node);
  return (
    callee === "defineProps" ||
    (callee === "withDefaults" && isDefinePropsCall(node.arguments.at(0)))
  );
}

function isServerFallbackSlot(element: TemplateElementNode): boolean {
  return element.props.some(
    (prop) =>
      prop.type === TemplateNodeType.DIRECTIVE &&
      prop.name === "slot" &&
      prop.arg?.isStatic &&
      ["fallback", "placeholder"].includes(prop.arg.content),
  );
}
