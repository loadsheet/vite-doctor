import {
  isFunctionNode,
  isNullish,
  unwrapExpression,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import { releasesThrough } from "./cleanup.js";
import {
  alwaysExits,
  exclusiveBranches,
  executes,
  suspendsBefore,
  within,
} from "./control-flow.js";
import {
  bindingOf,
  type FunctionOwned,
  identity,
  owner,
  parentNode,
  type Resource,
  type ResourceKind,
  type ResourceState,
  RESOURCE_WRAPPERS,
  vueApi,
} from "./state.js";

type Search = (body: Node | null | undefined, predicate: (node: Node) => boolean) => boolean;

// `timer = undefined; clearInterval(timer)` releases nothing.
export function emptiedBefore(state: ResourceState, release: Node, resource: Resource): boolean {
  const scope = owner(state, release, false);
  const previous = state.nodes
    .filter(
      (node): node is NodeOf<"AssignmentExpression"> =>
        node.type === "AssignmentExpression" &&
        node.end <= release.start &&
        node.start > scope.start &&
        owner(state, node, false) === scope &&
        identity(state, node.left) === resource.handle,
    )
    .at(-1);
  return (
    !!previous &&
    isNullish(unwrapExpression(previous.right, RESOURCE_WRAPPERS), (id) => !bindingOf(state, id))
  );
}

// A watcher that reuses one outer handle owns the previous run's resource through that handle:
// releasing it before every reassignment plus on teardown is the cleanup onWatcherCleanup would do.
export function releasesBeforeReuse(state: ResourceState, resource: FunctionOwned): boolean {
  const { handle } = resource;
  if (!handle || resource.kind === "listener") return false;
  // A path that returns early never reaches the acquisition, so only paths that always exit
  // stop the search.
  const runReaches: Search = (body, predicate) =>
    executes(state, body, predicate, resource, alwaysExits);
  return (
    !overwrittenInRun(state, resource, runReaches) &&
    (runReaches(
      resource.owner.body,
      (node) => node.start < resource.node.start && releasesThrough(state, node, resource),
    ) ||
      acquiredOnlyWhenEmpty(state, resource, handle) ||
      releasedOnEnteringPreviousValue(state, resource))
  );
}

// `if (!timer) timer = setInterval(...)`: the handle is empty at the acquisition, so nothing is
// lost, as long as every write that empties the handle releases it first.
function acquiredOnlyWhenEmpty(state: ResourceState, resource: FunctionOwned, handle: string) {
  if (suspendsBefore(state, resource.owner.body, resource.node, resource)) return false;
  if (
    !guardedBy(state, resource, (test) => impliesEmpty(state, test, handle)) &&
    !exitsWhenPresent(state, resource, handle)
  )
    return false;
  return state.nodes.every((node) => {
    if (node.type === "UpdateExpression" && identity(state, node.argument) === resource.handle)
      return false;
    if (node.type !== "AssignmentExpression" || identity(state, node.left) !== resource.handle)
      return true;
    if (node.operator !== "=") return false;
    if (acquisitionKind(state, node.right) === resource.kind) return true;
    if (!empties(state, node.right)) return false;
    if (resource.kind === "timeout" && within(node, resource.node.arguments.at(0))) return true;
    return releasedOnPathTo(state, node, owner(state, node, false), resource, () => true);
  });
}

// `watch(status, (value, previous) => { if (value === "on") clear(); else if (previous === "on") acquire() })`:
// the run before an acquisition saw the value "on" and released the handle, and only this
// watcher writes it.
function releasedOnEnteringPreviousValue(state: ResourceState, resource: FunctionOwned): boolean {
  const calls = state.watcherCalls.get(resource.owner) ?? [];
  if (calls.length !== 1 || vueApi(state, calls.at(0)?.callee) !== "watch") return false;
  if (suspendsBefore(state, resource.owner.body, resource.node, resource)) return false;
  const current = resource.owner.params.at(0);
  const previous = resource.owner.params.at(1);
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
  matches: (test: Node) => boolean,
): boolean {
  for (
    let child: Node = resource.node, current = parentNode(state, child);
    current && current !== resource.owner;
    child = current, current = parentNode(state, current)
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

// `if (timer !== null) return; timer = setInterval(...)`: the run only reaches the acquisition
// when the handle is empty.
function exitsWhenPresent(state: ResourceState, resource: Resource, handle: string): boolean {
  for (
    let child: Node = resource.node, current = parentNode(state, child);
    current && current !== resource.owner;
    child = current, current = parentNode(state, current)
  ) {
    if (
      current.type === "ForStatement" ||
      current.type === "ForInStatement" ||
      current.type === "ForOfStatement" ||
      current.type === "WhileStatement" ||
      current.type === "DoWhileStatement"
    )
      return false;
    if (current.type !== "BlockStatement") continue;
    for (const statement of current.body) {
      if (statement === child) break;
      if (
        statement.type === "IfStatement" &&
        !statement.alternate &&
        alwaysExits(state, statement.consequent) &&
        impliesPresent(state, statement.test, handle)
      )
        return true;
    }
  }
  return false;
}

function impliesPresent(state: ResourceState, test: Node, handle: string): boolean {
  const node = unwrapExpression(test, RESOURCE_WRAPPERS);
  if (identity(state, node) === handle) return true;
  if (node.type === "LogicalExpression" && node.operator === "||")
    return impliesPresent(state, node.left, handle) || impliesPresent(state, node.right, handle);
  if (node.type === "BinaryExpression" && (node.operator === "!==" || node.operator === "!=")) {
    const sides = [node.left, node.right];
    return (
      sides.some((side) =>
        isNullish(unwrapExpression(side, RESOURCE_WRAPPERS), (id) => !bindingOf(state, id)),
      ) && sides.some((side) => identity(state, side) === handle)
    );
  }
  return false;
}

function impliesEmpty(state: ResourceState, test: Node, handle: string): boolean {
  const node = unwrapExpression(test, RESOURCE_WRAPPERS);
  if (node.type === "UnaryExpression" && node.operator === "!")
    return identity(state, node.argument) === handle;
  if (node.type === "LogicalExpression" && node.operator === "&&")
    return impliesEmpty(state, node.left, handle) || impliesEmpty(state, node.right, handle);
  if (node.type === "BinaryExpression" && (node.operator === "===" || node.operator === "==")) {
    const sides = [node.left, node.right];
    return (
      sides.some((side) =>
        isNullish(unwrapExpression(side, RESOURCE_WRAPPERS), (id) => !bindingOf(state, id)),
      ) && sides.some((side) => identity(state, side) === handle)
    );
  }
  return false;
}

function comparedLiteral(
  state: ResourceState,
  test: Node,
  parameter: Node,
): { literal: unknown } | undefined {
  const node = unwrapExpression(test, RESOURCE_WRAPPERS);
  if (node.type !== "BinaryExpression" || (node.operator !== "===" && node.operator !== "=="))
    return undefined;
  const variable = bindingOf(state, parameter);
  for (const [side, other] of [
    [node.left, node.right],
    [node.right, node.left],
  ]) {
    const value = unwrapExpression(other, RESOURCE_WRAPPERS);
    const sideNode = unwrapExpression(side, RESOURCE_WRAPPERS);
    if (
      sideNode.type === "Identifier" &&
      variable &&
      state.bindings.get(sideNode) === variable &&
      value.type === "Literal" &&
      value.value !== null
    )
      return { literal: value.value };
  }
  return undefined;
}

function acquisitionKind(state: ResourceState, expression: Node): ResourceKind | undefined {
  const node = unwrapExpression(expression, RESOURCE_WRAPPERS);
  return state.resources.find((resource) => resource.node === node)?.kind;
}

function empties(state: ResourceState, expression: Node): boolean {
  const value = unwrapExpression(expression, RESOURCE_WRAPPERS);
  return (
    isNullish(unwrapExpression(value, RESOURCE_WRAPPERS), (id) => !bindingOf(state, id)) ||
    (value.type === "Literal" && !value.value)
  );
}

// Whether every path from the start of `region` to `target` releases the resource first.
function releasedOnPathTo(
  state: ResourceState,
  target: Node,
  region: Node | undefined,
  resource: Resource,
  after: (node: Node) => boolean,
): boolean {
  for (
    let child = target, current = parentNode(state, target);
    current;
    child = current, current = parentNode(state, current)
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
    if (current === region || isFunctionNode(current)) break;
  }
  return false;
}

// Writing the handle again later in the same run, without releasing it first, loses this
// acquisition: neither the next run nor teardown can release it any more.
function overwrittenInRun(
  state: ResourceState,
  resource: FunctionOwned,
  runReaches: Search,
): boolean {
  const overwrite = state.nodes.find(
    (node): node is NodeOf<"AssignmentExpression"> =>
      node.type === "AssignmentExpression" &&
      node.start > resource.node.end &&
      owner(state, node, false) === resource.owner &&
      identity(state, node.left) === resource.handle &&
      !exclusiveBranches(state, node, resource.node),
  );
  if (!overwrite) return false;
  let region = parentNode(state, resource.node);
  while (region && !(region.start <= overwrite.start && region.end >= overwrite.end))
    region = parentNode(state, region);
  const releasedAfterAcquisition = (node: Node) =>
    node.start > resource.node.end && node.end < overwrite.start;
  return (
    !runReaches(
      region,
      (node) => releasedAfterAcquisition(node) && releasesThrough(state, node, resource),
    ) && !releasedOnPathTo(state, overwrite, region, resource, releasedAfterAcquisition)
  );
}
