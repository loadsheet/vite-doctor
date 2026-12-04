// Component options, template references and callers that only run on the client.
import type { NuxtProjectInfo } from "../../primitives.js";
import { loadVueCompilerSfc } from "../lazy-parsers.js";
import {
  parseTemplateExpression,
  templateAstFromDescriptor,
  templateExpressionReferences,
  TemplateNodeType,
  walkTemplate,
} from "../template.js";
import {
  isFunctionNode,
  type Node,
  type NodeOf,
  parentOf,
  hasNode,
  TYPE_AND_PARENS,
  unwrapExpression,
  walk,
} from "../../ast.js";
import { getCalleeName, getNodeName, isTypeOnlyContext, type MaybeNode } from "./scope.js";
import { isFrameworkApiReference, TIMER_CALLBACK_CALLEES } from "./framework-calls.js";
import {
  getDoctorParents,
  type GuardContext,
  isClientOnlyExecutionContext,
} from "./guard-context.js";
import { literalKeyValue } from "./server-values.js";
import { isDeferredCallback } from "./watchers.js";

const CLIENT_LIFECYCLE_OPTIONS = new Set(["beforeMount", "mounted", "beforeUnmount", "unmounted"]);

export function isClientOnlyComponentOption(
  functionNode: Node,
  source: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const path = componentOptionPath(functionNode, source, nuxt);
  return path?.length === 1 && CLIENT_LIFECYCLE_OPTIONS.has(path[0]);
}

/** The keys a function sits under in a component's options object, such as `["methods", "load"]`. */
function componentOptionPath(
  functionNode: Node,
  source: string,
  nuxt?: NuxtProjectInfo,
): string[] | null {
  const path: string[] = [];
  let value = functionNode;
  for (let depth = 0; depth < 2; depth++) {
    const property = parentOf(value);
    if (
      property?.type !== "Property" ||
      property.kind !== "init" ||
      property.value !== value ||
      property.computed
    )
      return null;
    const key = literalKeyValue(property.key);
    if (typeof key !== "string") return null;
    path.unshift(key);
    const object = parentOf(property);
    if (object?.type !== "ObjectExpression") return null;
    if (isComponentOptionsObject(object, source, nuxt)) return path;
    value = object;
  }
  return null;
}

function isComponentOptionsObject(
  object: NodeOf<"ObjectExpression">,
  source: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const parent = parentOf(object);
  if (parent?.type === "ExportDefaultDeclaration")
    return [...source.matchAll(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi)].some(
      (match) =>
        match.index + match[0].indexOf(">") < parent.start &&
        parent.end <= match.index + match[0].lastIndexOf("</"),
    );
  if (parent?.type !== "CallExpression" || parent.arguments[0] !== object) return false;
  return (
    isFrameworkApiReference(
      parent.callee,
      "defineComponent",
      /^(?:vue|@vue\/(?:runtime-core|runtime-dom))$/,
      nuxt,
    ) ||
    isFrameworkApiReference(
      parent.callee,
      "defineNuxtComponent",
      /^(?:#app(?:\/composables\/component)?|nuxt\/app)$/,
      nuxt,
    )
  );
}

export function isOnlyCalledFromClientOnlyContext(
  name: string,
  declaration: Node,
  root: MaybeNode,
  context: GuardContext,
  seen: Set<string>,
): boolean {
  if (!root || seen.has(name)) return false;
  const chain = new Set(seen).add(name);
  const isMethod =
    componentOptionPath(declaration, context.source, context.nuxt)?.[0] === "methods";
  // A template expression that renders it runs during SSR, and a method named in a string, such as
  // a `watch` handler, runs wherever Vue looks it up.
  if ((isMethod || context.vueSfc) && isTemplateRenderReference(context.source, name)) return false;
  if (
    isMethod &&
    hasNode(
      root,
      (node) =>
        node.type === "Literal" && node.value === name && parentOf(node)?.type === "Property",
    )
  )
    return false;
  const calls: Node[] = [];
  walk(root, (node) => {
    if (node.type === "CallExpression" && getCalleeName(node) === name) calls.push(node);
    else if (node.type === "Identifier" && node.name === name && isValueReference(node))
      calls.push(node);
    else if (isThisMemberReference(node, name)) calls.push(node);
  });
  // Calls the declaration makes itself, recursion included, say nothing about its callers.
  const externalCalls = calls.filter(
    (call) => call.start < declaration.start || call.start > declaration.end,
  );
  if (!externalCalls.length) return false;
  return externalCalls.every((call) => {
    if (call.type === "Identifier" && isDeferredCallback(call, context)) return true;
    if (isClientOnlyExecutionContext(call, context, chain)) return true;
    const parent = parentOf(call);
    if (parent?.type === "CallExpression") {
      const callee = getCalleeName(parent);
      if (
        callee &&
        TIMER_CALLBACK_CALLEES.has(callee) &&
        isClientOnlyExecutionContext(parent, context, chain)
      )
        return true;
    }
    const caller = getDoctorParents(call).find(isFunctionNode);
    const callerName = getFunctionLikeName(caller);
    return (
      !!caller &&
      !!callerName &&
      isOnlyCalledFromClientOnlyContext(callerName, caller, root, context, chain)
    );
  });
}

/**
 * A bare use of a function, such as `onMounted(load)` or `{ load }`, that hands it to code which
 * may call it. Calls, declarations, property names, module specifiers, and types are not.
 */
export function isValueReference(node: Node): boolean {
  const parent = parentOf(node);
  if (!parent || getDeclaredName(node) || isTypeOnlyContext(node)) return false;
  switch (parent.type) {
    case "CallExpression":
    case "NewExpression":
      return parent.callee !== node;
    case "MemberExpression":
      return parent.computed || parent.object === node;
    case "Property":
      return parent.value === node || (parent.computed && parent.key === node);
    case "MethodDefinition":
    case "PropertyDefinition":
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
    case "ExportSpecifier":
      return false;
    default:
      return !(isFunctionNode(parent) && parent.params.some((param) => param === node));
  }
}

function getDeclaredName(node: Node): string | null {
  if (node.type === "FunctionDeclaration") return node.id?.name ?? null;
  if (node.type === "VariableDeclarator" && node.id.type === "Identifier") return node.id.name;
  if (node.type === "Identifier") {
    const parent = parentOf(node);
    if (parent?.type === "FunctionDeclaration" && parent.id === node) return node.name;
    if (parent?.type === "VariableDeclarator" && parent.id === node) return node.name;
  }
  return null;
}

export function getFunctionLikeName(functionNode: MaybeNode): string | null {
  if (!functionNode) return null;
  if (functionNode.type === "FunctionDeclaration" && functionNode.id) return functionNode.id.name;
  const parent = parentOf(functionNode);
  if (parent?.type === "VariableDeclarator" && parent.id.type === "Identifier")
    return parent.id.name;
  return propertyKeyName(parent);
}

/** The key of a property spelled as an identifier or literal, such as `load` or `'load'`. */
export function propertyKeyName(property: MaybeNode): string | null {
  if (
    property?.type === "Property" &&
    (property.key.type === "Identifier" || property.key.type === "Literal")
  )
    return String(literalKeyValue(property.key));
  return null;
}

/** `this.load` handed on as a value, such as `addEventListener('scroll', this.load)`. */
function isThisMemberReference(node: Node, name: string): boolean {
  if (node.type !== "MemberExpression" || node.object.type !== "ThisExpression") return false;
  const key = unwrapExpression(node.property, TYPE_AND_PARENS);
  if (node.computed && key.type !== "Literal") return true;
  return getNodeName(key) === name;
}

export function isTemplateEventHandlerReference(source: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!new RegExp(`(?:@|v-on:)[\\w:-]+\\s*=\\s*["'][^"']*\\b${escaped}\\b`).test(source))
    return false;
  // A render expression that also uses it runs during SSR, whatever the event handlers do.
  return !isTemplateRenderReference(source, name);
}

function isTemplateRenderReference(source: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (
    new RegExp(
      `\\{\\{[^}]*\\b${escaped}\\b|\\s(?::|#|v-(?!on\\b)[\\w-]+)[\\w:.\\[\\]-]*\\s*=\\s*("[^"]*\\b${escaped}\\b[^"]*"|'[^']*\\b${escaped}\\b[^']*')`,
    ).test(source)
  )
    return true;
  if (!/(?:[:@#]|v-[\w-]+:)\[/.test(source) || !/<template\b/.test(source)) return false;
  const { descriptor } = loadVueCompilerSfc().parse(source);
  const template = templateAstFromDescriptor(descriptor);
  if (!template) return true;
  let referenced = false;
  walkTemplate(template, (node) => {
    if (node.type !== TemplateNodeType.DIRECTIVE || !node.arg || node.arg.isStatic) return;
    const expression = parseTemplateExpression(node.arg);
    referenced ||=
      !expression || templateExpressionReferences(expression).some(({ id }) => id.name === name);
  });
  return referenced;
}
