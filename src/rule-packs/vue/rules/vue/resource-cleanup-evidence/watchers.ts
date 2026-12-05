import {
  type FunctionNode,
  isFunctionNode,
  type Node,
  type NodeOf,
  scopeNode,
  unwrapExpression,
} from "../../../../../core/ast.js";
import { type ScopeVariable as Variable } from "../../../../../core/internal/script-scope.js";
import { disposes, disposesThrough, releasesThrough } from "./cleanup.js";
import {
  acquiresOnlyOnClient,
  alwaysExits,
  executes,
  mayExit,
  runsSynchronously,
  suspendsBefore,
  within,
} from "./control-flow.js";
import { releasesBeforeReuse } from "./reuse.js";
import {
  bodyOf,
  callback,
  type ConditionEvidence,
  type FunctionOwned,
  importedApi,
  isFunctionOwned,
  LIFECYCLE_CLEANUP,
  owner,
  parentNode,
  type Resource,
  type ResourceState,
  RESOURCE_WRAPPERS,
  vueApi,
  VUEUSE_CLEANUP,
  VUEUSE_SOURCES,
} from "./state.js";
import { acquiresBeforeTeardown, activeVueScope } from "./vue-owner.js";

export function cleansWatcher(state: ResourceState, resource: Resource): boolean {
  if (
    !isFunctionOwned(resource) ||
    !state.watchers.has(resource.owner) ||
    owner(state, resource.node, false) !== resource.owner
  )
    return false;
  if (releasesBeforeReuse(state, resource) && releasedOnTeardown(state, resource)) return true;
  if (
    resource.event &&
    stableWatcherListener(state, resource) &&
    releasedOnTeardown(state, resource)
  )
    return true;
  return (
    watcherCleanup(state, resource) ||
    executes(
      state,
      resource.owner.body,
      (node) =>
        owner(state, node, false) === resource.owner &&
        node.start > resource.node.start &&
        disposes(state, node, resource),
      resource,
      mayExit,
      resource.node,
    )
  );
}

function stableWatcherListener(state: ResourceState, resource: FunctionOwned): boolean {
  if (resource.event?.capture === undefined) return false;
  const stable = (expression: Node | undefined) => {
    const node = unwrapExpression(expression, RESOURCE_WRAPPERS);
    if (node?.type === "Literal") return true;
    if (node?.type !== "Identifier") return false;
    const binding = state.bindings.get(node);
    return (
      !!binding &&
      binding.identifiers.every((identifier) => !within(scopeNode(identifier), resource.owner)) &&
      binding.references.every((reference) => !reference.isWrite() || reference.init)
    );
  };
  return (
    resource.event.browser &&
    stable(resource.node.arguments.at(0)) &&
    stable(resource.node.arguments.at(1))
  );
}

export function watcherCleanup(state: ResourceState, resource: FunctionOwned): boolean {
  const parameter = state.watchers.get(resource.owner);
  const registrar = parameter?.type === "Identifier" ? state.bindings.get(parameter) : undefined;
  return executes(
    state,
    resource.owner.body,
    (node) => {
      if (owner(state, node, false) !== resource.owner) return false;
      if (node.type !== "CallExpression") return false;
      const callee = unwrapExpression(node.callee, RESOURCE_WRAPPERS);
      const boundCleanup =
        registrar &&
        state.bindings.get(callee) === registrar &&
        !registrar.references.some(
          (reference) => reference.isWrite() && scopeNode(reference.identifier).start < node.start,
        );
      const watcherCleanup =
        vueApi(state, callee) === "onWatcherCleanup" &&
        !suspendsBefore(state, resource.owner.body, node, resource);
      if (!boundCleanup && !watcherCleanup) return false;
      const cleanup = callback(state, node.arguments.at(0));
      return (
        !!cleanup &&
        executes(
          state,
          cleanup.body,
          (call) =>
            resource.event
              ? disposesThrough(state, call, resource)
              : disposes(state, call, resource),
          resource,
        )
      );
    },
    resource,
    mayExit,
    resource.node,
  );
}

export function releasedOnTeardown(state: ResourceState, resource: FunctionOwned): boolean {
  if (!acquiresBeforeTeardown(state, resource.node)) return false;
  if (
    state.ctx.project.framework === "nuxt" &&
    state.ctx.project.nuxt?.ssr !== false &&
    !acquiresOnlyOnClient(state, resource.node)
  )
    return false;
  const registrationEvidence = { node: resource.node };
  return state.nodes.some((node) => {
    if (
      !isCleanupRegistration(state, node) ||
      insideWatcher(state, node) ||
      !runsSynchronously(state, node, registrationEvidence)
    )
      return false;
    const registeredIn = owner(state, node);
    const calls = state.watcherCalls.get(resource.owner) ?? [];
    if (!calls.every((call) => owner(state, call) === registeredIn)) return false;
    if (!state.watchers.has(resource.owner)) {
      // A helper's teardown counts only when it registers in the live setup or composable that
      // declares the helper, not in an uncalled function, a watcher, or another composable.
      const scope = activeVueScope(state, node);
      if (!scope || resource.owner.start < scope.start || resource.owner.end > scope.end)
        return false;
    }
    if (
      !executes(
        state,
        bodyOf(registeredIn),
        (n) => n === node,
        registrationEvidence,
        mayExit,
        undefined,
        node,
      ) &&
      !registeredWithWatcher(state, node, calls, registrationEvidence)
    )
      return false;
    const teardown = callback(state, node.arguments.at(0));
    if (!teardown) return false;
    return executes(
      state,
      withoutRunOnceGuard(state, teardown, resource),
      (call) =>
        resource.event
          ? disposesThrough(state, call, resource)
          : releasesThrough(state, call, resource, true),
      resource,
    );
  });
}

// `if (live) { watch(...); onBeforeUnmount(...) }`: the teardown registers whenever the watcher does.
function registeredWithWatcher(
  state: ResourceState,
  registration: Node,
  calls: NodeOf<"CallExpression">[],
  evidence: ConditionEvidence,
): boolean {
  return (
    calls.length > 0 &&
    calls.every((call) => {
      for (
        let current = parentNode(state, call);
        current && !isFunctionNode(current);
        current = parentNode(state, current)
      ) {
        if (
          (current.type === "BlockStatement" || current.type === "Program") &&
          executes(
            state,
            current,
            (node) => node === registration,
            evidence,
            mayExit,
            call,
            registration,
          )
        )
          return true;
      }
      return false;
    })
  );
}

// Watcher callbacks run outside setup, where lifecycle hooks do not register.
export function insideWatcher(state: ResourceState, node: Node): boolean {
  for (let current = parentNode(state, node); current; current = parentNode(state, current))
    if (state.watchers.has(current)) return true;
  return false;
}

export function isCleanupRegistration(
  state: ResourceState,
  node: Node | null | undefined,
): node is NodeOf<"CallExpression"> {
  return (
    node?.type === "CallExpression" &&
    (LIFECYCLE_CLEANUP.has(vueApi(state, node.callee) ?? "") ||
      VUEUSE_CLEANUP.has(importedApi(state, node.callee, VUEUSE_SOURCES) ?? ""))
  );
}

// `if (stopped) return; stopped = true; ...` only exits early when this teardown already ran
// past the guard, so the rest of the body is what every first run executes.
function withoutRunOnceGuard(
  state: ResourceState,
  teardown: FunctionNode,
  resource: FunctionOwned,
): Node | null {
  const body = teardown.body;
  if (body?.type !== "BlockStatement") return body;
  const guard = body.body.at(0);
  const rest = body.body.slice(1);
  if (guard?.type !== "IfStatement" || guard.alternate || guard.test.type !== "Identifier")
    return body;
  const exit =
    guard.consequent.type === "BlockStatement" ? guard.consequent.body : [guard.consequent];
  if (exit.length !== 1 || exit.at(0)?.type !== "ReturnStatement") return body;
  const flag = state.bindings.get(guard.test);
  if (!flag || !(onlyRunsOnTeardown(state, teardown) || acquisitionStopsOn(state, flag, resource)))
    return body;
  const onlySetHere = flag.references.every((reference) => {
    if (!reference.isWrite()) return true;
    const value = unwrapExpression(scopeNode(reference.writeExpr), RESOURCE_WRAPPERS);
    if (reference.init) return value?.type === "Literal" && !value.value;
    const at = scopeNode(reference.identifier).start;
    return (
      value?.type === "Literal" && value.value === true && at > teardown.start && at < teardown.end
    );
  });
  return onlySetHere ? { ...body, body: rest } : body;
}

// `if (stopped || active) return; timer = setTimeout(...)`: once the flag is set, nothing
// acquires the handle again, so an earlier run of the teardown leaves nothing to release.
function acquisitionStopsOn(
  state: ResourceState,
  flag: Variable,
  resource: FunctionOwned,
): boolean {
  const mentions = (test: Node | null | undefined): boolean =>
    (test?.type === "Identifier" && state.bindings.get(test) === flag) ||
    (test?.type === "LogicalExpression" &&
      test.operator === "||" &&
      (mentions(test.left) || mentions(test.right)));
  const statements = resource.owner.body?.type === "BlockStatement" ? resource.owner.body.body : [];
  return statements.some(
    (statement) =>
      statement.end <= resource.node.start &&
      statement.type === "IfStatement" &&
      mentions(statement.test) &&
      alwaysExits(state, statement.consequent),
  );
}

// A teardown that also runs earlier, e.g. a `stop()` called before teardown, may find its
// run-once flag already set.
function onlyRunsOnTeardown(state: ResourceState, teardown: FunctionNode): boolean {
  const declarator = parentNode(state, teardown);
  const id = teardown.id ?? (declarator?.type === "VariableDeclarator" ? declarator.id : undefined);
  if (!id) return isCleanupRegistration(state, declarator);
  const variable = state.bindings.get(id);
  return (
    !!variable &&
    variable.references.every((reference) => {
      if (reference.init) return true;
      const identifier = scopeNode(reference.identifier);
      const call = parentNode(state, identifier);
      return isCleanupRegistration(state, call) && call.arguments.at(0) === identifier;
    })
  );
}
