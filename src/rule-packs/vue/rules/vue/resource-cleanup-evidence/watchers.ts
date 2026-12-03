import type { AnyNode } from "../../../../../core/rule-authoring.js";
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
  importedApi,
  isFunction,
  LIFECYCLE_CLEANUP,
  owner,
  type Resource,
  type ResourceState,
  unwrap,
  vueApi,
  VUEUSE_CLEANUP,
  VUEUSE_SOURCES,
} from "./state.js";
import { acquiresBeforeTeardown, activeVueScope } from "./vue-owner.js";

export function cleansWatcher(state: ResourceState, resource: Resource): boolean {
  if (!state.watchers.has(resource.owner) || owner(state, resource.node, false) !== resource.owner)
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

function stableWatcherListener(state: ResourceState, resource: Resource): boolean {
  if (resource.event?.capture === undefined) return false;
  const stable = (expression: AnyNode) => {
    const node = unwrap(expression);
    if (node?.type === "Literal") return true;
    if (node?.type !== "Identifier") return false;
    const binding = state.bindings.get(node);
    return (
      !!binding &&
      binding.identifiers.every((identifier) => !within(identifier, resource.owner)) &&
      binding.references.every((reference) => !reference.isWrite() || reference.init)
    );
  };
  return (
    resource.event.browser &&
    stable(resource.node.arguments[0]) &&
    stable(resource.node.arguments[1])
  );
}

export function watcherCleanup(state: ResourceState, resource: Resource): boolean {
  const parameter = state.watchers.get(resource.owner);
  const registrar = parameter?.type === "Identifier" ? state.bindings.get(parameter) : undefined;
  return executes(
    state,
    resource.owner.body,
    (node) => {
      if (owner(state, node, false) !== resource.owner) return false;
      if (node.type !== "CallExpression") return false;
      const callee = unwrap(node.callee);
      const boundCleanup =
        registrar &&
        state.bindings.get(callee) === registrar &&
        !registrar.references.some(
          (reference) =>
            reference.isWrite() && (reference.identifier as AnyNode).start < node.start,
        );
      const watcherCleanup =
        vueApi(state, callee) === "onWatcherCleanup" &&
        !suspendsBefore(state, resource.owner.body, node, resource);
      if (!boundCleanup && !watcherCleanup) return false;
      const cleanup = callback(state, node.arguments[0]);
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

export function releasedOnTeardown(state: ResourceState, resource: Resource): boolean {
  if (!acquiresBeforeTeardown(state, resource.node)) return false;
  if (
    state.ctx.project.framework === "nuxt" &&
    state.ctx.project.nuxt?.ssr !== false &&
    !acquiresOnlyOnClient(state, resource.node)
  )
    return false;
  const registrationEvidence = { node: resource.node };
  const walk = (body: AnyNode, predicate: (node: AnyNode) => boolean) =>
    executes(state, body, predicate, resource);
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
      !executes(state, bodyOf(registeredIn), (n) => n === node, registrationEvidence) &&
      !registeredWithWatcher(state, node, calls, registrationEvidence)
    )
      return false;
    const teardown = callback(state, node.arguments[0]);
    if (!teardown) return false;
    return walk(withoutRunOnceGuard(state, teardown, resource), (call) =>
      resource.event
        ? disposesThrough(state, call, resource)
        : releasesThrough(state, call, resource, true),
    );
  });
}

// `if (live) { watch(...); onBeforeUnmount(...) }`: the teardown registers whenever the watcher does.
function registeredWithWatcher(
  state: ResourceState,
  registration: AnyNode,
  calls: AnyNode[],
  evidence: ConditionEvidence,
): boolean {
  return (
    calls.length > 0 &&
    calls.every((call) => {
      for (
        let current = state.parents.get(call);
        current && !isFunction(current);
        current = state.parents.get(current)
      ) {
        if (
          (current.type === "BlockStatement" || current.type === "Program") &&
          executes(state, current, (node) => node === registration, evidence, mayExit, call)
        )
          return true;
      }
      return false;
    })
  );
}

// Watcher callbacks run outside setup, where lifecycle hooks do not register.
export function insideWatcher(state: ResourceState, node: AnyNode): boolean {
  for (let current = state.parents.get(node); current; current = state.parents.get(current))
    if (state.watchers.has(current)) return true;
  return false;
}

export function isCleanupRegistration(state: ResourceState, node: AnyNode): boolean {
  return (
    node?.type === "CallExpression" &&
    (LIFECYCLE_CLEANUP.has(vueApi(state, node.callee) ?? "") ||
      VUEUSE_CLEANUP.has(importedApi(state, node.callee, VUEUSE_SOURCES) ?? ""))
  );
}

// `if (stopped) return; stopped = true; ...` only exits early when this teardown already ran
// past the guard, so the rest of the body is what every first run executes.
function withoutRunOnceGuard(state: ResourceState, teardown: AnyNode, resource: Resource): AnyNode {
  const body = teardown.body;
  const [guard, ...rest] = body?.type === "BlockStatement" ? body.body : [];
  const exit =
    guard?.consequent?.type === "BlockStatement" ? guard.consequent.body : [guard?.consequent];
  if (
    guard?.type !== "IfStatement" ||
    guard.alternate ||
    guard.test?.type !== "Identifier" ||
    exit.length !== 1 ||
    exit[0]?.type !== "ReturnStatement"
  )
    return body;
  const flag = state.bindings.get(guard.test);
  if (!flag || !(onlyRunsOnTeardown(state, teardown) || acquisitionStopsOn(state, flag, resource)))
    return body;
  const onlySetHere = flag?.references.every((reference) => {
    if (!reference.isWrite()) return true;
    const value = unwrap(reference.writeExpr);
    if (reference.init) return value?.type === "Literal" && !value.value;
    const at = (reference.identifier as AnyNode).start;
    return (
      value?.type === "Literal" && value.value === true && at > teardown.start && at < teardown.end
    );
  });
  return onlySetHere ? { ...body, body: rest } : body;
}

// `if (stopped || active) return; timer = setTimeout(...)`: once the flag is set, nothing
// acquires the handle again, so an earlier run of the teardown leaves nothing to release.
function acquisitionStopsOn(state: ResourceState, flag: Variable, resource: Resource): boolean {
  const mentions = (test: AnyNode): boolean =>
    (test?.type === "Identifier" && state.bindings.get(test) === flag) ||
    (test?.type === "LogicalExpression" &&
      test.operator === "||" &&
      (mentions(test.left) || mentions(test.right)));
  const statements = resource.owner.body?.type === "BlockStatement" ? resource.owner.body.body : [];
  return statements.some(
    (statement: AnyNode) =>
      statement.end <= resource.node.start &&
      statement.type === "IfStatement" &&
      mentions(statement.test) &&
      alwaysExits(state, statement.consequent),
  );
}

// A teardown that also runs earlier, e.g. a `stop()` called before teardown, may find its
// run-once flag already set.
function onlyRunsOnTeardown(state: ResourceState, teardown: AnyNode): boolean {
  const declarator = state.parents.get(teardown);
  const id = teardown.id ?? (declarator?.type === "VariableDeclarator" ? declarator.id : undefined);
  if (!id) return isCleanupRegistration(state, declarator);
  const variable = state.bindings.get(id);
  return (
    !!variable &&
    variable.references.every((reference) => {
      if (reference.init) return true;
      const call = state.parents.get(reference.identifier);
      return isCleanupRegistration(state, call) && call.arguments[0] === reference.identifier;
    })
  );
}
