import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { RuleContext } from "../../../../../core/index.js";
import { type ScopeVariable as Variable } from "../../../../../core/internal/script-scope.js";
import { stateEmptyOnServer } from "../../../../nuxt/rules/nuxt/browser-global-callers.js";
import {
  isFunctionNode,
  isNode,
  type FunctionNode,
  type Node,
  type NodeOf,
  scopeNode,
  setParent,
  unwrapExpression,
  type WrapperSet,
} from "../../../../../core/ast.js";

export type ResourceKind = "interval" | "timeout" | "observer" | "socket" | "listener";

/** A call or `new` expression that acquires a resource. */
export type Acquisition = NodeOf<"CallExpression" | "NewExpression">;

export interface Resource {
  node: Acquisition;
  kind: ResourceKind;
  handle?: string;
  /** The function or program the acquisition runs in. */
  owner: Node;
  event?: {
    browser: boolean;
    target?: string;
    type?: string;
    listener?: string;
    capture?: boolean;
  };
}

/** A resource acquired in a function, such as a watcher callback or a helper. */
export type FunctionOwned = Resource & { owner: FunctionNode };

export function isFunctionOwned(resource: Resource): resource is FunctionOwned {
  return isFunctionNode(resource.owner);
}

export type ConditionEvidence = Pick<Resource, "node" | "handle" | "event">;

/** What `createResourceEvidence` collects from a file, shared by the checks that read it. */
export interface ResourceState {
  ctx: RuleContext;
  clientComponent: boolean;
  nodes: Node[];
  parents: Map<Node, Node>;
  /** The variable each identifier resolves to, or `null` for a global. */
  bindings: Map<Node, Variable | null>;
  moduleBindings: Map<string, Variable>;
  variableIds: Map<Variable, number>;
  setupPrograms: Set<Node>;
  descriptor: SFCDescriptor | undefined;
  emptyOnServer: ReturnType<typeof stateEmptyOnServer> | undefined;
  resources: Resource[];
  /** Each watcher callback, with the parameter that registers its cleanup. */
  watchers: Map<Node, Node | undefined>;
  watcherCalls: Map<Node, NodeOf<"CallExpression">[]>;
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

export function index(state: ResourceState, node: Node, parent: Node | undefined, offset: number) {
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

export function parentNode(state: ResourceState, node: Node | undefined): Node | undefined {
  return node ? state.parents.get(node) : undefined;
}

export function bindingOf(
  state: ResourceState,
  node: Node | null | undefined,
): Variable | null | undefined {
  return node ? state.bindings.get(node) : undefined;
}

export function identity(
  state: ResourceState,
  expression: Node | null | undefined,
): string | undefined {
  const node = unwrap(expression);
  if (node?.type === "Identifier") {
    const variable = state.bindings.get(node);
    return variable ? `binding:${state.variableIds.get(variable)}` : `global:${node.name}`;
  }
  if (node?.type === "Literal") return `literal:${JSON.stringify(node.value)}`;
  if (node?.type === "ThisExpression") {
    for (let current = parentNode(state, node); current; current = parentNode(state, current)) {
      if (!isFunctionNode(current) || current.type === "ArrowFunctionExpression") continue;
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

export function browserApi(
  state: ResourceState,
  expression: Node | null | undefined,
): string | undefined {
  const node = unwrap(expression);
  if (node?.type === "Identifier" && !state.bindings.get(node)) return node.name;
  if (node?.type !== "MemberExpression") return undefined;
  const receiver = unwrap(node.object);
  if (
    receiver.type === "Identifier" &&
    GLOBAL_RECEIVERS.has(receiver.name) &&
    !state.bindings.get(receiver)
  )
    return memberName(node);
  return undefined;
}

export function vueApi(
  state: ResourceState,
  expression: Node | null | undefined,
): string | undefined {
  return importedApi(state, expression, VUE_SOURCES);
}

export function importedApi(
  state: ResourceState,
  expression: Node | null | undefined,
  sources: ReadonlySet<string>,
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
  return undefined;
}

export function owner(state: ResourceState, node: Node, includeMountHooks = true): Node {
  let current = parentNode(state, node);
  while (current) {
    if (isFunctionNode(current)) {
      const call = parentNode(state, current);
      if (
        includeMountHooks &&
        call?.type === "CallExpression" &&
        call.arguments.at(0) === current &&
        MOUNT_HOOKS.has(vueApi(state, call.callee) ?? "")
      ) {
        current = parentNode(state, call);
        continue;
      }
      return current;
    }
    if (current.type === "Program") return current;
    current = parentNode(state, current);
  }
  return node;
}

export function componentOption(state: ResourceState, fn: Node) {
  const property = parentNode(state, fn);
  if (property?.type !== "Property" || property.value !== fn) return undefined;
  let name = propertyName(property);
  let options = parentNode(state, property);
  const group = parentNode(state, options);
  if (group?.type === "Property" && ["methods", "computed"].includes(propertyName(group) ?? "")) {
    name = propertyName(group);
    options = parentNode(state, group);
  }
  if (!name || options?.type !== "ObjectExpression") return undefined;
  const container = parentNode(state, options);
  const factory =
    container?.type === "CallExpression" && container.arguments.at(0) === options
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
            parentNode(state, scopeNode(reference.identifier))?.type === "ExportDefaultDeclaration",
        ))
  )
    return { options, name, factory };
  return undefined;
}

export function isComponentSetup(state: ResourceState, fn: Node): boolean {
  if (componentOption(state, fn)?.name === "setup") return true;
  const isSetupArgument = (node: Node) => {
    let argument = node;
    let call = parentNode(state, argument);
    while (call && unwrap(call) === node) {
      argument = call;
      call = parentNode(state, argument);
    }
    return (
      call?.type === "CallExpression" &&
      call.arguments.at(0) === argument &&
      vueApi(state, call.callee) === "defineComponent" &&
      callback(state, argument) === fn
    );
  };
  return (
    isSetupArgument(fn) ||
    !!functionBinding(state, fn)?.references.some((reference) =>
      isSetupArgument(scopeNode(reference.identifier)),
    )
  );
}

export function functionBinding(state: ResourceState, fn: Node): Variable | null | undefined {
  const declarator = parentNode(state, fn);
  return bindingOf(
    state,
    (isFunctionNode(fn) ? fn.id : undefined) ??
      (declarator?.type === "VariableDeclarator" ? declarator.id : undefined),
  );
}

export function listenerTarget(
  state: ResourceState,
  callee: Node | null | undefined,
): string | undefined {
  if (browserApi(state, callee))
    return callee?.type === "MemberExpression" &&
      callee.object.type === "Identifier" &&
      callee.object.name === "document"
      ? "global:document"
      : "global:window";
  return callee?.type === "MemberExpression" ? identity(state, callee.object) : undefined;
}

export function assignedHandle(state: ResourceState, node: Node): string | undefined {
  let current = node;
  let parent = parentNode(state, current);
  while (parent && unwrap(parent) === current) {
    current = parent;
    parent = parentNode(state, current);
  }
  if (parent?.type === "VariableDeclarator" && parent.init === current)
    return identity(state, parent.id);
  if (parent?.type === "AssignmentExpression" && parent.right === current)
    return identity(state, parent.left);
  return undefined;
}

export function callback(
  state: ResourceState,
  expression: Node | null | undefined,
  deferred = false,
  seen = new Set<Variable>(),
): FunctionNode | undefined {
  const node = unwrap(expression);
  if (isFunctionNode(node)) return node;
  if (node?.type !== "Identifier") return undefined;
  const variable = state.bindings.get(node);
  if (!variable || seen.has(variable)) return undefined;
  seen.add(variable);
  for (const definition of variable.defs) {
    const init = definition.type === "Variable" ? definition.node.init : undefined;
    if (
      variable.references.some(
        (reference) =>
          reference.isWrite() &&
          reference.writeExpr !== init &&
          (deferred || scopeNode(reference.identifier).start < node.start),
      )
    )
      return undefined;
    if (definition.type === "FunctionName") {
      const declared = scopeNode(definition.node);
      return isFunctionNode(declared) ? declared : undefined;
    }
    if (definition.type === "Variable") return callback(state, scopeNode(init), false, seen);
  }
  return undefined;
}

export function exported(state: ResourceState, fn: Node): boolean {
  let declaration = parentNode(state, fn);
  if (declaration?.type === "VariableDeclarator")
    declaration = parentNode(state, parentNode(state, declaration));
  return (
    declaration?.type === "ExportNamedDeclaration" ||
    declaration?.type === "ExportDefaultDeclaration"
  );
}

export function bodyOf(scope: Node): Node | null {
  return isFunctionNode(scope) ? scope.body : scope;
}

// The wrappers that never change a value, as core's `TYPE_PARENS_CHAIN` minus `satisfies`:
// `x satisfies T` is not looked through here.
const UNWRAPPED: WrapperSet = new Set([
  "TSAsExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "ChainExpression",
]);

export function unwrap<T extends Node | null | undefined>(node: T) {
  return unwrapExpression(node, UNWRAPPED);
}

const SKIPPED_KEYS = new Set(["parent", "__doctorParent", "comments", "tokens"]);

// Unlike core's `walk`, this reads every own enumerable key in declaration order, type
// annotations included, instead of the visitor keys in source order.
export function children(node: Node): Node[] {
  const found: Node[] = [];
  for (const key of Object.keys(node)) {
    if (SKIPPED_KEYS.has(key)) continue;
    const value: unknown = Reflect.get(node, key);
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child)) found.push(child);
  }
  return found;
}

// Unlike core's `memberName`, a template literal property such as ``a[`b`]`` has no name here.
export function memberName(node: NodeOf<"MemberExpression">): string | undefined {
  const { property } = node;
  if (!node.computed && property.type === "Identifier") return property.name;
  if (property.type === "Literal" && typeof property.value === "string") return property.value;
  return undefined;
}

export function isImportMeta(node: Node | null | undefined): boolean {
  return (
    node?.type === "MetaProperty" && node.meta.name === "import" && node.property.name === "meta"
  );
}

// Unlike core's `propertyName`, this reads only object properties, and a template literal key
// has no name.
export function propertyName(node: Node | null | undefined): string | undefined {
  if (node?.type !== "Property") return undefined;
  const { key } = node;
  if (!node.computed && key.type === "Identifier") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return undefined;
}

export function captureValue(node: Node | null | undefined): boolean | undefined {
  if (!node) return false;
  if (node.type === "Literal" && typeof node.value === "boolean") return node.value;
  if (node.type !== "ObjectExpression") return undefined;
  const properties = node.properties.filter((property) => property.type === "Property");
  if (properties.length !== node.properties.length) return undefined;
  if (properties.some((property) => property.computed && property.key.type !== "Literal"))
    return undefined;
  const capture = properties.findLast(
    (property) =>
      (property.key.type === "Literal"
        ? property.key.value
        : property.key.type === "Identifier"
          ? property.key.name
          : undefined) === "capture",
  );
  if (!capture) return false;
  return capture.value.type === "Literal" && typeof capture.value.value === "boolean"
    ? capture.value.value
    : undefined;
}
