import type { Argument, ObjectProperty } from "oxc-parser";
import type { RuleContext } from "../../../../core/index.js";
import {
  resolveLexicalBinding,
  staticMemberName,
} from "../../../../core/internal/request-values.js";
import { nearestFunctionOrProgram, walkScriptLocal } from "../../../../core/rule-authoring.js";
import { importedName } from "./module-scope-state.js";
import { createRule, report } from "./shared.js";
import {
  isFunctionNode,
  isNode,
  parentOf,
  propertyName,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

const SCRIPT_SOURCE_FIELDS = new Set(["src", "innerHTML", "textContent", "children"]);
const VUE_VALUE_WRAPPERS = new Set([
  "computed",
  "reactive",
  "ref",
  "shallowReactive",
  "shallowRef",
  "toValue",
  "unref",
]);

const NON_EXECUTABLE_SCRIPT_TYPES = new Set([
  "application/importmap+json",
  "application/json",
  "application/ld+json",
  "importmap",
  "speculationrules",
]);

export const noUnsafeUseHeadScript = createRule({
  meta: {
    id: "nuxt/security/no-unsafe-usehead-script",
    title: "Avoid unsafe scripts in useHead",
    category: "security",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-head-safe#usage",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["useHead"] },
  },
  create(ctx) {
    const writes = new WeakMap<object, WriteOperation[]>();
    return {
      CallExpression(node) {
        if (!ctx.helpers.isCall(node, "useHead")) return;
        if (!hasDynamicHeadScript(ctx, node, writes)) return;
        report(
          ctx,
          node,
          "nuxt/security/no-unsafe-usehead-script",
          "error",
          "security",
          "This executable head script gets its code or URL from a runtime expression.",
          "Use fixed code for inline scripts. For an external script, allowlist the URL or register a trusted URL with Nuxt Scripts.",
        );
      },
    };
  },
});

function hasDynamicScript(reader: ValueReader, head: Value): boolean {
  if (head.type !== "ObjectExpression") return false;
  return reader.resolve(reader.properties(head).get("script"), (list) =>
    hasDynamicScriptValue(reader, list),
  );
}

/** A value no single node spells: no value, some falsy value, or one the check cannot know. */
interface MissingValue {
  type: "MissingValue";
}
interface FalsyValue {
  type: "FalsyValue";
}
interface UnknownValue {
  type: "UnknownValue";
}
/** Array entries whose order or count is unknown. */
interface UnorderedEntries {
  type: "UnorderedEntries";
  entries: Value[];
}
/** Either value, for a write that may not have run. */
interface Alternatives {
  type: "Alternatives";
  consequent: Value;
  alternate: Value;
}
type Synthetic = MissingValue | FalsyValue | UnknownValue | UnorderedEntries | Alternatives;
/** A node the check follows, or a value it made up while replaying writes. */
type Value = Node | Synthetic;
const SYNTHETIC_TYPES: ReadonlySet<string> = new Set([
  "MissingValue",
  "FalsyValue",
  "UnknownValue",
  "UnorderedEntries",
  "Alternatives",
]);

type ValuePredicate = (node: Value) => boolean;
type ResolveValue = (input: Value | null | undefined, matches: ValuePredicate) => boolean;
interface ValueReader {
  resolve: ResolveValue;
  properties: (node: NodeOf<"ObjectExpression">, scriptEntry?: boolean) => Map<string, Value>;
  elements: (node: NodeOf<"ArrayExpression">) => Value[];
}
const MISSING_VALUE: MissingValue = { type: "MissingValue" };
const FALSY_VALUE: FalsyValue = { type: "FalsyValue" };
const UNKNOWN_VALUE: UnknownValue = { type: "UnknownValue" };
const REF_WRAPPERS = new Set(["ref", "shallowRef"]);
const NUXT_READY_SOURCES = /^(?:nuxt\/app|#app(?:\/composables(?:\/ready(?:\.js)?)?)?)$/;
const PLUGIN_MODE_PATH = /(?:^|\/)plugins\/(?:[^/]+\/)*[^/]+\.(server|client)\.[cm]?[jt]sx?$/;
const OPAQUE_ENTRIES: UnorderedEntries = { type: "UnorderedEntries", entries: [] };
const MAX_ARRAY_LAYOUTS = 16;
const ARRAY_MUTATORS = new Set([
  "push",
  "unshift",
  "pop",
  "shift",
  "splice",
  "fill",
  "copyWithin",
  "reverse",
  "sort",
]);

type WriteOperation = NodeOf<
  "AssignmentExpression" | "UpdateExpression" | "UnaryExpression" | "CallExpression"
>;
interface PropertyWrite {
  node: WriteOperation;
  key: string | undefined;
  value: Value;
  method?: undefined;
}
/** A mutating method call on an array, such as `list.push(entry)`. */
interface MethodWrite {
  node: NodeOf<"CallExpression">;
  key: string;
  method: string;
  value: Argument[];
}
type HeadWrite = PropertyWrite | MethodWrite;
type Change = HeadWrite & { definite: boolean };
type PropertyChange = PropertyWrite & { definite: boolean };

type ReadPhase =
  | { kind: "registration" | "server" | "client-update" }
  | { kind: "client-startup"; before?: Node };

/** What one `useHead()` check reads and records while it follows values. */
interface HeadScriptState {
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

function hasDynamicHeadScript(
  ctx: RuleContext,
  call: NodeOf<"CallExpression">,
  cache: WeakMap<object, WriteOperation[]>,
): boolean {
  const state: HeadScriptState = {
    ctx,
    call,
    at: call,
    phase: { kind: "registration" },
    captures: new Map(),
    mutations: new Map(),
    reactiveContainers: new Map(),
    readingArrays: new Set(),
    projecting: new Set(),
    seen: new Set(),
  };
  collectMutations(state, cache);
  const reader: ValueReader = {
    resolve: (input, matches) => resolve(state, input, matches),
    properties: (node, scriptEntry) => ownProperties(state, node, state.at, true, scriptEntry),
    elements: (node) => [
      ...new Set(arrayLayouts(state, node, state.at, true).flatMap(arrayMembers)),
    ],
  };
  const inspect = () =>
    resolve(state, state.call.arguments.at(0), (head) => hasDynamicScript(reader, head));
  const plugin = state.ctx.project.nuxt?.manifest?.resolvedPlugins?.find(
    ({ file }) => file === state.ctx.file.path,
  );
  const mode = plugin?.mode ?? PLUGIN_MODE_PATH.exec(state.ctx.file.relativePath)?.[1];
  const clientOnly = isNuxtReadyCallback(state.ctx, state.call);
  if (mode === "server" && clientOnly) return false;
  if (mode !== "server") {
    if (isPluginSetup(state.ctx, state.call)) {
      for (const before of startupErrorBoundaries(state.ctx, state.call)) {
        state.reactiveContainers.clear();
        state.phase = { kind: "client-startup", before };
        if (inspect()) return true;
      }
      state.reactiveContainers.clear();
      state.phase = { kind: "client-startup" };
      if (inspect()) return true;
    } else {
      if (inspect()) return true;
      state.phase = { kind: "client-update" };
      if (inspect()) return true;
    }
  }
  if (mode === "client" || clientOnly) return false;
  state.phase = { kind: "server" };
  return inspect();
}

function wrapperName(state: HeadScriptState, node: NodeOf<"CallExpression">) {
  return importedName(state.ctx, node.callee, (source) => source === "vue");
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

function ownProperties(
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

function arrayLayouts(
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
      const key = writtenMemberName(node);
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

function collectMutations(state: HeadScriptState, cache: WeakMap<object, WriteOperation[]>) {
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
    const key = writtenMemberName(target);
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

function resolve(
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

function startupErrorBoundaries(ctx: RuleContext, call: NodeOf<"CallExpression">): Node[] {
  const setup = nearestFunctionOrProgram(call);
  const boundaries: Node[] = [];
  if (!setup) return boundaries;
  walkScriptLocal(setup.body, (node) => {
    if (node.start < call.end || nearestFunctionOrProgram(node) !== setup) return;
    const showError = node.type === "CallExpression" && ctx.helpers.isCall(node, "showError");
    const awaited =
      node.type === "AwaitExpression" && unwrapExpression(node.argument, TYPE_AND_PARENS);
    const canReject =
      awaited && (awaited.type === "CallExpression" || awaited.type === "ImportExpression");
    if (!showError && node.type !== "ThrowStatement" && !canReject) return;
    if (!showError && caughtInside(node, setup)) return;
    if (!writeRelation(node, call, call, true)) return;
    boundaries.push(node);
  });
  return boundaries;
}

function caughtInside(node: Node, setup: Node): boolean {
  for (
    let child = node, parent = parentOf(child);
    parent && parent !== setup;
    child = parent, parent = parentOf(parent)
  ) {
    if (parent.type === "TryStatement" && parent.block === child && parent.handler) return true;
  }
  return false;
}

type PrimitiveLiteral = Exclude<NodeOf<"Literal">, { regex: unknown }>;

function isPrimitiveLiteral(node: Value | null | undefined): node is PrimitiveLiteral {
  return node?.type === "Literal" && !("regex" in node);
}

function isPluginSetup(ctx: RuleContext, call: NodeOf<"CallExpression">): boolean {
  const setup = nearestFunctionOrProgram(call);
  if (setup?.type !== "ArrowFunctionExpression" && setup?.type !== "FunctionExpression")
    return false;
  const parent = parentOf(setup);
  const options = parentOf(parent);
  const input =
    parent?.type === "Property" &&
    parent.value === setup &&
    !parent.computed &&
    propertyName(parent) === "setup" &&
    options?.type === "ObjectExpression"
      ? options
      : setup;
  const registration = parentOf(input);
  return (
    registration?.type === "CallExpression" &&
    registration.arguments[0] === input &&
    ctx.helpers.isCall(registration, "defineNuxtPlugin")
  );
}

function isNuxtReadyCallback(ctx: RuleContext, call: NodeOf<"CallExpression">): boolean {
  for (let node = parentOf(call); node; node = parentOf(node)) {
    const parent = parentOf(node);
    if (
      (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") &&
      parent?.type === "CallExpression" &&
      parent.arguments[0] === node &&
      importedName(ctx, unwrapExpression(parent.callee, TYPE_AND_PARENS), (source) =>
        NUXT_READY_SOURCES.test(source),
      ) === "onNuxtReady"
    )
      return true;
  }
  return false;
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

function writtenMemberName(node: NodeOf<"MemberExpression">): string | undefined {
  const property = unwrapExpression(node.property, TYPE_AND_PARENS);
  return node.computed && property.type === "Literal" && typeof property.value === "number"
    ? String(property.value)
    : staticMemberName(node);
}

function arrayIndex(key: string): number | null {
  return /^(?:0|[1-9]\d*)$/.test(key) && Number(key) < 0xffffffff ? Number(key) : null;
}

function arrayPrefix(entries: Value[]): number {
  const index = entries.findIndex((entry) => entry.type === "UnorderedEntries");
  return index < 0 ? entries.length : index;
}

function arrayMembers(entries: Value[]): Value[] {
  return entries.flatMap((entry) => (entry.type === "UnorderedEntries" ? entry.entries : [entry]));
}

function unorderedEntries(entries: Value[]): UnorderedEntries {
  return { type: "UnorderedEntries", entries: arrayMembers(entries) };
}

function integerArgument(input: Value | null | undefined): number | undefined {
  const node = unwrapValue(input);
  if (
    node?.type === "Literal" &&
    typeof node.value === "number" &&
    Number.isSafeInteger(node.value)
  )
    return node.value;
  if (
    node?.type === "UnaryExpression" &&
    node.operator === "-" &&
    node.argument.type === "Literal" &&
    typeof node.argument.value === "number" &&
    Number.isSafeInteger(node.argument.value)
  )
    return -node.argument.value;
  return undefined;
}

function replayArrayWrite(
  entries: Value[],
  write: HeadWrite,
  isReceiver: (node: Node) => boolean,
  expand: (entry: Value | null) => Value[][],
): Value[] {
  if (write.method !== undefined) return replayArrayCall(entries, write, isReceiver, expand);
  const { key, value } = write;
  const prefix = arrayPrefix(entries);
  const ordered = prefix === entries.length;
  if (key === "length") {
    const length = integerArgument(value);
    if (length === undefined || length < 0) return [OPAQUE_ENTRIES];
    if (ordered && length > entries.length + 256) return [...entries, OPAQUE_ENTRIES];
    if (length <= prefix) return entries.slice(0, length);
    return ordered
      ? [...entries, ...Array<Value>(length - entries.length).fill(MISSING_VALUE)]
      : [...entries.slice(0, prefix), OPAQUE_ENTRIES];
  }
  if (key === undefined) return [OPAQUE_ENTRIES];
  const index = arrayIndex(key);
  if (index === null) return entries;
  if (index < prefix || (ordered && index <= entries.length + 256)) {
    if (index >= entries.length && value === MISSING_VALUE) return entries;
    const result = entries.slice();
    while (result.length < index) result.push(MISSING_VALUE);
    result[index] = value;
    return result;
  }
  return [...entries.slice(0, prefix), unorderedEntries([value])];
}

function replayArrayCall(
  entries: Value[],
  { method, value }: MethodWrite,
  isReceiver: (node: Node) => boolean,
  expand: (entry: Value | null) => Value[][],
): Value[] {
  const expandArguments = (args: Argument[]) =>
    args.flatMap((argument) => {
      const expanded = expand(argument);
      return expanded.length === 1 ? expanded[0] : [OPAQUE_ENTRIES];
    });
  const prefix = arrayPrefix(entries);
  const ordered = prefix === entries.length;
  if (method === "push") return [...entries, ...expandArguments(value)];
  if (method === "unshift") return [...expandArguments(value), ...entries];
  if (method === "reverse") return entries.slice().reverse();
  if (method === "sort") return entries.length > 1 ? [unorderedEntries(entries)] : entries;
  if (method === "pop" || method === "shift") {
    const result = method === "pop" ? entries.slice() : entries.slice().reverse();
    let opaque = false;
    while (result.length > 0) {
      const last = result.pop();
      if (last?.type !== "UnorderedEntries") break;
      opaque = true;
      if (last.entries.some((entry) => entry.type !== "SpreadElement")) break;
    }
    if (opaque) result.push(OPAQUE_ENTRIES);
    return method === "pop" ? result : result.reverse();
  }
  if (method === "splice") {
    if (value.length === 0) return entries;
    const startNode = unwrapExpression(value[0], TYPE_AND_PARENS);
    const atEnd =
      startNode.type === "MemberExpression" &&
      staticMemberName(startNode) === "length" &&
      isReceiver(startNode.object);
    const start = atEnd && ordered ? entries.length : integerArgument(startNode);
    const count = integerArgument(value.at(1));
    if (value.slice(0, 2).some((entry) => entry.type === "SpreadElement")) return [OPAQUE_ENTRIES];
    const inserted = expandArguments(value.slice(2));
    if (atEnd) return [...entries, ...inserted];
    if (start !== undefined && (value.length === 1 || count !== undefined) && ordered) {
      const result = entries.slice();
      if (count === undefined) result.splice(start);
      else result.splice(start, count, ...inserted);
      return result;
    }
    if (start !== undefined && start >= 0 && start <= prefix) {
      if (count !== undefined && start + Math.max(0, count) <= prefix) {
        return [
          ...entries.slice(0, start),
          ...inserted,
          ...entries.slice(start + Math.max(0, count)),
        ];
      }
      if (value.length === 1) return entries.slice(0, start);
      return [...entries.slice(0, start), ...inserted, OPAQUE_ENTRIES];
    }
    return [
      unorderedEntries(count !== undefined && count <= 0 ? [...entries, ...inserted] : inserted),
    ];
  }
  if (method === "fill" || method === "copyWithin") {
    if (value.some((entry) => entry.type === "SpreadElement")) return [OPAQUE_ENTRIES];
    if (method === "fill" && value.length === 0)
      return entries.map((entry) =>
        entry.type === "UnorderedEntries" ? OPAQUE_ENTRIES : MISSING_VALUE,
      );
    const target =
      method === "copyWithin"
        ? (integerArgument(value.at(0)) ?? (value.length === 0 ? 0 : undefined))
        : 0;
    const start = value.length < 2 ? 0 : integerArgument(value[1]);
    const end =
      value.length < 3 ? (ordered ? entries.length : undefined) : integerArgument(value[2]);
    if (
      target !== undefined &&
      start !== undefined &&
      end !== undefined &&
      (ordered ||
        (target >= 0 &&
          start >= 0 &&
          end >= 0 &&
          end <= prefix &&
          target + Math.max(0, end - start) <= prefix))
    ) {
      const result = entries.slice();
      return method === "fill"
        ? result.fill(value[0], start, end)
        : result.copyWithin(target, start, end);
    }
    const firstWrite = method === "fill" ? start : target;
    const unaffected =
      firstWrite !== undefined && firstWrite >= 0 ? Math.min(firstWrite, prefix) : 0;
    if (
      method === "fill" &&
      start !== undefined &&
      start >= 0 &&
      start < prefix &&
      value.length === 2
    )
      return [...entries.slice(0, start), unorderedEntries([value[0]])];
    return [...entries.slice(0, unaffected), OPAQUE_ENTRIES];
  }
  return entries;
}

function alternatives(previous: Value | undefined, value: Value): Alternatives {
  return { type: "Alternatives", consequent: previous ?? MISSING_VALUE, alternate: value };
}

function precedingWrites(call: Node, cache: WeakMap<object, WriteOperation[]>): WriteOperation[] {
  let program = call;
  for (let parent = parentOf(call); parent; parent = parentOf(parent)) program = parent;
  let writes = cache.get(program);
  if (!writes) {
    const collected: WriteOperation[] = [];
    walkScriptLocal(program, (node) => {
      if (
        node.type === "AssignmentExpression" ||
        node.type === "UpdateExpression" ||
        (node.type === "UnaryExpression" && node.operator === "delete") ||
        (node.type === "CallExpression" &&
          node.callee.type === "MemberExpression" &&
          ARRAY_MUTATORS.has(staticMemberName(node.callee) ?? ""))
      )
        collected.push(node);
    });
    writes = collected.sort((left, right) => left.end - right.end);
    cache.set(program, writes);
  }
  return writes;
}

function writeRelation(
  write: Node,
  read: Node,
  call: Node,
  deferred: boolean,
): "definite" | "possible" | undefined {
  const scope = nearestFunctionOrProgram(write);
  let anchor = read;
  if (nearestFunctionOrProgram(read) !== scope && nearestFunctionOrProgram(call) === scope) {
    anchor = call;
  }
  const ancestors = new Set<Node>();
  for (let node: Node | undefined = anchor; node; node = parentOf(node)) {
    ancestors.add(node);
    if (node === scope) break;
    if (nearestFunctionOrProgram(node) === node) anchor = node;
  }
  const setupRead = deferred && scope === nearestFunctionOrProgram(call) && anchor === call;
  if (!scope || !ancestors.has(scope) || (!setupRead && write.end > anchor.start)) return;
  let definite = true;
  if (
    setupRead &&
    write.start >= call.end &&
    ![...ancestors].some(
      (node) => node.type === "TryStatement" && containsNode(node.finalizer, write),
    )
  ) {
    for (
      let child = call, parent = parentOf(child);
      parent;
      child = parent, parent = parentOf(parent)
    ) {
      if (parent.type === "BlockStatement" || parent.type === "Program") {
        for (const statement of parent.body) {
          if (statement.start < child.end || statement.end > write.start) continue;
          const exit = returnedValue(statement, () => true);
          if (
            exit.terminates &&
            (containsNode(parent, write) || statement.type === "ReturnStatement")
          )
            return;
          if (exit.found || exit.terminates) definite = false;
        }
      }
      if (parent === scope) break;
    }
  }
  for (
    let child = write, parent = parentOf(child);
    parent && parent !== scope;
    child = parent, parent = parentOf(parent)
  ) {
    if (ancestors.has(child)) return;
    if (ancestors.has(parent) && (parent.type === "BlockStatement" || parent.type === "Program"))
      break;
    if (parent.type === "TryStatement" && child === parent.finalizer && ancestors.has(parent))
      break;
    if (
      (parent.type === "IfStatement" || parent.type === "ConditionalExpression") &&
      child !== parent.test
    ) {
      if (ancestors.has(parent)) return;
      const truthiness = staticTruthiness(parent.test);
      if (truthiness !== null && child !== (truthiness ? parent.consequent : parent.alternate))
        return;
      definite &&= truthiness !== null;
    } else if (parent.type === "LogicalExpression" && child === parent.right) {
      const fallback = logicalFallback(parent.operator);
      if (!expressionResults(parent.left, (_, kind) => (kind & fallback) !== 0)) return;
      definite &&= !expressionResults(parent.left, (_, kind) => (kind & ~fallback) !== 0);
    } else if (
      [
        "SwitchCase",
        "CatchClause",
        "TryStatement",
        "ForStatement",
        "ForInStatement",
        "ForOfStatement",
        "WhileStatement",
        "DoWhileStatement",
      ].includes(parent.type)
    ) {
      definite = false;
    }
  }
  return definite ? "definite" : "possible";
}

function containsNode(container: Node | null, node: Node): boolean {
  return container ? container.start <= node.start && node.end <= container.end : false;
}

type ReadPredicate = (node: Value, getterRead?: Node) => boolean;
const TRUTHY = 1;
const FALSY = 2;
const NULL = 4;
const UNDEFINED = 8;
const NULLISH = NULL | UNDEFINED;
const ANY_VALUE = TRUTHY | FALSY | NULLISH;

function logicalFallback(operator: string): number {
  return operator === "&&" ? TRUTHY : operator === "||" ? FALSY | NULLISH : NULLISH;
}

/** Strips type syntax and parentheses; a made-up value has none. */
function unwrapValue(value: Value | null | undefined): Value | null | undefined {
  if (!value || isSynthetic(value)) return value;
  return unwrapExpression(value, TYPE_AND_PARENS);
}

function isSynthetic(value: Value): value is Synthetic {
  return SYNTHETIC_TYPES.has(value.type);
}

function someValue(input: Value | null | undefined, matches: ReadPredicate): boolean {
  return expressionResults(input, (node) => {
    if (node.type !== "ArrowFunctionExpression" && node.type !== "FunctionExpression")
      return matches(node);
    const { body } = node;
    if (body && body.type !== "BlockStatement")
      return someValue(body, (value, read) => matches(value, read ?? body));
    const result = returnedValue(body, matches);
    return result.found || (!result.terminates && matches(MISSING_VALUE));
  });
}

function expressionResults(
  input: Value | null | undefined,
  visit: (node: Value, kind: number) => boolean,
  bindings = new Set<Node>(),
): boolean {
  const node = unwrapValue(input);
  if (
    !node ||
    node === MISSING_VALUE ||
    (node.type === "UnaryExpression" && node.operator === "void") ||
    (node.type === "Identifier" && node.name === "undefined" && !resolveLexicalBinding(node))
  )
    return visit(MISSING_VALUE, UNDEFINED);
  if (node.type === "ConditionalExpression" || node.type === "Alternatives") {
    const truthiness = node.type === "Alternatives" ? null : staticTruthiness(node.test);
    return (
      (truthiness !== false && expressionResults(node.consequent, visit, bindings)) ||
      (truthiness !== true && expressionResults(node.alternate, visit, bindings))
    );
  }
  if (node.type === "LogicalExpression") {
    const fallback = logicalFallback(node.operator);
    // A number, not a flag: the callback sets it, which a boolean's narrowing would miss.
    let fallbackKinds = 0;
    const found = expressionResults(
      node.left,
      (value, kind) => {
        fallbackKinds |= kind & fallback;
        const kept = kind & ~fallback;
        if (kept === 0) return false;
        if (node.operator !== "&&" || kept === kind) return visit(value, kept);
        const present = kept & ~UNDEFINED;
        return (
          ((kept & UNDEFINED) !== 0 && visit(MISSING_VALUE, UNDEFINED)) ||
          (present !== 0 && visit(FALSY_VALUE, present))
        );
      },
      bindings,
    );
    return found || (fallbackKinds !== 0 && expressionResults(node.right, visit, bindings));
  }
  return visit(node, expressionKind(node, bindings));
}

function expressionKind(node: Value, bindings: Set<Node>): number {
  if (node.type === "Identifier") {
    const binding = resolveLexicalBinding(node);
    if (isConstant(binding) && !bindings.has(binding)) {
      bindings.add(binding);
      let kinds = 0;
      expressionResults(
        binding.init,
        (_, kind) => {
          kinds |= kind;
          return false;
        },
        bindings,
      );
      bindings.delete(binding);
      return kinds;
    }
  }
  if (
    (node.type === "UnaryExpression" && node.operator === "!") ||
    (node.type === "BinaryExpression" &&
      ["==", "!=", "===", "!==", "<", "<=", ">", ">=", "in", "instanceof"].includes(
        node.operator,
      )) ||
    (node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "Boolean" &&
      !resolveLexicalBinding(node.callee))
  )
    return TRUTHY | FALSY;
  if (node.type === "Literal" && node.value === null) return NULL;
  const truthiness = staticTruthiness(node);
  return truthiness === null ? ANY_VALUE : truthiness ? TRUTHY : FALSY;
}

interface ReturnResult {
  found: boolean;
  terminates: boolean;
}

function returnedValue(node: Node | null | undefined, matches: ReadPredicate): ReturnResult {
  const empty = { found: false, terminates: false };
  if (!node) return empty;
  if (node.type === "ReturnStatement")
    return {
      found: someValue(node.argument, (value, read) => matches(value, read ?? node)),
      terminates: true,
    };
  if (node.type === "ThrowStatement") return { found: false, terminates: true };
  if (node.type === "BreakStatement" || node.type === "ContinueStatement")
    return { found: false, terminates: true };
  if (node.type === "BlockStatement") return statementsResult(node.body, matches);
  if (node.type === "TryStatement") {
    const finalizer = returnedValue(node.finalizer, matches);
    if (finalizer.terminates) return finalizer;
    const block = returnedValue(node.block, matches);
    const canThrow = mayThrow(node.block);
    const handler = canThrow ? returnedValue(node.handler?.body, matches) : empty;
    return {
      found: finalizer.found || block.found || handler.found,
      terminates: block.terminates && (!node.handler || !canThrow || handler.terminates),
    };
  }
  if (node.type === "IfStatement") {
    const truthiness = staticTruthiness(node.test);
    if (truthiness !== null)
      return returnedValue(truthiness ? node.consequent : node.alternate, matches);
    const consequent = returnedValue(node.consequent, matches);
    const alternate = returnedValue(node.alternate, matches);
    return {
      found: consequent.found || alternate.found,
      terminates: consequent.terminates && alternate.terminates,
    };
  }
  if (node.type === "LabeledStatement") {
    const result = returnedValue(node.body, matches);
    return result.terminates && containsBreakToLabel(node.body, node.label.name)
      ? { found: result.found, terminates: false }
      : result;
  }
  if (
    node.type === "ForStatement" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement" ||
    node.type === "WhileStatement" ||
    node.type === "DoWhileStatement"
  ) {
    if (
      (node.type === "ForStatement" || node.type === "WhileStatement") &&
      staticTruthiness(node.test) === false
    )
      return empty;
    return { found: returnedValue(node.body, matches).found, terminates: false };
  }
  if (node.type === "SwitchStatement") {
    let found = false;
    for (const switchCase of node.cases) {
      const result = statementsResult(switchCase.consequent, matches);
      found ||= result.found;
    }
    return { found, terminates: false };
  }
  return empty;
}

function statementsResult(statements: readonly Node[], matches: ReadPredicate): ReturnResult {
  let found = false;
  for (const statement of statements) {
    const result = returnedValue(statement, matches);
    found ||= result.found;
    if (result.terminates) return { found, terminates: true };
  }
  return { found, terminates: false };
}

/** Keys of a node that hold no child node. */
const NON_CHILD_KEYS = new Set(["type", "loc", "range", "start", "end", "parent", "raw"]);

/** The child nodes of `node`, found from its own properties rather than its visitor keys. */
function childNodes(node: Node): Node[] {
  return Object.entries(node).flatMap(([key, value]: [string, unknown]) => {
    if (NON_CHILD_KEYS.has(key)) return [];
    return (Array.isArray(value) ? value : [value]).filter(isNode);
  });
}

function containsBreakToLabel(node: Node, label: string): boolean {
  if (node.type === "BreakStatement") return node.label?.name === label;
  if (isFunctionNode(node)) return false;
  return childNodes(node).some((child) => containsBreakToLabel(child, label));
}

const ALWAYS_TRUTHY_TYPES: ReadonlySet<string> = new Set([
  "ObjectExpression",
  "ArrayExpression",
  "ArrowFunctionExpression",
  "FunctionExpression",
]);

function staticTruthiness(input: Value | null | undefined): boolean | null {
  const node = unwrapValue(input);
  if (node && ALWAYS_TRUTHY_TYPES.has(node.type)) return true;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return Boolean(node.quasis[0].value.cooked);
  return node?.type === "Literal" ? Boolean(node.value) : null;
}

const THROWING_TYPES: ReadonlySet<string> = new Set([
  "Identifier",
  "ThrowStatement",
  "CallExpression",
  "NewExpression",
  "MemberExpression",
  "ChainExpression",
  "AwaitExpression",
  "YieldExpression",
  "SpreadElement",
  "BinaryExpression",
  "AssignmentExpression",
  "UpdateExpression",
]);

function mayThrow(node: Node): boolean {
  if (THROWING_TYPES.has(node.type)) return true;
  if (node.type === "Property")
    return (node.computed && mayThrow(node.key)) || mayThrow(node.value);
  if (isFunctionNode(node)) return false;
  return childNodes(node).some((child) => mayThrow(child));
}

function hasDynamicScriptValue(reader: ValueReader, node: Value): boolean {
  const { resolve } = reader;
  if (node.type === "ArrayExpression")
    return reader
      .elements(node)
      .some((value) =>
        value.type === "SpreadElement"
          ? resolve(value.argument, (list) => hasDynamicScriptValue(reader, list))
          : resolve(value, (entry) => hasDynamicScriptEntry(reader, entry)),
      );
  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    staticMemberName(node.callee) === "map"
  )
    return resolve(node.arguments.at(0), (entry) => hasDynamicScriptEntry(reader, entry));
  return node.type === "ObjectExpression" && hasDynamicScriptEntry(reader, node);
}

function hasDynamicScriptEntry(reader: ValueReader, node: Value): boolean {
  const { resolve } = reader;
  if (node.type !== "ObjectExpression") {
    const value = node.type === "ChainExpression" ? node.expression : node;
    return (
      (["Identifier", "MemberExpression", "TemplateLiteral"].includes(value.type) ||
        (value.type === "BinaryExpression" && value.operator === "+")) &&
      isRuntimeSource(resolve, value)
    );
  }
  const properties = new Map<string, Value[]>();
  for (const [key, value] of reader.properties(node, true)) {
    if (key === "innerHTML" || key === "textContent" || key === "children") {
      properties.set(key, [value]);
    } else {
      const name = key.toLowerCase();
      if (name === "src" || name === "type") {
        const values = properties.get(name);
        if (values) values.push(value);
        else properties.set(name, [value]);
      }
    }
  }
  const resolveAttribute = (name: string, matches: ValuePredicate): boolean => {
    for (const value of (properties.get(name) ?? []).toReversed()) {
      let missingReads = 0;
      if (
        resolve(value, (node) => {
          if (node === MISSING_VALUE) {
            missingReads++;
            return false;
          }
          return matches(node);
        })
      )
        return true;
      if (missingReads === 0) return false;
    }
    return matches(MISSING_VALUE);
  };
  if (isDataScriptType((matches) => resolveAttribute("type", matches))) return false;
  for (const name of SCRIPT_SOURCE_FIELDS) {
    if (resolveAttribute(name, (value) => isRuntimeSource(resolve, value))) return true;
  }
  return false;
}

function isDataScriptType(someType: (matches: ValuePredicate) => boolean): boolean {
  let dataTypes = 0;
  const hasOtherType = someType((node) => {
    const value =
      node.type === "Literal"
        ? node.value
        : node.type === "TemplateLiteral" && node.expressions.length === 0
          ? node.quasis[0].value.cooked
          : null;
    if (typeof value !== "string" || !NON_EXECUTABLE_SCRIPT_TYPES.has(value.toLowerCase()))
      return true;
    dataTypes++;
    return false;
  });
  return dataTypes > 0 && !hasOtherType;
}

function isRuntimeSource(resolve: ResolveValue, node: Value): boolean {
  const inspect = (value: Value) => resolve(value, (part) => isRuntimeSource(resolve, part));
  switch (node.type) {
    case "MissingValue":
    case "FalsyValue":
    case "Literal":
      return false;
    case "Identifier": {
      const binding = resolveLexicalBinding(node);
      if (!binding || parentOf(binding)?.type === "ImportDeclaration") return false;
      return !isConstant(binding);
    }
    case "TemplateLiteral":
      return node.expressions.some(inspect);
    case "BinaryExpression":
      return inspect(node.left) || inspect(node.right);
    default:
      return true;
  }
}

function objectProperties(
  node: Value | null | undefined,
  readSpread?: (node: Node, read: Node) => Value | null,
  applyWrites?: (
    node: NodeOf<"ObjectExpression">,
    properties: Map<string, Value>,
    read: Node | undefined,
  ) => void,
): Map<string, Value> {
  const seen = new Set<Node>();
  const readObject = (
    input: Value | null | undefined,
    read?: Node,
  ): { properties: Map<string, Value>; opaque: boolean } => {
    const value = unwrapValue(input);
    if (value?.type === "Identifier") {
      const binding = resolveLexicalBinding(value);
      if (isConstant(binding) && !seen.has(binding)) {
        seen.add(binding);
        const result = readObject(binding.init, read);
        seen.delete(binding);
        return result;
      }
    }
    const properties = new Map<string, Value>();
    if (value?.type !== "ObjectExpression" || seen.has(value))
      return { properties, opaque: value?.type !== "Literal" };
    seen.add(value);
    let opaque = false;
    for (const property of value.properties) {
      if (property.type === "SpreadElement") {
        const spread = property.argument;
        const source = readObject(readSpread ? readSpread(spread, spread) : spread, spread);
        if (source.opaque) {
          opaque = true;
          properties.clear();
        }
        for (const [key, entry] of source.properties) properties.set(key, entry);
      } else {
        const key = propertyKeyName(property);
        if (key === null) {
          opaque = true;
          properties.clear();
        } else if (property.kind !== "set") properties.set(key, property.value);
      }
    }
    applyWrites?.(value, properties, read);
    seen.delete(value);
    return { properties, opaque };
  };
  return readObject(node).properties;
}

function isConstant(binding: Node | null | undefined): binding is NodeOf<"VariableDeclarator"> {
  if (binding?.type !== "VariableDeclarator" || binding.id.type !== "Identifier") return false;
  const declaration = parentOf(binding);
  return declaration?.type === "VariableDeclaration" && declaration.kind === "const";
}

function propertyKeyName(property: ObjectProperty): string | null {
  const key = property.key;
  if (!property.computed && key.type === "Identifier") return key.name;
  return key.type === "Literal" && typeof key.value === "string" ? key.value : null;
}
