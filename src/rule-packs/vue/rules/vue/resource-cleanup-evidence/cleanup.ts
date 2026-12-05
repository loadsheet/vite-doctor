import {
  type FunctionNode,
  isFunctionNode,
  type Node,
  memberName,
  propertyName,
  unwrapExpression,
} from "../../../../../core/ast.js";
import {
  acquiresOnlyOnClient,
  executes,
  mayExit,
  runsSynchronously,
  suspendsBefore,
} from "./control-flow.js";
import { emptiedBefore, releasesBeforeReuse } from "./reuse.js";
import {
  bodyOf,
  browserApi,
  callback,
  captureValue,
  componentOption,
  type FunctionOwned,
  identity,
  isFunctionOwned,
  listenerTarget,
  MOUNT_HOOKS,
  OPTIONS_ACQUIRE,
  OPTIONS_CLEANUP,
  owner,
  type Resource,
  type ResourceState,
  RESOURCE_WRAPPERS,
  vueApi,
  WATCHERS,
} from "./state.js";
import {
  acquiresBeforeTeardown,
  entryInScope,
  isComposable,
  sharedListenerCleanup,
} from "./vue-owner.js";
import { insideWatcher, isCleanupRegistration, releasedOnTeardown } from "./watchers.js";

export function disposes(state: ResourceState, node: Node, resource: Resource): boolean {
  if (node.type !== "CallExpression") return false;
  if (resource.event) {
    const { event } = resource;
    const callee = unwrapExpression(node.callee, RESOURCE_WRAPPERS);
    return (
      (browserApi(state, callee) === "removeEventListener" ||
        (callee.type === "MemberExpression" && memberName(callee) === "removeEventListener")) &&
      event.target !== undefined &&
      listenerTarget(state, callee) === event.target &&
      event.type !== undefined &&
      identity(state, node.arguments.at(0)) === event.type &&
      event.listener !== undefined &&
      identity(state, node.arguments.at(1)) === event.listener &&
      event.capture !== undefined &&
      captureValue(node.arguments.at(2)) === event.capture &&
      !changedAfterAcquisition(state, event.target, resource, node) &&
      !changedAfterAcquisition(state, event.type, resource, node) &&
      !changedAfterAcquisition(state, event.listener, resource, node)
    );
  }
  return (
    releases(state, node, resource) &&
    !changedAfterAcquisition(state, resource.handle, resource, node)
  );
}

function releases(state: ResourceState, node: Node, resource: Resource): boolean {
  if (node.type !== "CallExpression" || !resource.handle) return false;
  if (resource.kind === "interval" || resource.kind === "timeout") {
    return (
      ["clearInterval", "clearTimeout"].includes(browserApi(state, node.callee) ?? "") &&
      identity(state, node.arguments.at(0)) === resource.handle
    );
  }
  const callee = unwrapExpression(node.callee, RESOURCE_WRAPPERS);
  return (
    callee.type === "MemberExpression" &&
    memberName(callee) === (resource.kind === "observer" ? "disconnect" : "close") &&
    identity(state, callee.object) === resource.handle
  );
}

function changedAfterAcquisition(
  state: ResourceState,
  key: string | undefined,
  resource: Resource,
  disposal: Node,
): boolean {
  if (!key) return false;
  for (const node of state.nodes) {
    if (
      node.start <= resource.node.start ||
      (owner(state, node) === owner(state, disposal) && node.start > disposal.start)
    )
      continue;
    if (
      node.type === "AssignmentExpression" &&
      unwrapExpression(node.right, RESOURCE_WRAPPERS) !== resource.node &&
      replaces(identity(state, node.left), key)
    )
      return true;
    if (node.type === "UpdateExpression" && replaces(identity(state, node.argument), key))
      return true;
  }
  return false;
}

function replaces(written: string | undefined, captured: string): boolean {
  return written !== undefined && (written === captured || captured.startsWith(`${written}[`));
}

export function transfers(state: ResourceState, resource: Resource): boolean {
  if (!isFunctionOwned(resource)) return false;
  if (discardedCallbackReturn(state, resource.owner)) return false;
  if (
    resource.handle &&
    executes(
      state,
      resource.owner.body,
      (node) =>
        node.type === "ReturnStatement" && identity(state, node.argument) === resource.handle,
      resource,
      mayExit,
      resource.node,
    )
  )
    return true;

  let fn: Node = resource.owner;
  for (; isFunctionNode(fn); fn = owner(state, fn, false)) {
    if (!isComposable(state, fn)) continue;
    const returnsDisposer = (value: Node | null | undefined) => {
      const functions: (Node | null | undefined)[] =
        value?.type === "ObjectExpression"
          ? value.properties
              .filter((property) => property.type === "Property")
              .map((property) => property.value)
          : [value];
      return functions.some((expression) => {
        const disposer = callback(state, expression);
        return (
          !!disposer &&
          executes(state, disposer.body, (call) => disposesThrough(state, call, resource), resource)
        );
      });
    };
    return fn.body?.type === "BlockStatement"
      ? executes(
          state,
          fn.body,
          (node) => node.type === "ReturnStatement" && returnsDisposer(node.argument),
          resource,
        )
      : returnsDisposer(fn.body);
  }
  return false;
}

function discardedCallbackReturn(state: ResourceState, functionNode: FunctionNode): boolean {
  return state.nodes.some((node) => {
    if (node.type !== "CallExpression") return false;
    const api = vueApi(state, node.callee);
    const callbackArgument = api === "watch" ? node.arguments.at(1) : node.arguments.at(0);
    if (
      api &&
      (WATCHERS.has(api) || MOUNT_HOOKS.has(api)) &&
      callback(state, callbackArgument) === functionNode
    )
      return true;
    const callee = unwrapExpression(node.callee, RESOURCE_WRAPPERS);
    return (
      callee.type === "MemberExpression" &&
      memberName(callee) === "forEach" &&
      callback(state, node.arguments.at(0)) === functionNode
    );
  });
}

export function cleans(state: ResourceState, resource: Resource): boolean {
  if (
    executes(
      state,
      bodyOf(resource.owner),
      (node) =>
        node.start > resource.node.start &&
        owner(state, node, false) === owner(state, resource.node, false) &&
        disposes(state, node, resource),
      resource,
      mayExit,
      resource.node,
    )
  )
    return true;
  if (isFunctionOwned(resource) && optionsCleanup(state, resource)) return true;
  if (
    !insideWatcher(state, resource.node) &&
    lifecycleCleanup(state, resource.owner, resource, resource.node)
  )
    return true;
  if (helperCleanup(state, resource)) return true;
  if (!resource.event || insideWatcher(state, resource.node)) return false;
  for (
    let scope: Node | undefined = owner(state, resource.owner, false);
    scope !== resource.owner && scope;
    scope = isFunctionNode(scope) ? owner(state, scope, false) : undefined
  ) {
    if (lifecycleCleanup(state, scope, resource, entryInScope(state, resource.node, scope)))
      return true;
  }
  return sharedListenerCleanup(state, resource);
}

// `function start() { stop(); timer = setInterval(...) }` with `onBeforeUnmount(stop)`: a local
// helper that reuses one outer handle releases it before every reassignment, and teardown
// releases the last one, so no run's resource is lost.
function helperCleanup(state: ResourceState, resource: Resource): boolean {
  return (
    !resource.event &&
    isFunctionOwned(resource) &&
    !state.watchers.has(resource.owner) &&
    !insideWatcher(state, resource.node) &&
    owner(state, resource.node, false) === resource.owner &&
    releasesBeforeReuse(state, resource) &&
    releasedOnTeardown(state, resource)
  );
}

function optionsCleanup(state: ResourceState, resource: FunctionOwned): boolean {
  const option = componentOption(state, resource.owner);
  if (!option || !OPTIONS_ACQUIRE.has(option.name)) return false;
  if (!acquiresOnlyOnClient(state, resource.node) || !runsSynchronously(state, resource.node))
    return false;
  return option.options.properties.some((property) => {
    if (
      property.type !== "Property" ||
      !OPTIONS_CLEANUP.has(propertyName(property) ?? "") ||
      !isFunctionNode(property.value)
    )
      return false;
    return executes(
      state,
      property.value.body,
      (call) => disposes(state, call, resource),
      resource,
    );
  });
}

export function lifecycleCleanup(
  state: ResourceState,
  scope: Node,
  resource: Resource,
  reached?: Node,
): boolean {
  if (!acquiresBeforeTeardown(state, resource.node)) return false;
  return (
    executes(state, bodyOf(scope), releasesAtRegistration, resource, mayExit, reached) ||
    state.nodes.some(
      (registration) =>
        releasesAtRegistration(registration) &&
        executes(
          state,
          bodyOf(scope),
          (node) => node === registration,
          resource,
          mayExit,
          reached,
          registration,
        ),
    )
  );

  function releasesAtRegistration(node: Node): boolean {
    if (!isCleanupRegistration(state, node) || owner(state, node) !== scope) return false;
    if (!runsSynchronously(state, node, resource)) return false;
    const cleanup = callback(state, node.arguments.at(0));
    return (
      !!cleanup &&
      executes(
        state,
        cleanup.body,
        (call) =>
          resource.event ? disposesThrough(state, call, resource) : disposes(state, call, resource),
        resource,
      )
    );
  }
}

export function disposesThrough(
  state: ResourceState,
  node: Node,
  resource: Resource,
  seen = new Set<Node>(),
): boolean {
  if (node.type !== "CallExpression") return false;
  if (disposes(state, node, resource)) return true;
  const helper = callback(state, node.callee, true);
  if (!helper || helper.async || seen.has(helper)) return false;
  const next = new Set(seen).add(helper);
  return executes(
    state,
    helper.body,
    (call) => disposesThrough(state, call, resource, next),
    resource,
  );
}

// Helpers must release on every path through their own body: a `return` inside a helper
// returns to the caller, which still goes on to reuse the handle.
export function releasesThrough(
  state: ResourceState,
  node: Node,
  resource: Resource,
  deferred = false,
  seen = new Set<Node>(),
): boolean {
  if (node.type !== "CallExpression") return false;
  if (releases(state, node, resource)) return !emptiedBefore(state, node, resource);
  const helper = callback(state, node.callee, deferred);
  if (
    !helper ||
    (helper.type !== "ArrowFunctionExpression" && helper.generator) ||
    seen.has(helper)
  )
    return false;
  const next = new Set(seen).add(helper);
  return executes(
    state,
    helper.body,
    (call) =>
      (deferred ||
        (owner(state, call, false) === helper &&
          (!helper.async || !suspendsBefore(state, helper.body, call, resource)))) &&
      releasesThrough(state, call, resource, deferred, next),
    resource,
  );
}
