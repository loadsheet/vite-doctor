import type { AnyNode } from "../../../../../core/rule-authoring.js";
import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { RuleContext } from "../../../../../core/index.js";
import { type ScopeVariable as Variable } from "../../../../../core/internal/script-scope.js";
import { stateEmptyOnServer } from "../../../../nuxt/rules/nuxt/browser-global-callers.js";
import { setParent } from "../../../../../core/ast.js";

export type ResourceKind = "interval" | "timeout" | "observer" | "socket" | "listener";

export interface Resource {
  node: AnyNode;
  kind: ResourceKind;
  handle?: string;
  owner: AnyNode;
  event?: {
    browser: boolean;
    target?: string;
    type?: string;
    listener?: string;
    capture?: boolean;
  };
}

export type ConditionEvidence = Pick<Resource, "node" | "handle" | "event">;

/** What `createResourceEvidence` collects from a file, shared by the checks that read it. */
export interface ResourceState {
  ctx: RuleContext;
  clientComponent: boolean;
  nodes: AnyNode[];
  parents: Map<AnyNode, AnyNode>;
  bindings: Map<AnyNode, Variable | null>;
  moduleBindings: Map<string, Variable>;
  variableIds: Map<Variable, number>;
  setupPrograms: Set<AnyNode>;
  descriptor: SFCDescriptor | undefined;
  emptyOnServer: ReturnType<typeof stateEmptyOnServer> | undefined;
  resources: Resource[];
  watchers: Map<AnyNode, AnyNode>;
  watcherCalls: Map<AnyNode, AnyNode[]>;
}

const GLOBAL_RECEIVERS = new Set(["window", "document", "globalThis", "self"]);

export const LIFECYCLE_CLEANUP = new Set(["onUnmounted", "onBeforeUnmount", "onScopeDispose"]);

// VueUse's tryOn* helpers register the same Vue hook when a component or effect scope is active.
export const VUEUSE_CLEANUP = new Set([
  "tryOnUnmounted",
  "tryOnBeforeUnmount",
  "tryOnScopeDispose",
]);

const VUE_SOURCES = new Set(["vue"]);

export const VUEUSE_SOURCES = new Set(["@vueuse/core", "@vueuse/shared"]);

export const MOUNT_HOOKS = new Set(["onMounted", "onBeforeMount"]);

export const OPTIONS_ACQUIRE = new Set(["beforeCreate", "created", "beforeMount", "mounted"]);

export const OPTIONS_CLEANUP = new Set(["beforeUnmount", "unmounted"]);

export const WATCHERS = new Set(["watch", "watchEffect", "watchPostEffect", "watchSyncEffect"]);

export function index(state: ResourceState, node: AnyNode, parent: AnyNode, offset: number) {
  if (!node || typeof node !== "object" || typeof node.type !== "string") return;
  if (parent) {
    state.parents.set(node, parent);
    if (state.emptyOnServer) setParent(node, parent);
  }
  if (node.range) {
    node.start = offset + node.range[0];
    node.end = offset + node.range[1];
  }
  state.nodes.push(node);
  for (const child of children(node)) index(state, child, node, offset);
}

export function identity(state: ResourceState, expression: AnyNode): string | undefined {
  const node = unwrap(expression);
  if (node?.type === "Identifier") {
    const variable = state.bindings.get(node);
    return variable ? `binding:${state.variableIds.get(variable)}` : `global:${node.name}`;
  }
  if (node?.type === "Literal") return `literal:${JSON.stringify(node.value)}`;
  if (node?.type === "ThisExpression") {
    for (let current = state.parents.get(node); current; current = state.parents.get(current)) {
      if (!isFunction(current) || current.type === "ArrowFunctionExpression") continue;
      const option = componentOption(state, current);
      return option ? `component:${option.options.start}` : undefined;
    }
  }
  if (node?.type === "MemberExpression") {
    const object = identity(state, node.object);
    const member = memberName(node);
    return object && member !== undefined ? `${object}[${JSON.stringify(member)}]` : undefined;
  }
  return undefined;
}

export function browserApi(state: ResourceState, expression: AnyNode): string | undefined {
  const node = unwrap(expression);
  if (node?.type === "Identifier" && !state.bindings.get(node)) return node.name;
  if (node?.type !== "MemberExpression") return;
  const receiver = unwrap(node.object);
  if (
    receiver?.type === "Identifier" &&
    GLOBAL_RECEIVERS.has(receiver.name) &&
    !state.bindings.get(receiver)
  )
    return memberName(node);
}

export function vueApi(state: ResourceState, expression: AnyNode): string | undefined {
  return importedApi(state, expression, VUE_SOURCES);
}

export function importedApi(
  state: ResourceState,
  expression: AnyNode,
  sources: Set<string>,
): string | undefined {
  const node = unwrap(expression);
  if (node?.type === "Identifier") {
    const variable = state.bindings.get(node);
    if (!variable) return node.name;
    for (const definition of variable.defs) {
      if (
        definition.type === "ImportBinding" &&
        definition.parent.type === "ImportDeclaration" &&
        sources.has(definition.parent.source.value) &&
        definition.node.type === "ImportSpecifier"
      )
        return definition.node.imported.type === "Identifier"
          ? definition.node.imported.name
          : definition.node.imported.value;
    }
  }
  if (node?.type === "MemberExpression") {
    const variable = state.bindings.get(unwrap(node.object));
    if (
      variable?.defs.some(
        (definition) =>
          definition.type === "ImportBinding" &&
          definition.parent.type === "ImportDeclaration" &&
          sources.has(definition.parent.source.value) &&
          definition.node.type === "ImportNamespaceSpecifier",
      )
    )
      return memberName(node);
  }
}

export function owner(state: ResourceState, node: AnyNode, includeMountHooks = true): AnyNode {
  let current = state.parents.get(node);
  while (current) {
    if (isFunction(current)) {
      const call = state.parents.get(current);
      if (
        includeMountHooks &&
        call?.type === "CallExpression" &&
        call.arguments[0] === current &&
        MOUNT_HOOKS.has(vueApi(state, call.callee) ?? "")
      ) {
        current = state.parents.get(call);
        continue;
      }
      return current;
    }
    if (current.type === "Program") return current;
    current = state.parents.get(current);
  }
  return node;
}

export function componentOption(state: ResourceState, fn: AnyNode) {
  const property = state.parents.get(fn);
  if (property?.type !== "Property" || property.value !== fn) return undefined;
  let name = propertyName(property);
  let options = state.parents.get(property);
  const group = state.parents.get(options);
  if (group?.type === "Property" && ["methods", "computed"].includes(propertyName(group) ?? "")) {
    name = propertyName(group);
    options = state.parents.get(group);
  }
  if (!name || options?.type !== "ObjectExpression") return undefined;
  const container = state.parents.get(options);
  const factory =
    container?.type === "CallExpression" && container.arguments[0] === options
      ? vueApi(state, container.callee)
      : undefined;
  if (
    container?.type === "ExportDefaultDeclaration" ||
    ["defineComponent", "createApp", "createSSRApp"].includes(factory ?? "") ||
    (container?.type === "VariableDeclarator" &&
      state.bindings
        .get(container.id)
        ?.references.some(
          (reference) =>
            state.parents.get(reference.identifier)?.type === "ExportDefaultDeclaration",
        ))
  )
    return { options, name, factory };
}

export function isComponentSetup(state: ResourceState, fn: AnyNode): boolean {
  if (componentOption(state, fn)?.name === "setup") return true;
  const isSetupArgument = (node: AnyNode) => {
    let argument = node;
    let call = state.parents.get(argument);
    while (call && unwrap(call) === node) {
      argument = call;
      call = state.parents.get(argument);
    }
    return (
      call?.type === "CallExpression" &&
      call.arguments[0] === argument &&
      vueApi(state, call.callee) === "defineComponent" &&
      callback(state, argument) === fn
    );
  };
  return (
    isSetupArgument(fn) ||
    !!functionBinding(state, fn)?.references.some((reference) =>
      isSetupArgument(reference.identifier),
    )
  );
}

export function functionBinding(state: ResourceState, fn: AnyNode): Variable | null | undefined {
  const declarator = state.parents.get(fn);
  return state.bindings.get(
    fn.id ?? (declarator?.type === "VariableDeclarator" ? declarator.id : undefined),
  );
}

export function listenerTarget(state: ResourceState, callee: AnyNode): string | undefined {
  if (browserApi(state, callee))
    return callee.object?.name === "document" ? "global:document" : "global:window";
  return identity(state, callee.object);
}

export function assignedHandle(state: ResourceState, node: AnyNode): string | undefined {
  let current = node;
  let parent = state.parents.get(current);
  while (parent && unwrap(parent) === current) {
    current = parent;
    parent = state.parents.get(current);
  }
  if (parent?.type === "VariableDeclarator" && parent.init === current)
    return identity(state, parent.id);
  if (parent?.type === "AssignmentExpression" && parent.right === current)
    return identity(state, parent.left);
  return undefined;
}

export function callback(
  state: ResourceState,
  expression: AnyNode,
  deferred = false,
  seen = new Set<Variable>(),
): AnyNode {
  const node = unwrap(expression);
  if (isFunction(node)) return node;
  if (node?.type !== "Identifier") return undefined;
  const variable = state.bindings.get(node);
  if (!variable || seen.has(variable)) return undefined;
  seen.add(variable);
  for (const definition of variable?.defs ?? []) {
    const init = definition.type === "Variable" ? definition.node.init : undefined;
    if (
      variable?.references.some(
        (reference) =>
          reference.isWrite() &&
          reference.writeExpr !== init &&
          (deferred || (reference.identifier as AnyNode).start < node.start),
      )
    )
      return undefined;
    if (definition.type === "FunctionName") return definition.node;
    if (definition.type === "Variable") return callback(state, init, false, seen);
  }
}

export function exported(state: ResourceState, fn: AnyNode): boolean {
  let declaration = state.parents.get(fn);
  if (declaration?.type === "VariableDeclarator")
    declaration = state.parents.get(state.parents.get(declaration));
  return (
    declaration?.type === "ExportNamedDeclaration" ||
    declaration?.type === "ExportDefaultDeclaration"
  );
}

export function bodyOf(scope: AnyNode): AnyNode {
  return isFunction(scope) ? scope.body : scope;
}

export function unwrap(node: AnyNode): AnyNode {
  while (
    node &&
    ["TSAsExpression", "TSNonNullExpression", "TSTypeAssertion", "ChainExpression"].includes(
      node.type,
    )
  )
    node = node.expression;
  return node;
}

export function isFunction(node: AnyNode): boolean {
  return (
    !!node &&
    ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type)
  );
}

export function children(node: AnyNode): AnyNode[] {
  return Object.entries(node).flatMap(([key, value]) => {
    if (["parent", "__doctorParent", "comments", "tokens"].includes(key)) return [];
    return (Array.isArray(value) ? value : [value]).filter(
      (child: any) => child && typeof child === "object" && typeof child.type === "string",
    );
  });
}

export function memberName(node: AnyNode): string | undefined {
  if (!node.computed && node.property?.type === "Identifier") return node.property.name;
  if (node.property?.type === "Literal" && typeof node.property.value === "string")
    return node.property.value;
}

export function isImportMeta(node: AnyNode): boolean {
  return (
    node?.type === "MetaProperty" && node.meta?.name === "import" && node.property?.name === "meta"
  );
}

export function propertyName(node: AnyNode): string | undefined {
  if (node.type !== "Property") return undefined;
  if (!node.computed && node.key?.type === "Identifier") return node.key.name;
  if (node.key?.type === "Literal" && typeof node.key.value === "string") return node.key.value;
}

export function captureValue(node: AnyNode): boolean | undefined {
  if (!node) return false;
  if (node.type === "Literal" && typeof node.value === "boolean") return node.value;
  if (node.type !== "ObjectExpression") return undefined;
  if (node.properties.some((property: AnyNode) => property.type === "SpreadElement"))
    return undefined;
  if (
    node.properties.some(
      (property: AnyNode) => property.computed && property.key?.type !== "Literal",
    )
  )
    return undefined;
  const capture = node.properties.findLast(
    (property: AnyNode) =>
      (property.key?.type === "Literal" ? property.key.value : property.key?.name) === "capture",
  );
  if (!capture) return false;
  return capture.value?.type === "Literal" && typeof capture.value.value === "boolean"
    ? capture.value.value
    : undefined;
}
