// Vue and VueUse watcher callbacks that never run during server rendering.
import type { NuxtProjectInfo } from "../../primitives.js";
import {
  type FunctionNode,
  isFunctionNode,
  type Node,
  parentOf,
  hasNode,
  TYPE_AND_PARENS,
  unwrapExpression,
} from "../../ast.js";
import {
  constInitializer,
  getNodeName,
  type Identifier,
  type MaybeNode,
  scopeBindings,
} from "./scope.js";
import {
  isSsrComponentSetup,
  isVueCall,
  isVueCompositionCall,
  WATCH_CALLEES,
} from "./framework-calls.js";
import { getDoctorParents, type GuardContext, guardSfc } from "./guard-context.js";
import {
  functionResultIsEmptyOnServer,
  isVueUseCall,
  literalKeyValue,
  verifiedCallSource,
} from "./server-values.js";
import { getFunctionLikeName } from "./client-context.js";

export function isDeferredCallback(functionNode: Node, context: GuardContext): boolean {
  return (
    (!context.initialRender && isProvenDeferredWatch(functionNode, context)) ||
    isDeferredVueWatcherCallback(functionNode, context.source, context.nuxt)
  );
}

export function isDeferredVueUseWatcherCallback(
  argument: Node,
  source: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  return isProvenDeferredWatch(argument, { source, nuxt, vueSfc: true });
}

/**
 * During SSR component setup, Vue skips a watcher's getter and callback unless it runs
 * immediately (`immediate: true`, or a `watchEffect()` not flushed `post`) or flushes `sync`.
 * The argument must already be known to be a function; evaluating a value argument is eager.
 */
export function isProvenDeferredWatch(
  functionNode: Node,
  context: GuardContext,
  includeVueWatch = false,
): boolean {
  const call = parentOf(functionNode);
  if (
    call?.type !== "CallExpression" ||
    call.arguments[1] !== functionNode ||
    call.arguments.at(0)?.type === "SpreadElement" ||
    !(
      isVueUseCall(call, "whenever", context) ||
      (includeVueWatch && verifiedCallSource(call, "watch", context) === "vue")
    ) ||
    !hasLazyWatchOptions(call.arguments.at(2), true)
  )
    return false;
  const parents = getDoctorParents(call);
  if (parents.some(isFunctionNode)) return false;
  const program = parents.at(-1);
  if (!program) return false;
  const facts = guardSfc(program, context);
  const setup = facts?.descriptor.scriptSetup;
  if (
    !facts ||
    !setup ||
    facts.errors.length ||
    call.start < setup.loc.start.offset ||
    call.end > setup.loc.end.offset
  )
    return false;
  return !hasNode(
    program,
    (node) =>
      (node.type === "AwaitExpression" || (node.type === "ForOfStatement" && node.await)) &&
      node.start >= setup.loc.start.offset &&
      node.start < call.start &&
      !getDoctorParents(node).some(isFunctionNode),
  );
}

export function isDeferredVueWatcherCallback(
  argument: Node,
  source: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const call = parentOf(argument);
  if (call?.type !== "CallExpression") return false;
  const index = call.arguments.findIndex((item) => item === argument);
  if (index !== 0 && index !== 1) return false;
  const callee = WATCH_CALLEES.find((api) => isVueCompositionCall(call, api, nuxt));
  if (!callee || (callee !== "watch" && index !== 0)) return false;
  if (call.arguments.slice(0, index).some((item) => item.type === "SpreadElement")) return false;
  if (!isSsrComponentSetup(call, source)) return false;
  if (callee === "watchPostEffect") return true;
  const watch = callee === "watch";
  return hasLazyWatchOptions(call.arguments.at(watch ? 2 : 1), watch);
}

function hasLazyWatchOptions(node: MaybeNode, watch: boolean): boolean {
  const options = unwrapExpression(node, TYPE_AND_PARENS);
  if (!options) return watch;
  if (options.type !== "ObjectExpression") return false;
  let flush: unknown = watch ? "pre" : undefined;
  for (const property of options.properties) {
    if (property.type !== "Property" || property.computed) return false;
    const key = literalKeyValue(property.key);
    const value = unwrapExpression(property.value, TYPE_AND_PARENS);
    if (key === "flush") flush = value.type === "Literal" ? value.value : null;
    if (key === "immediate" && !(value.type === "Literal" && value.value === false)) return false;
  }
  return watch ? flush === "pre" || flush === "post" : flush === "post";
}

/**
 * The value an immediate `watch(source, (value) => ...)` callback receives on its SSR run is the
 * source's value, so a source that is empty on the server makes that parameter empty too.
 */
export function isWatchedValueEmptyOnServer(
  identifier: Identifier,
  context: GuardContext,
  seen: Set<Node>,
): boolean {
  const name = identifier.name;
  for (const scope of getDoctorParents(identifier)) {
    if (!scopeBindings(scope).has(name)) continue;
    const call = parentOf(scope);
    const firstParam = isFunctionNode(scope) ? scope.params.at(0) : undefined;
    if (
      !isFunctionNode(scope) ||
      firstParam?.type !== "Identifier" ||
      firstParam.name !== name ||
      call?.type !== "CallExpression" ||
      !isVueCall(call, "watch") ||
      call.arguments[1] !== scope
    )
      return false;
    if (
      scope.body &&
      hasNode(
        scope.body,
        (node) =>
          (node.type === "AssignmentExpression" && getNodeName(node.left) === name) ||
          (node.type === "UpdateExpression" && getNodeName(node.argument) === name),
      )
    )
      return false;
    const source = unwrapExpression(call.arguments[0], TYPE_AND_PARENS);
    if (isFunctionNode(source)) return functionResultIsEmptyOnServer(source, context, seen);
    if (source.type !== "Identifier") return false;
    const init = unwrapExpression(constInitializer(source), TYPE_AND_PARENS);
    if (isVueCall(init, "useTemplateRef")) return true;
    return (
      init?.type === "CallExpression" &&
      isVueCall(init, "computed") &&
      init.arguments.length === 1 &&
      functionResultIsEmptyOnServer(init.arguments[0], context, seen)
    );
  }
  return false;
}

export function isReturnedComposableFunction(functionNode: FunctionNode): boolean {
  const name = getFunctionLikeName(functionNode);
  if (!name) return false;
  const outer = getDoctorParents(functionNode).find(isFunctionNode);
  if (!outer || !getFunctionLikeName(outer)?.startsWith("use")) return false;
  if (
    getDoctorParents(functionNode).some(
      (parent) =>
        parent.type === "ReturnStatement" ||
        (parent.type === "Property" &&
          (literalKeyValue(parent.key) === name || parent.value === functionNode)),
    )
  )
    return true;

  return hasNode(
    outer,
    (node) =>
      node.type === "ReturnStatement" &&
      node.argument?.type === "ObjectExpression" &&
      node.argument.properties.some(
        (property) =>
          property.type === "Property" &&
          (literalKeyValue(property.key) === name ||
            (property.value.type === "Identifier" && property.value.name === name)),
      ),
  );
}
