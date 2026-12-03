import type { AnyNode } from "../../../../../core/rule-authoring.js";
import { releasesThrough } from "./cleanup.js";
import {
  alwaysExits,
  exclusiveBranches,
  executes,
  isNullish,
  suspendsBefore,
  within,
} from "./control-flow.js";
import {
  identity,
  isFunction,
  owner,
  type Resource,
  type ResourceKind,
  type ResourceState,
  unwrap,
  vueApi,
} from "./state.js";

// `timer = undefined; clearInterval(timer)` releases nothing.
export function emptiedBefore(state: ResourceState, release: AnyNode, resource: Resource): boolean {
  const scope = owner(state, release, false);
  const previous = state.nodes
    .filter(
      (node) =>
        node.type === "AssignmentExpression" &&
        node.end <= release.start &&
        node.start > scope.start &&
        owner(state, node, false) === scope &&
        identity(state, node.left) === resource.handle,
    )
    .at(-1);
  return !!previous && isNullish(state, previous.right);
}

// A watcher that reuses one outer handle owns the previous run's resource through that handle:
// releasing it before every reassignment plus on teardown is the cleanup onWatcherCleanup would do.
export function releasesBeforeReuse(state: ResourceState, resource: Resource): boolean {
  if (!resource.handle || resource.kind === "listener") return false;
  // A path that returns early never reaches the acquisition, so only paths that always exit
  // stop the search.
  const walk = (body: AnyNode, predicate: (node: AnyNode) => boolean) =>
    executes(state, body, predicate, resource, alwaysExits);
  return (
    !overwrittenInRun(state, resource, walk) &&
    (walk(
      resource.owner.body,
      (node) => node.start < resource.node.start && releasesThrough(state, node, resource),
    ) ||
      acquiredOnlyWhenEmpty(state, resource) ||
      releasedOnEnteringPreviousValue(state, resource))
  );
}

// `if (!timer) timer = setInterval(...)`: the handle is empty at the acquisition, so nothing is
// lost, as long as every write that empties the handle releases it first.
function acquiredOnlyWhenEmpty(state: ResourceState, resource: Resource): boolean {
  if (suspendsBefore(state, resource.owner.body, resource.node, resource)) return false;
  if (!guardedBy(state, resource, (test) => impliesEmpty(state, test, resource.handle!)))
    return false;
  return state.nodes.every((node) => {
    if (node.type === "UpdateExpression" && identity(state, node.argument) === resource.handle)
      return false;
    if (node.type !== "AssignmentExpression" || identity(state, node.left) !== resource.handle)
      return true;
    if (node.operator !== "=") return false;
    if (acquisitionKind(state, node.right) === resource.kind) return true;
    if (!empties(state, node.right)) return false;
    if (resource.kind === "timeout" && within(node, resource.node.arguments[0])) return true;
    return releasedOnPathTo(state, node, owner(state, node, false), resource, () => true);
  });
}

// `watch(status, (value, previous) => { if (value === "on") clear(); else if (previous === "on") acquire() })`:
// the run before an acquisition saw the value "on" and released the handle, and only this
// watcher writes it.
function releasedOnEnteringPreviousValue(state: ResourceState, resource: Resource): boolean {
  const calls = state.watcherCalls.get(resource.owner) ?? [];
  if (calls.length !== 1 || vueApi(state, calls[0].callee) !== "watch") return false;
  if (suspendsBefore(state, resource.owner.body, resource.node, resource)) return false;
  const [current, previous] = resource.owner.params;
  if (current?.type !== "Identifier" || previous?.type !== "Identifier") return false;
  let entered: unknown;
  const found = guardedBy(state, resource, (test) => {
    const value = comparedLiteral(state, test, previous);
    if (value === undefined) return false;
    entered = value.literal;
    return true;
  });
  if (!found) return false;
  const writtenOnlyHere = state.nodes.every(
    (node) =>
      !(
        (node.type === "AssignmentExpression" && identity(state, node.left) === resource.handle) ||
        (node.type === "UpdateExpression" && identity(state, node.argument) === resource.handle)
      ) || owner(state, node, false) === resource.owner,
  );
  if (!writtenOnlyHere) return false;
  return executes(
    state,
    resource.owner.body,
    (node) =>
      node.type === "IfStatement" &&
      comparedLiteral(state, node.test, current)?.literal === entered &&
      executes(state, node.consequent, (call) => releasesThrough(state, call, resource), resource),
    resource,
  );
}

function guardedBy(
  state: ResourceState,
  resource: Resource,
  matches: (test: AnyNode) => boolean,
): boolean {
  for (
    let child = resource.node, current = state.parents.get(child);
    current && current !== resource.owner;
    child = current, current = state.parents.get(current)
  ) {
    if (
      (current.type === "IfStatement" || current.type === "ConditionalExpression") &&
      current.consequent === child &&
      matches(current.test)
    )
      return true;
  }
  return false;
}

function impliesEmpty(state: ResourceState, test: AnyNode, handle: string): boolean {
  const node = unwrap(test);
  if (node?.type === "UnaryExpression" && node.operator === "!")
    return identity(state, node.argument) === handle;
  if (node?.type === "LogicalExpression" && node.operator === "&&")
    return impliesEmpty(state, node.left, handle) || impliesEmpty(state, node.right, handle);
  if (node?.type === "BinaryExpression" && (node.operator === "===" || node.operator === "==")) {
    const sides = [node.left, node.right];
    return (
      sides.some((side) => isNullish(state, side)) &&
      sides.some((side) => identity(state, side) === handle)
    );
  }
  return false;
}

function comparedLiteral(
  state: ResourceState,
  test: AnyNode,
  parameter: AnyNode,
): { literal: unknown } | undefined {
  const node = unwrap(test);
  if (node?.type !== "BinaryExpression" || (node.operator !== "===" && node.operator !== "=="))
    return undefined;
  const variable = state.bindings.get(parameter);
  for (const [side, other] of [
    [node.left, node.right],
    [node.right, node.left],
  ]) {
    const value = unwrap(other);
    if (
      unwrap(side)?.type === "Identifier" &&
      variable &&
      state.bindings.get(unwrap(side)) === variable &&
      value?.type === "Literal" &&
      value.value !== null
    )
      return { literal: value.value };
  }
  return undefined;
}

function acquisitionKind(state: ResourceState, expression: AnyNode): ResourceKind | undefined {
  const node = unwrap(expression);
  return state.resources.find((resource) => resource.node === node)?.kind;
}

function empties(state: ResourceState, expression: AnyNode): boolean {
  const value = unwrap(expression);
  return isNullish(state, value) || (value?.type === "Literal" && !value.value);
}

// Whether every path from the start of `region` to `target` releases the resource first.
function releasedOnPathTo(
  state: ResourceState,
  target: AnyNode,
  region: AnyNode,
  resource: Resource,
  after: (node: AnyNode) => boolean,
): boolean {
  for (
    let child = target, current = state.parents.get(target);
    current;
    child = current, current = state.parents.get(current)
  ) {
    if (current.type === "BlockStatement" || current.type === "Program") {
      for (const statement of current.body) {
        if (statement === child) break;
        if (
          executes(
            state,
            statement,
            (node) => after(node) && releasesThrough(state, node, resource),
            resource,
            alwaysExits,
          )
        )
          return true;
      }
    }
    if (current === region || isFunction(current)) break;
  }
  return false;
}

// Writing the handle again later in the same run, without releasing it first, loses this
// acquisition: neither the next run nor teardown can release it any more.
function overwrittenInRun(
  state: ResourceState,
  resource: Resource,
  walk: (body: AnyNode, predicate: (node: AnyNode) => boolean) => boolean,
): boolean {
  const overwrite = state.nodes.find(
    (node) =>
      node.type === "AssignmentExpression" &&
      node.start > resource.node.end &&
      owner(state, node, false) === resource.owner &&
      identity(state, node.left) === resource.handle &&
      !exclusiveBranches(state, node, resource.node),
  );
  if (!overwrite) return false;
  let region = state.parents.get(resource.node);
  while (region && !(region.start <= overwrite.start && region.end >= overwrite.end))
    region = state.parents.get(region);
  const releasedAfterAcquisition = (node: AnyNode) =>
    node.start > resource.node.end && node.end < overwrite.start;
  return (
    !walk(
      region,
      (node) => releasedAfterAcquisition(node) && releasesThrough(state, node, resource),
    ) && !releasedOnPathTo(state, overwrite, region, resource, releasedAfterAcquisition)
  );
}
