import type { RuleContext } from "../../../../../core/index.js";
import {
  resolveLexicalBinding,
  staticMemberName,
} from "../../../../../core/internal/request-values.js";
import { nearestFunctionOrProgram, walkScriptLocal } from "../../../../../core/rule-authoring.js";
import { calleeImportName } from "../module-scope-state.js";
import {
  unwrapExpression,
  propertyKeyOrIndex,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import {
  type Value,
  type ValuePredicate,
  MISSING_VALUE,
  UNKNOWN_VALUE,
  OPAQUE_ENTRIES,
  isPrimitiveLiteral,
  alternatives,
  unwrapValue,
  someValue,
  expressionResults,
  objectProperties,
  isConstant,
} from "./values.js";
import {
  MAX_ARRAY_LAYOUTS,
  type WriteOperation,
  type HeadWrite,
  type Change,
  type PropertyChange,
  arrayIndex,
  arrayPrefix,
  arrayMembers,
  unorderedEntries,
  replayArrayWrite,
  precedingWrites,
  writeRelation,
} from "./writes.js";

const VUE_VALUE_WRAPPERS = new Set([
  "computed",
  "reactive",
  "ref",
  "shallowReactive",
  "shallowRef",
  "toValue",
  "unref",
]);

const REF_WRAPPERS = new Set(["ref", "shallowRef"]);

type ReadPhase =
  | { kind: "registration" | "server" | "client-update" }
  | { kind: "client-startup"; before?: Node };

/** What one `useHead()` check reads and records while it follows values. */
export interface HeadScriptState {
  ctx: RuleContext;
  call: NodeOf<"CallExpression">;
  /** The node whose evaluation is being followed. */
  at: Node;
  phase: ReadPhase;
  /** For a getter's function, the read that runs it. */
  captures: Map<Node, Node>;
  /** The writes before the call, by the object, array or ref they change. */
  mutations: Map<Node, HeadWrite[]>;
  /** Containers that are reactive in this phase; `true` when deeply. */
  reactiveContainers: Map<Node, boolean>;
  readingArrays: Set<Node>;
  projecting: Set<Value>;
  seen: Set<Node>;
}

function wrapperName(state: HeadScriptState, node: NodeOf<"CallExpression">) {
  return calleeImportName(state.ctx, node.callee, (source) => source === "vue");
}

function changes(
  state: HeadScriptState,
  node: Node,
  read: Node,
  deferred = false,
  live = false,
): Change[] {
  return (state.mutations.get(node) ?? []).flatMap((write) => {
    const owner = nearestFunctionOrProgram(write.node);
    let anchor = read;
    let scope = nearestFunctionOrProgram(anchor);
    for (let depth = 0; depth < state.captures.size && scope !== owner; depth++) {
      const capture = scope && state.captures.get(scope);
      if (!capture) break;
      anchor = capture;
      scope = nearestFunctionOrProgram(anchor);
    }
    const replay =
      deferred &&
      (state.phase.kind === "server" ||
        ((state.phase.kind === "client-startup" || state.phase.kind === "client-update") &&
          (live || state.reactiveContainers.has(node)))) &&
      (anchor === read || scope !== owner);
    if (
      replay &&
      state.phase.kind === "client-startup" &&
      state.phase.before &&
      owner === nearestFunctionOrProgram(state.call) &&
      write.node.end > state.phase.before.start
    )
      return [];
    const relation = writeRelation(write.node, anchor, state.call, replay);
    return relation ? [{ ...write, definite: relation === "definite" }] : [];
  });
}

/** Only arrays get method writes, so an object's or a ref's changes are all property writes. */
function propertyChanges(
  state: HeadScriptState,
  node: Node,
  read: Node,
  deferred = false,
  live = false,
): PropertyChange[] {
  return changes(state, node, read, deferred, live).filter(
    (change): change is PropertyChange => change.method === undefined,
  );
}

export function ownProperties(
  state: HeadScriptState,
  node: NodeOf<"ObjectExpression">,
  read: Node,
  deferred = false,
  scriptEntry = false,
): Map<string, Value> {
  return objectProperties(
    node,
    (input, read) => stored(state, input, read),
    (object, properties, readSite) => {
      const replay = !readSite && deferred;
      const plainStartupEntry =
        replay &&
        scriptEntry &&
        state.phase.kind === "client-startup" &&
        !state.reactiveContainers.has(object);
      const registration = plainStartupEntry ? ownProperties(state, object, read) : undefined;
      const retainsEntry =
        registration &&
        object.properties.every(
          (property) => property.type === "Property" && property.kind === "init",
        ) &&
        [...registration.values()].every((value) => isPrimitiveLiteral(stored(state, value, read)));
      const refreshAt = registration ? startupEntryRefresh(state, registration, read) : 0;
      for (const { node: write, key, value, definite } of propertyChanges(
        state,
        object,
        readSite ?? read,
        replay,
        Boolean(retainsEntry || refreshAt),
      )) {
        if (plainStartupEntry && write.start >= state.call.end && write.end > refreshAt) {
          if (!retainsEntry || !key || value === UNKNOWN_VALUE) continue;
          const direct = stored(state, value, write) ?? unwrapValue(value);
          if (
            direct?.type === "CallExpression" ||
            direct?.type === "ArrowFunctionExpression" ||
            direct?.type === "FunctionExpression"
          )
            continue;
        }
        if (key === undefined) {
          for (const [name, previous] of properties) {
            properties.set(name, alternatives(previous, value));
          }
        } else if (definite && value === MISSING_VALUE) {
          properties.delete(key);
        } else if (definite) {
          properties.set(key, value);
        } else {
          properties.set(key, alternatives(properties.get(key), value));
        }
      }
    },
  );
}

function startupEntryRefresh(
  state: HeadScriptState,
  properties: Map<string, Value>,
  read: Node,
): number {
  let refreshAt = 0;
  for (const value of properties.values()) {
    const ref = stored(state, value, read);
    if (ref?.type !== "CallExpression" || !REF_WRAPPERS.has(wrapperName(state, ref) ?? ""))
      continue;
    const initial = stored(state, refValue(state, ref, read, false), read);
    if (!isPrimitiveLiteral(initial)) continue;
    const writes = propertyChanges(state, ref, read, true, true).filter(
      ({ key, node }) => (key === "value" || key === undefined) && node.start >= state.call.end,
    );
    const last = writes.at(-1);
    if (!last?.definite || last.key !== "value") continue;
    const next = stored(state, last.value, last.node);
    if (isPrimitiveLiteral(next) && !Object.is(initial.value, next.value)) {
      refreshAt = Math.max(refreshAt, last.node.start);
    }
  }
  return refreshAt;
}

export function arrayLayouts(
  state: HeadScriptState,
  node: NodeOf<"ArrayExpression">,
  read: Node,
  deferred = false,
): Value[][] {
  if (state.readingArrays.has(node)) return [[OPAQUE_ENTRIES]];
  state.readingArrays.add(node);
  try {
    let layouts: Value[][] = [[]];
    const expand = (value: Value | null): Value[][] => {
      if (value?.type !== "SpreadElement") return [[value ?? MISSING_VALUE]];
      const source = stored(state, value.argument, value);
      const expanded: Value[][] = [];
      expressionResults(source ?? value.argument, (branch) => {
        const array = stored(state, branch, value);
        if (array?.type === "ArrayExpression") expanded.push(...arrayLayouts(state, array, value));
        else if (branch.type === "CallExpression" && staticMemberName(branch.callee) === "map")
          expanded.push([unorderedEntries([{ ...value, argument: branch }])]);
        else expanded.push([OPAQUE_ENTRIES]);
        return expanded.length > MAX_ARRAY_LAYOUTS;
      });
      return expanded.length > MAX_ARRAY_LAYOUTS ? [[OPAQUE_ENTRIES]] : expanded;
    };
    for (const entry of node.elements) {
      const expanded = expand(entry);
      layouts =
        layouts.length * expanded.length <= MAX_ARRAY_LAYOUTS
          ? layouts.flatMap((layout) => expanded.map((items) => [...layout, ...items]))
          : [[OPAQUE_ENTRIES]];
    }
    for (const write of changes(state, node, read, deferred)) {
      const updated = layouts.map((layout) =>
        replayArrayWrite(
          layout,
          write,
          (target) => stored(state, target, write.node) === node,
          expand,
        ),
      );
      layouts = write.definite
        ? updated
        : layouts.length * 2 <= MAX_ARRAY_LAYOUTS
          ? [...layouts, ...updated]
          : [[OPAQUE_ENTRIES]];
    }
    return layouts;
  } finally {
    state.readingArrays.delete(node);
  }
}

function refValue(
  state: HeadScriptState,
  node: NodeOf<"CallExpression">,
  read: Node,
  deferred: boolean,
): Value | undefined {
  if (wrapperName(state, node) === "computed") {
    const argument = node.arguments.at(0);
    const options = objectProperties(argument);
    const getter = options.get("get") ?? argument;
    const setter = options.get("set");
    if (
      setter &&
      propertyChanges(state, node, read, deferred, true).some(
        ({ key }) => key === "value" || key === undefined,
      ) &&
      mayChangeComputedDependencies(setter) &&
      someValue(
        getter,
        (value) =>
          value.type !== "Literal" &&
          !(value.type === "TemplateLiteral" && value.expressions.length === 0),
      )
    )
      return MISSING_VALUE;
    return getter;
  }
  let value: Value | undefined = node.arguments.at(0);
  for (const write of propertyChanges(state, node, read, deferred, true)) {
    if (write.key !== "value" && write.key !== undefined) continue;
    value =
      write.definite && write.key === "value" ? write.value : alternatives(value, write.value);
  }
  return value;
}

function stored(state: HeadScriptState, input: Value | null | undefined, read: Node): Value | null {
  const node = unwrapValue(input);
  if (!node || state.projecting.has(node)) return null;
  state.projecting.add(node);
  try {
    if (node.type === "Identifier") {
      const binding = resolveLexicalBinding(node);
      return isConstant(binding) ? stored(state, binding.init, binding) : null;
    }
    if (node.type === "MemberExpression") {
      const object = stored(state, node.object, read);
      const key = propertyKeyOrIndex(node.property, node.computed, TYPE_AND_PARENS);
      if (key === undefined) return null;
      if (
        object?.type === "CallExpression" &&
        key === "value" &&
        REF_WRAPPERS.has(wrapperName(state, object) ?? "")
      )
        return stored(state, refValue(state, object, read, false), read);
      if (object?.type === "ObjectExpression")
        return stored(state, ownProperties(state, object, read).get(key), read);
      const index = arrayIndex(key);
      if (object?.type === "ArrayExpression" && index !== null) {
        const layouts = arrayLayouts(state, object, read);
        const value = layouts[0][index];
        if (layouts.every((entries) => entries[index] === value && arrayPrefix(entries) > index))
          return stored(state, value, read);
      }
      return null;
    }
    if (node.type === "CallExpression") {
      const wrapper = wrapperName(state, node);
      if (wrapper === "reactive" || wrapper === "shallowReactive")
        return stored(state, node.arguments.at(0), read);
      if (!wrapper || (wrapper !== "computed" && !REF_WRAPPERS.has(wrapper))) return null;
    }
    return node;
  } finally {
    state.projecting.delete(node);
  }
}

function trackReactive(state: HeadScriptState, input: Value | null | undefined, deep: boolean) {
  if (state.phase.kind !== "client-startup" && state.phase.kind !== "client-update") return;
  const node = stored(state, input, state.at);
  if (node?.type !== "ObjectExpression" && node?.type !== "ArrayExpression") return;
  if (state.reactiveContainers.get(node) === true || (!deep && state.reactiveContainers.has(node)))
    return;
  state.reactiveContainers.set(node, deep);
  if (!deep) return;
  const members =
    node.type === "ObjectExpression"
      ? ownProperties(state, node, state.at, true).values()
      : arrayLayouts(state, node, state.at, true).flatMap(arrayMembers);
  for (const member of members) trackReactive(state, member, true);
}

export function collectMutations(state: HeadScriptState, cache: WeakMap<object, WriteOperation[]>) {
  for (const operation of precedingWrites(state.call, cache)) {
    const target = unwrapExpression(
      operation.type === "AssignmentExpression"
        ? operation.left
        : operation.type === "CallExpression"
          ? operation.callee
          : operation.argument,
      TYPE_AND_PARENS,
    );
    if (target.type !== "MemberExpression") continue;
    const receiver = stored(state, target.object, operation);
    const key = propertyKeyOrIndex(target.property, target.computed, TYPE_AND_PARENS);
    let write: HeadWrite;
    if (operation.type === "CallExpression") {
      if (receiver?.type !== "ArrayExpression" || !key) continue;
      write = { node: operation, key, method: key, value: operation.arguments };
    } else {
      if (
        receiver?.type !== "ObjectExpression" &&
        receiver?.type !== "ArrayExpression" &&
        receiver?.type !== "CallExpression"
      )
        continue;
      const value =
        operation.type === "AssignmentExpression" && operation.operator === "="
          ? operation.right
          : operation.operator === "delete"
            ? MISSING_VALUE
            : UNKNOWN_VALUE;
      write = { node: operation, key, value };
    }
    const previous = state.mutations.get(receiver);
    if (previous) previous.push(write);
    else state.mutations.set(receiver, [write]);
  }
}

export function resolve(
  state: HeadScriptState,
  input: Value | null | undefined,
  matches: ValuePredicate,
  captureAt?: Node,
  unwrapRefAt?: Node,
): boolean {
  return someValue(input, (node, getterRead) => {
    const previous = state.at;
    if (getterRead) state.at = getterRead;
    const getter = getterRead && captureAt ? nearestFunctionOrProgram(getterRead) : null;
    const previousCapture = getter && state.captures.get(getter);
    if (getter && captureAt) state.captures.set(getter, captureAt);
    const eagerRead = getterRead ? undefined : captureAt;
    try {
      if (node.type === "Identifier") {
        const binding = resolveLexicalBinding(node);
        if (isConstant(binding)) {
          if (state.seen.has(binding)) return matches(MISSING_VALUE);
          state.seen.add(binding);
          const found = resolve(
            state,
            binding.init,
            matches,
            eagerRead,
            getterRead ? undefined : unwrapRefAt,
          );
          state.seen.delete(binding);
          return found;
        }
      }
      if (node.type === "MemberExpression" && staticMemberName(node) === "value") {
        const ref = stored(state, node.object, node);
        if (ref?.type === "CallExpression" && !state.seen.has(node)) {
          state.seen.add(node);
          const deferred = getterUsesSetupState(node, state.call, state.at);
          const found = resolve(
            state,
            refValue(state, ref, node, deferred),
            matches,
            wrapperName(state, ref) === "computed" ? node : undefined,
          );
          state.seen.delete(node);
          return found;
        }
      }
      if (node.type === "CallExpression") {
        const wrapper = wrapperName(state, node);
        if (wrapper && VUE_VALUE_WRAPPERS.has(wrapper)) {
          const argument = node.arguments.at(0);
          if (wrapper === "unref") return resolve(state, argument, matches, eagerRead, node);
          if (wrapper === "toValue") return resolve(state, argument, matches, node);
          if (wrapper === "computed" || REF_WRAPPERS.has(wrapper)) {
            const capture = (!getterRead && unwrapRefAt) || eagerRead;
            const read = capture ?? state.at;
            const deferred = !capture || getterUsesSetupState(read, state.call, state.at);
            const value = refValue(state, node, read, deferred);
            if (wrapper === "ref") trackReactive(state, value, true);
            return resolve(state, value, matches, wrapper === "computed" ? capture : undefined);
          }
          trackReactive(state, argument, wrapper === "reactive");
          return resolve(state, argument, matches);
        }
      }
      return matches(node);
    } finally {
      if (getter) {
        if (previousCapture) state.captures.set(getter, previousCapture);
        else state.captures.delete(getter);
      }
      state.at = previous;
    }
  });
}

function getterUsesSetupState(read: Node, call: Node, currentRead: Node): boolean {
  const scope = nearestFunctionOrProgram(read);
  return (
    scope !== nearestFunctionOrProgram(call) && scope === nearestFunctionOrProgram(currentRead)
  );
}

function mayChangeComputedDependencies(setter: Value): boolean {
  if (setter.type !== "FunctionExpression" && setter.type !== "ArrowFunctionExpression")
    return true;
  let mutates = false;
  walkScriptLocal(setter.body, (node) => {
    if (mutates || nearestFunctionOrProgram(node) !== setter) return;
    if (
      node.type === "AssignmentExpression" ||
      node.type === "UpdateExpression" ||
      node.type === "NewExpression" ||
      (node.type === "UnaryExpression" && node.operator === "delete")
    )
      mutates = true;
    if (node.type === "CallExpression") {
      const { callee } = node;
      mutates = !(
        callee.type === "MemberExpression" &&
        staticMemberName(callee) === "log" &&
        callee.object.type === "Identifier" &&
        callee.object.name === "console" &&
        !resolveLexicalBinding(callee.object)
      );
    }
  });
  return mutates;
}
