import type { RuleContext } from "../../../../../core/index.js";
import {
  findAncestor,
  nearestFunctionOrProgram,
  walkScriptLocal,
} from "../../../../../core/rule-authoring.js";
import {
  getTemplateBoundIdentifiers,
  getTemplateSource,
  IDENT_RE_G,
  TEMPLATE_EVENT_RE_G,
} from "./template.js";
import {
  type FunctionNode,
  isFunctionNode,
  isNode,
  type Node,
  type NodeOf,
  parentOf,
} from "../../../../../core/ast.js";

const CLIENT_CALLBACK_RE =
  /^(useEventListener|addEventListener|onKeyDown|onKeyUp|onKeyStroke|onClickOutside|onLongPress|usePointerSwipe|useSwipe|useIntersectionObserver|useResizeObserver|defineShortcuts)$/;

const CLIENT_LIFECYCLE_RE = /^(onMounted|onBeforeMount|onBeforeUnmount|onUnmounted)$/;

const LIFECYCLE_RE =
  /^(onMounted|onBeforeMount|onBeforeUnmount|onUnmounted|watch|watchEffect|watchPostEffect|nextTick)$/;

const COMMAND_LIKE_RE =
  /^(on[A-Z]|handle|handler|callback|execute|run|open|close|toggle|submit|select|copy|download|navigate|scroll)/;

/** The key text of a property, whether or not it is computed: `a`, `"a"` and `[a]` give `a`. */
function keyText(key: Node): string {
  if (key.type === "Identifier" || key.type === "PrivateIdentifier") return key.name;
  if (key.type === "Literal") return String(key.value ?? "");
  return "";
}

/** The name a callee spells: `f()` gives `f`, `a.f()` and `a[f]()` give `f`. */
function calleeText(callee: Node): string | undefined {
  if (callee.type === "Identifier") return callee.name;
  if (
    callee.type === "MemberExpression" &&
    (callee.property.type === "Identifier" || callee.property.type === "PrivateIdentifier")
  )
    return callee.property.name;
  return undefined;
}

export function isCallFlowClientCallable(ctx: RuleContext, node: Node) {
  const flow = getCallFlowEvidence(ctx);
  return (
    findAncestor(node, (current) => {
      const name = namedFunctionForNode(current);
      return Boolean(name && flow.clientCallable.has(name));
    }) !== null
  );
}

function getCallFlowEvidence(ctx: RuleContext) {
  const key = `nuxt:call-flow:${ctx.file.hash}`;
  const cached = ctx.cache.get<{ clientCallable: Set<string> }>(key);
  if (cached) return cached;
  const graph = buildCallFlowEvidence(ctx);
  ctx.cache.set(key, graph);
  return graph;
}

function buildCallFlowEvidence(ctx: RuleContext) {
  const functions = new Map<string, FunctionNode>();
  const calls = new Map<string, Set<string>>();
  const clientCallable = new Set<string>();

  walkScriptLocal(ctx.file.scriptAst, (node) => {
    const declared = functionDeclarationName(node);
    if (declared) functions.set(declared.name, declared.node);
  });

  for (const [name, node] of functions) {
    const directCalls = collectDirectCalledFunctionNames(node, functions);
    if (directCalls.size) calls.set(name, directCalls);
  }

  for (const match of getTemplateSource(ctx).matchAll(TEMPLATE_EVENT_RE_G)) {
    const name = match.at(1)?.match(IDENT_RE_G)?.[0];
    if (name && functions.has(name)) clientCallable.add(name);
  }

  walkScriptLocal(ctx.file.scriptAst, (node) => {
    if (node.type === "CallExpression") {
      const callee = ctx.helpers.getCalleeName(node);
      const owner = nearestNamedFunction(node);
      if (owner) {
        const called = calledFunctionName(node);
        if (called && functions.has(called)) {
          const ownerCalls = calls.get(owner) ?? new Set<string>();
          ownerCalls.add(called);
          calls.set(owner, ownerCalls);
        }
      }
      if (callee && CLIENT_CALLBACK_RE.test(callee)) {
        for (const arg of node.arguments) {
          const name = callbackArgumentName(arg);
          if (name && functions.has(name)) clientCallable.add(name);
        }
      }
      if (callee && CLIENT_LIFECYCLE_RE.test(callee)) {
        for (const arg of node.arguments) {
          const name = callbackArgumentName(arg);
          if (name && functions.has(name)) clientCallable.add(name);
          for (const called of collectDirectCalledFunctionNames(arg, functions)) {
            clientCallable.add(called);
          }
        }
      }
      return;
    }
    if (node.type === "Property") collectCommandPropertyName(node, functions, clientCallable);
    if (node.type === "ReturnStatement")
      collectReturnedCommandNames(node.argument, functions, clientCallable);
  });

  const queue = [...clientCallable];
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    for (const called of calls.get(name) ?? []) {
      if (!clientCallable.has(called)) {
        clientCallable.add(called);
        queue.push(called);
      }
    }
  }

  return { clientCallable };
}

function namedFunctionForNode(node: Node) {
  if (node.type === "FunctionDeclaration" && node.id?.name) return node.id.name;
  if (node.type !== "FunctionExpression" && node.type !== "ArrowFunctionExpression") return null;
  const parent = parentOf(node) ?? node.parent;
  if (parent?.type === "VariableDeclarator" && parent.id.type === "Identifier")
    return parent.id.name;
  if (parent?.type === "Property") return keyText(parent.key);
  return null;
}

function functionDeclarationName(node: Node): { name: string; node: FunctionNode } | null {
  if (node.type === "FunctionDeclaration" && node.id?.name) return { name: node.id.name, node };
  if (
    node.type === "VariableDeclarator" &&
    node.id.type === "Identifier" &&
    isFunctionNode(node.init)
  )
    return { name: node.id.name, node: node.init };
  return null;
}

function calledFunctionName(node: NodeOf<"CallExpression">) {
  return node.callee.type === "Identifier" ? node.callee.name : null;
}

function callbackArgumentName(node: Node) {
  return node.type === "Identifier" ? node.name : null;
}

function collectDirectCalledFunctionNames(
  node: Node,
  functions: Map<string, FunctionNode>,
): Set<string> {
  const called = new Set<string>();
  const visit = (current: unknown, isRoot = false) => {
    if (!current || typeof current !== "object") return;
    if (Array.isArray(current)) {
      for (const child of current) visit(child);
      return;
    }
    if (isNode(current)) {
      if (!isRoot && isFunctionNode(current)) return;
      if (current.type === "CallExpression") {
        const name = calledFunctionName(current);
        if (name && functions.has(name)) called.add(name);
      }
    }
    for (const [key, value] of Object.entries(current)) {
      if (key === "__doctorParent" || key === "parent") continue;
      visit(value);
    }
  };
  visit(node, true);
  return called;
}

function collectReturnedCommandNames(
  node: Node | null,
  functions: Map<string, FunctionNode>,
  clientCallable: Set<string>,
) {
  if (!node || node.type !== "ObjectExpression") return;
  for (const property of node.properties) {
    const key = property.type === "Property" ? keyText(property.key) : "";
    const value = property.type === "Property" ? property.value : property.argument;
    if (
      !isCommandLikeName(key) &&
      !isCommandLikeName(value.type === "Identifier" ? value.name : "")
    )
      continue;
    if (value.type === "Identifier" && functions.has(value.name)) clientCallable.add(value.name);
    if ((value.type === "FunctionExpression" || value.type === "ArrowFunctionExpression") && key)
      clientCallable.add(key);
  }
}

function collectCommandPropertyName(
  property: NodeOf<"Property">,
  functions: Map<string, FunctionNode>,
  clientCallable: Set<string>,
) {
  if (!isCommandLikeName(keyText(property.key))) return;
  const value = property.value;
  if (value.type === "Identifier" && functions.has(value.name)) clientCallable.add(value.name);
}

export function isReturnedCommandCallback(node: Node) {
  const fn = nearestFunctionOrProgram(node);
  if (!fn) return false;
  return (
    findAncestor(
      fn,
      (parent) =>
        (parent.type === "Property" &&
          parent.kind === "init" &&
          isCommandLikeName(keyText(parent.key))) ||
        parent.type === "ReturnStatement",
    ) !== null
  );
}

export function isTemplateBoundFunction(ctx: RuleContext, node: Node) {
  const fn = nearestNamedFunction(node);
  return Boolean(fn && getTemplateBoundIdentifiers(ctx).has(fn));
}

function nearestNamedFunction(node: Node): string | null {
  const found = findAncestor(
    node,
    (current) =>
      (current.type === "FunctionDeclaration" && Boolean(current.id?.name)) ||
      (current.type === "VariableDeclarator" && current.id.type === "Identifier"),
  );
  if (found?.type === "FunctionDeclaration") return found.id?.name ?? null;
  if (found?.type === "VariableDeclarator" && found.id.type === "Identifier") return found.id.name;
  return null;
}

export function isLifecycleOrWatcherCallback(
  node: Node,
  watcherExecution?: (callback: Node) => boolean | undefined,
) {
  const fn = nearestFunctionOrProgram(node);
  if (!fn) return false;
  return (
    findAncestor(fn, (parent) => {
      if (parent.type !== "CallExpression") return false;
      if (watcherExecution) {
        for (const argument of parent.arguments) {
          if (!findAncestor(node, (current) => current === argument)) continue;
          const runs = watcherExecution(argument);
          if (runs !== undefined) return !runs;
        }
      }
      return LIFECYCLE_RE.test(calleeText(parent.callee) ?? "");
    }) !== null
  );
}

function isCommandLikeName(name: string) {
  return COMMAND_LIKE_RE.test(name);
}

export function isHydratingStateValue(node: Node) {
  return (
    findAncestor(
      node,
      (current) =>
        current.type === "CallExpression" &&
        current.callee.type === "Identifier" &&
        (current.callee.name === "useState" || current.callee.name === "useAsyncData"),
    ) !== null
  );
}
