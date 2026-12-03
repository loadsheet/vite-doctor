import type { AnyNode } from "../../../../../core/rule-authoring.js";
import { isClientGuardedExecution } from "../../../../../core/internal/doctor-helpers.js";
import {
  bodyOf,
  browserApi,
  callback,
  children,
  componentOption,
  type ConditionEvidence,
  exported,
  functionBinding,
  identity,
  isComponentSetup,
  isFunction,
  isImportMeta,
  memberName,
  MOUNT_HOOKS,
  owner,
  propertyName,
  type ResourceState,
  unwrap,
  vueApi,
} from "./state.js";
import { callSites, isScopeHook } from "./vue-owner.js";

function conditionValue(
  state: ResourceState,
  node: AnyNode,
  resource?: ConditionEvidence,
): boolean | undefined {
  node = unwrap(node);
  if (node?.type === "Literal") return Boolean(node.value);
  const clientValue = clientFlagValue(state, node);
  if (resource && clientValue !== undefined && acquiresOnlyOnClient(state, resource.node))
    return clientValue;
  if (node?.type === "UnaryExpression" && node.operator === "!") {
    const value = conditionValue(state, node.argument, resource);
    return value === undefined ? undefined : !value;
  }
  const key = identity(state, node);
  if (key !== undefined && (key === resource?.handle || key === resource?.event?.target))
    return true;
  if (resource?.handle && node?.type === "BinaryExpression") {
    const sides = [node.left, node.right];
    const nullish = sides.some((side) => isNullish(state, side));
    if (nullish && sides.some((side) => identity(state, side) === resource.handle)) {
      if (node.operator === "!==" || node.operator === "!=") return true;
      if (node.operator === "===" || node.operator === "==") return false;
    }
  }
  return undefined;
}

function clientFlagValue(state: ResourceState, node: AnyNode): boolean | undefined {
  node = unwrap(node);
  if (state.ctx.project.framework !== "nuxt" || !node) return undefined;
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const value = clientFlagValue(state, node.argument);
    return value === undefined ? undefined : !value;
  }
  if (node.type !== "MemberExpression") return undefined;
  const object = unwrap(node.object);
  if (
    isImportMeta(object) ? node.computed : object?.name !== "process" || state.bindings.get(object)
  )
    return undefined;
  const name = memberName(node);
  return name === "client" ? true : name === "server" ? false : undefined;
}

function insideClientGuard(state: ResourceState, node: AnyNode): boolean {
  for (
    let parent = state.parents.get(node);
    parent;
    node = parent, parent = state.parents.get(node)
  ) {
    if (
      (["IfStatement", "ConditionalExpression"].includes(parent.type) &&
        ((parent.consequent === node && clientFlagValue(state, parent.test) === true) ||
          (parent.alternate === node && clientFlagValue(state, parent.test) === false))) ||
      (parent.type === "LogicalExpression" &&
        parent.right === node &&
        ((parent.operator === "&&" && clientFlagValue(state, parent.left) === true) ||
          (parent.operator === "||" && clientFlagValue(state, parent.left) === false)))
    )
      return true;
  }
  return false;
}

export function acquiresOnlyOnClient(state: ResourceState, acquisition: AnyNode): boolean {
  const callee = unwrap(acquisition.callee);
  const receiver = unwrap(callee.object);
  if (callee.type === "Identifier" && browserApi(state, callee) === "addEventListener") return true;
  if (browserApi(state, callee) && ["window", "document", "self"].includes(receiver?.name))
    return true;
  return runsOnlyOnClient(state, acquisition);
}

function runsOnlyOnClient(state: ResourceState, node: AnyNode, seen = new Set<AnyNode>()): boolean {
  const scope = owner(state, node, false);
  if (isMountCallback(state, scope)) return true;
  const option = componentOption(state, scope);
  if (option?.factory === "createApp" || ["beforeMount", "mounted"].includes(option?.name ?? ""))
    return true;
  if (insideClientGuard(state, node)) return true;
  const calls = state.watcherCalls.get(scope);
  if (calls?.length) {
    if (seen.has(scope)) return false;
    const next = new Set(seen).add(scope);
    // `watch(open, onChange)` is lazy, but a direct `onChange(true)` from setup runs during SSR.
    const direct = (functionBinding(state, scope)?.references ?? []).flatMap((reference) => {
      const call = state.parents.get(reference.identifier);
      return call?.type === "CallExpression" && call.callee === reference.identifier ? [call] : [];
    });
    return (
      direct.every((site) => runsOnlyOnClient(state, site, next)) &&
      calls.every((call) => {
        const callOwner = owner(state, call, false);
        return (
          insideClientGuard(state, call) ||
          skipsDuringSsr(state, call) ||
          isMountCallback(state, callOwner) ||
          (state.clientComponent &&
            (state.setupPrograms.has(callOwner) || isComponentSetup(state, callOwner))) ||
          (state.emptyOnServer &&
            vueApi(state, call.callee) === "watch" &&
            call.arguments[1] === scope &&
            isClientGuardedExecution(
              node,
              {
                source: state.ctx.file.text,
                nuxt: state.ctx.project.nuxt,
                vueSfc: true,
                emptyOnServer: state.emptyOnServer,
              },
              () => false,
            ))
        );
      })
    );
  }
  // A local helper runs only on the client when every caller does, e.g. a lazy watcher.
  if (!isFunction(scope) || seen.has(scope) || exported(state, scope)) return false;
  if (isScopeHook(state, state.parents.get(scope), scope)) return false;
  const sites = callSites(state, scope);
  const next = new Set(seen).add(scope);
  return (
    !!sites?.length &&
    sites.every(
      (site) =>
        MOUNT_HOOKS.has(vueApi(state, site.callee) ?? "") || runsOnlyOnClient(state, site, next),
    )
  );
}

function isMountCallback(state: ResourceState, scope: AnyNode): boolean {
  const hook = state.parents.get(scope);
  return isScopeHook(state, hook, scope) && MOUNT_HOOKS.has(vueApi(state, hook.callee) ?? "");
}

function skipsDuringSsr(state: ResourceState, call: AnyNode): boolean {
  const api = vueApi(state, call.callee);
  if (api === "watchPostEffect") return true;
  if (api !== "watch") return false;
  const options = unwrap(call.arguments[2]);
  if (!options) return true;
  return (
    options.type === "ObjectExpression" &&
    options.properties.every((property: AnyNode) => {
      const name = propertyName(property);
      if (property.type !== "Property" || property.computed || name === undefined) return false;
      const value = unwrap(property.value);
      if (name === "immediate") return value?.type === "Literal" && !value.value;
      if (name === "flush") return value?.type === "Literal" && value.value !== "sync";
      return true;
    })
  );
}

export function mayExit(
  state: ResourceState,
  node: AnyNode,
  resource?: ConditionEvidence,
  reached?: AnyNode,
): boolean {
  if (!node || isFunction(node)) return false;
  if (reached && node.end <= reached.start) return false;
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "IfStatement") {
    const value = conditionValue(state, node.test, resource);
    if (value !== undefined)
      return mayExit(state, value ? node.consequent : node.alternate, resource, reached);
    if (reached && within(reached, node.consequent))
      return mayExit(state, node.consequent, resource, reached);
    if (reached && within(reached, node.alternate))
      return mayExit(state, node.alternate, resource, reached);
  }
  return children(node).some((child) => mayExit(state, child, resource, reached));
}

export function executes(
  state: ResourceState,
  node: AnyNode,
  predicate: (node: AnyNode) => boolean,
  resource?: ConditionEvidence,
  exits: (
    state: ResourceState,
    node: AnyNode,
    resource?: ConditionEvidence,
    reached?: AnyNode,
  ) => boolean = mayExit,
  reached?: AnyNode,
): boolean {
  if (!node || isFunction(node)) return false;
  if (predicate(node)) return true;
  const run = (child: AnyNode) => executes(state, child, predicate, resource, exits, reached);
  if (node.type === "BlockStatement" || node.type === "Program") {
    for (const statement of node.body) {
      if (run(statement)) return true;
      const canExit = reached && statement.end <= reached.start ? alwaysExits : exits;
      if (canExit(state, statement, resource, reached)) break;
    }
    return false;
  }
  if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
    if (run(node.test)) return true;
    const value = conditionValue(state, node.test, resource);
    if (value !== undefined) return run(value ? node.consequent : node.alternate);
    if (reached && within(reached, node.consequent)) return run(node.consequent);
    if (reached && within(reached, node.alternate)) return run(node.alternate);
    // When only paths that always exit stop the search, a branch that always exits never
    // reaches what follows, so it holds vacuously.
    const holds = (branch: AnyNode) =>
      run(branch) || (exits === alwaysExits && !!branch && alwaysExits(state, branch, resource));
    return holds(node.consequent) && holds(node.alternate);
  }
  if (node.type === "TryStatement") {
    return run(node.finalizer) || (!!node.handler && run(node.block) && run(node.handler.body));
  }
  if (node.type === "LogicalExpression") {
    if (run(node.left)) return true;
    const value = conditionValue(state, node.left, resource);
    if (
      (node.operator === "&&" && value === true) ||
      (node.operator === "||" && value === false) ||
      (reached && within(reached, node.right))
    )
      return run(node.right);
    return false;
  }
  if (
    [
      "WhileStatement",
      "ForStatement",
      "ForInStatement",
      "ForOfStatement",
      "SwitchStatement",
    ].includes(node.type)
  )
    return false;
  if (node.type === "CallExpression" && MOUNT_HOOKS.has(vueApi(state, node.callee) ?? "")) {
    const mounted = callback(state, node.arguments[0]);
    if (mounted && run(mounted.body)) return true;
  }
  return children(node).some(run);
}

export function runsSynchronously(
  state: ResourceState,
  node: AnyNode,
  resource?: ConditionEvidence,
): boolean {
  const scope = owner(state, node, false);
  return state.setupPrograms.has(scope) || !suspendsBefore(state, bodyOf(scope), node, resource);
}

export function suspendsBefore(
  state: ResourceState,
  node: AnyNode,
  registration: AnyNode,
  resource?: ConditionEvidence,
): boolean {
  if (!node || isFunction(node) || node.start >= registration.end) return false;
  const containsRegistration = (candidate: AnyNode) =>
    candidate && candidate.start <= registration.start && candidate.end >= registration.end;
  if (node.type === "AwaitExpression" && !containsRegistration(node)) return true;
  if (node.type === "ForOfStatement" && node.await && !containsRegistration(node.right))
    return true;
  if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
    if (suspendsBefore(state, node.test, registration, resource)) return true;
    if (containsRegistration(node.test)) return false;
    for (const branch of [node.consequent, node.alternate]) {
      if (containsRegistration(branch))
        return suspendsBefore(state, branch, registration, resource);
    }
    const value = conditionValue(state, node.test, resource);
    if (value !== undefined)
      return suspendsBefore(
        state,
        value ? node.consequent : node.alternate,
        registration,
        resource,
      );
    return (
      suspendsBefore(state, node.consequent, registration, resource) ||
      suspendsBefore(state, node.alternate, registration, resource)
    );
  }
  if (node.type === "BlockStatement") {
    for (const statement of node.body) {
      if (suspendsBefore(state, statement, registration, resource)) return true;
      if (
        containsRegistration(statement) ||
        executes(
          state,
          statement,
          (candidate) =>
            candidate.type === "ReturnStatement" || candidate.type === "ThrowStatement",
          resource,
        )
      )
        break;
    }
    return false;
  }
  return children(node).some((child) => suspendsBefore(state, child, registration, resource));
}

export function within(node: AnyNode, container: AnyNode): boolean {
  return !!container && node.start >= container.start && node.end <= container.end;
}

export function isNullish(state: ResourceState, node: AnyNode): boolean {
  const value = unwrap(node);
  return (
    (value?.type === "Literal" && value.value === null) ||
    (value?.type === "Identifier" && value.name === "undefined" && !state.bindings.get(value)) ||
    (value?.type === "UnaryExpression" && value.operator === "void")
  );
}

export function exclusiveBranches(state: ResourceState, first: AnyNode, second: AnyNode): boolean {
  const pathFromFirst = new Map<AnyNode, AnyNode>();
  for (
    let child = first, current = state.parents.get(first);
    current;
    current = state.parents.get(current)
  ) {
    pathFromFirst.set(current, child);
    child = current;
  }
  let child = second;
  let common = state.parents.get(second);
  while (common && !pathFromFirst.has(common)) {
    child = common;
    common = state.parents.get(common);
  }
  if (common?.type !== "IfStatement" && common?.type !== "ConditionalExpression") return false;
  const branch = pathFromFirst.get(common);
  return branch !== common.test && child !== common.test && branch !== child;
}

export function alwaysExits(
  state: ResourceState,
  node: AnyNode,
  resource?: ConditionEvidence,
): boolean {
  if (!node || isFunction(node)) return false;
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "IfStatement") {
    const value = conditionValue(state, node.test, resource);
    if (value !== undefined)
      return alwaysExits(state, value ? node.consequent : node.alternate, resource);
    return (
      alwaysExits(state, node.consequent, resource) && alwaysExits(state, node.alternate, resource)
    );
  }
  if (node.type === "BlockStatement")
    return node.body.length > 0 && alwaysExits(state, node.body[node.body.length - 1], resource);
  return false;
}
