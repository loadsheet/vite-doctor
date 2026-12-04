import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { NuxtProjectInfo, RuleContext } from "../../../../core/index.js";
import { scriptMayName, type ScopeVariable } from "../../../../core/internal/script-scope.js";
import {
  declaredVariables,
  scopeNode,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { createRule, namePattern, report } from "./shared.js";
import {
  matchesPrefix,
  renderTemplateReads,
  templateWrites,
  type PropertyPath,
} from "./template-reads.js";
import {
  constBinding,
  indexedScript,
  memberName,
  propertyName,
  unwrapTs,
  valueParent,
  vueApiCall,
  type IndexedScript,
  type ScopeAstNode,
  type ScopeTreeNode,
} from "./vue-api.js";

const RULE_ID = "vue/reactivity/no-shallow-ref-deep-mutation";
const SHALLOW_REF = new Set(["shallowRef"]);
const TRIGGER_REF = new Set(["triggerRef"]);
const REACTIVE_READERS = new Set([
  "computed",
  "watch",
  "watchEffect",
  "watchPostEffect",
  "watchSyncEffect",
]);
const POST_RENDER_HOOKS = new Set(["onMounted", "onUpdated", "onActivated", "onDeactivated"]);
const SCHEDULED_VUE_CALLBACKS = new Set(["watch", "watchEffect", "watchPostEffect", "nextTick"]);
const LATER_GLOBALS = new Set([
  "setTimeout",
  "setInterval",
  "requestAnimationFrame",
  "requestIdleCallback",
  "queueMicrotask",
]);
const PROMISE_METHODS = new Set(["then", "catch", "finally"]);
const PROMISE_FACTORIES = new Set(["resolve", "reject", "all", "allSettled", "any", "race"]);
const ARRAY_MUTATORS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
]);
const ARRAY_ITERATORS = new Set([
  "every",
  "filter",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "flatMap",
  "forEach",
  "map",
  "some",
]);
const MAP_MUTATORS = new Set(["set", "delete", "clear"]);
const SET_MUTATORS = new Set(["add", "delete", "clear"]);
const PLAIN_CONSTRUCTORS = new Map([
  ["Map", "map"],
  ["Set", "set"],
  ["Array", "array"],
]);

type CallNode = ScopeAstNode<NodeOf<"CallExpression">>;
type Owner = ScopeAstNode<FunctionNode> | undefined;

interface DeepMutation {
  node: Node;
  ref: string;
  target: string;
}

/**
 * `shallowRef()` only tracks `.value` itself. Changing something inside `.value` notifies nobody,
 * so templates, computeds, and watchers that read the ref keep showing the old contents.
 */
export const noShallowRefDeepMutation = createRule({
  meta: {
    id: RULE_ID,
    title: "Trigger a shallowRef after mutating its value",
    category: "reactivity",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/api/reactivity-advanced.html#shallowref",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    if (!scriptMayName(ctx, namePattern([...SHALLOW_REF]))) return;
    return {
      Program() {
        for (const mutation of deepMutations(ctx)) {
          report(
            ctx,
            mutation.node,
            RULE_ID,
            "error",
            "reactivity",
            `${mutation.ref} is a shallowRef(), which only tracks replacing ${mutation.ref}.value. This changes ${mutation.target} in place after setup, so Vue notifies nothing: the template, computed(), and watchers that read ${mutation.ref} keep the old contents until something else re-runs them.`,
            `Call triggerRef(${mutation.ref}) after the change, or assign a new object or array to ${mutation.ref}.value. Use ref() instead if ${mutation.ref} should track nested changes.`,
          );
        }
      },
    };
  },
});

function deepMutations(ctx: RuleContext): DeepMutation[] {
  const script = indexedScript(ctx);
  if (!script) return [];
  // Boundary: the SFC handle types its descriptor `unknown`; it is the compiler-sfc descriptor.
  const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
  const setup = descriptor?.scriptSetup;
  const asyncSetup =
    setup && script.nodes("AwaitExpression").some((node) => inTopLevelSetup(script, node, setup))
      ? setup
      : undefined;
  const result: DeepMutation[] = [];
  try {
    for (const call of script.nodes("CallExpression")) {
      if (!vueApiCall(script, call.callee, SHALLOW_REF)) continue;
      const [declarator, child] = valueParent(script, call);
      if (declarator?.type !== "VariableDeclarator" || declarator.init !== child) continue;
      const variable = constBinding(script, declarator);
      if (!variable) continue;
      const values: (Node | undefined)[] = [call.arguments.at(0)];
      const mutations: Mutation[] = [];
      const assignedIn = new Set<Owner>();
      const declarationOwner = script.owner(declarator);
      let hasDirectWatchSource = false;
      const reactiveReaders = new Set<Node>();
      // A triggerRef() anywhere, or a use the rule cannot follow, may notify subscribers.
      let mayTrigger = false;
      for (const reference of variable.references) {
        if (reference.init) continue;
        const id = reference.identifier;
        const use = classifyUse(script, id);
        if (use.kind === "value-assignment") {
          values.push(use.value);
          assignedIn.add(script.owner(id));
        } else if (use.kind === "mutation") mutations.push(use);
        else if (use.kind === "watch-source") hasDirectWatchSource = true;
        else if (use.kind === "trigger" || use.kind === "other") mayTrigger = true;
        if (use.kind === "read" || use.kind === "mutation") {
          const reader = trackedReader(script, id);
          if (reader) reactiveReaders.add(reader);
        }
      }
      if (mayTrigger || !mutations.length) continue;
      const name = variable.name;
      const templateScope = !declarationOwner && !!setup;
      const independentReader =
        hasDirectWatchSource || (templateScope && renderTemplateReads(ctx).has(name));
      if (!independentReader && !reactiveReaders.size) continue;
      const timing: SetupTiming = {
        declarationOwner,
        nuxt: ctx.project.nuxt,
        asyncSetup: templateScope ? asyncSetup : undefined,
        hasReaderOutside: (effect) =>
          independentReader ||
          reactiveReaders.size > Number(effect !== undefined && reactiveReaders.has(effect)),
      };
      const writes = templateScope ? templateWrites(ctx, name) : [];
      if (writes.some((write) => !write.path.length)) continue;
      for (const mutation of mutations) {
        if (assignedIn.has(script.owner(mutation.node))) continue;
        if (
          writes.some((write) => changesReceiver(undefined, mutation, write.path, write.operation))
        )
          continue;
        if (
          mutations.some(
            (write) =>
              !write.method &&
              changesReceiver(script, mutation, [...write.path, write.key], write.node),
          )
        )
          continue;
        if (!values.every((value) => mutatesPlainValue(script, value, mutation))) continue;
        if (laterPath(script, mutation.node, timing, new Set()) !== "with-reader") continue;
        result.push({
          node: mutation.node,
          ref: name,
          target: ctx.file.text.slice(mutation.target.range[0], mutation.target.range[1]),
        });
      }
    }
  } catch {
    return [];
  }
  return result;
}

interface Mutation {
  kind: "mutation";
  node: ScopeAstNode;
  path: PropertyPath;
  key?: string;
  method?: string;
  target: ScopeAstNode;
}

function changesReceiver(
  script: IndexedScript | undefined,
  mutation: Mutation,
  path: PropertyPath,
  operation: Node | undefined,
): boolean {
  const target = mutation.method ? [...mutation.path, mutation.method] : mutation.path;
  if (!matchesPrefix(path, target)) return false;
  if (path.length > mutation.path.length || path.includes(undefined)) return true;
  return (
    operation?.type !== "AssignmentExpression" ||
    operation.operator !== "=" ||
    !mutatesPlainValue(script, operation.right, {
      ...mutation,
      path: mutation.path.slice(path.length),
    })
  );
}

type Use =
  | { kind: "value-assignment"; value: Node | undefined }
  | Mutation
  | { kind: "trigger" | "watch-source" | "read" | "escape" | "other" };

/**
 * How one reference to the ref is used. Anything this rule cannot follow, such as passing the ref
 * to another function, is `other`, which keeps the rule quiet for that ref.
 */
function classifyUse(script: IndexedScript, id: ScopeTreeNode): Use {
  const [parent, child] = valueParent(script, id);
  if (
    parent?.type === "CallExpression" &&
    parent.arguments.some((argument) => argument === child)
  ) {
    const api = vueApiCall(script, parent.callee, new Set([...TRIGGER_REF, "watch"]));
    if (api === "triggerRef") return { kind: "trigger" };
    if (api === "watch" && parent.arguments[0] === child) return { kind: "watch-source" };
    return { kind: "other" };
  }
  if (parent?.type === "ArrayExpression") {
    const [call, element] = valueParent(script, parent);
    if (
      call?.type === "CallExpression" &&
      call.arguments[0] === element &&
      vueApiCall(script, call.callee, new Set(["watch"]))
    )
      return { kind: "watch-source" };
    return { kind: "other" };
  }
  if (isEscape(script, parent, child)) return { kind: "escape" };
  if (parent?.type !== "MemberExpression" || parent.object !== child) return { kind: "other" };
  if (memberName(parent) !== "value") return { kind: "other" };
  const value = parent;
  const [valueUse, valueChild] = valueParent(script, value);
  if (valueUse?.type === "AssignmentExpression" && valueUse.left === valueChild)
    return {
      kind: "value-assignment",
      value: valueUse.operator === "=" ? valueUse.right : undefined,
    };
  if (
    (valueUse?.type === "UpdateExpression" && valueUse.argument === valueChild) ||
    (valueUse?.type === "UnaryExpression" && valueUse.operator === "delete")
  )
    return { kind: "other" };
  return memberMutation(script, value) ?? { kind: "read" };
}

/** Returning or exporting the ref lets other code read it, but not replace what it holds. */
function isEscape(
  script: IndexedScript,
  parent: ScopeAstNode | undefined,
  child: ScopeAstNode,
): boolean {
  if (parent?.type === "ReturnStatement" || parent?.type === "ExportSpecifier") return true;
  if (parent?.type !== "Property" || parent.value !== child) return false;
  const object = script.parent(parent);
  const [owner] = valueParent(script, object);
  return owner?.type === "ReturnStatement";
}

/** A write inside `<ref>.value`: an assignment, `++`, `delete`, or a known collection mutator. */
function memberMutation(script: IndexedScript, value: ScopeAstNode): Mutation | undefined {
  const path: (string | undefined)[] = [];
  let node = value;
  for (;;) {
    const [parent, child] = valueParent(script, node);
    if (parent?.type === "MemberExpression" && parent.object === child) {
      const name = memberName(parent);
      const [next, nextChild] = valueParent(script, parent);
      const written =
        (next?.type === "AssignmentExpression" && next.left === nextChild) ||
        (next?.type === "UpdateExpression" && next.argument === nextChild) ||
        (next?.type === "UnaryExpression" &&
          next.operator === "delete" &&
          next.argument === nextChild);
      if (written) return { kind: "mutation", node: next, path, key: name, target: parent };
      if (next?.type === "CallExpression" && next.callee === nextChild && name !== undefined)
        return { kind: "mutation", node: next, path, method: name, target: child };
      path.push(name);
      node = parent;
      continue;
    }
    return undefined;
  }
}

/**
 * Whether the mutated object is a plain array, object, Map, or Set literal reached through `path`.
 * A value that could be reactive itself, such as `shallowRef(reactive({}))`, tracks its own
 * changes, so the rule stays quiet unless every value the ref is given is known to be plain.
 */
function mutatesPlainValue(
  script: IndexedScript | undefined,
  value: Node | undefined,
  mutation: Mutation,
): boolean {
  let node = unwrapTs(value);
  for (const key of mutation.path) {
    if (node?.type !== "ObjectExpression" || key === undefined) return false;
    let found: Node | undefined;
    for (const property of node.properties) {
      if (property.type !== "Property" || property.kind !== "init") return false;
      const name = property.computed ? undefined : keyName(property.key);
      if (name === undefined || name === "__proto__") return false;
      if (name === key) found = property.value;
    }
    node = unwrapTs(found);
  }
  const kind = plainKind(script, node);
  if (!mutation.method) return kind === "object" || kind === "array";
  return (
    (kind === "array" && ARRAY_MUTATORS.has(mutation.method)) ||
    (kind === "map" && MAP_MUTATORS.has(mutation.method)) ||
    (kind === "set" && SET_MUTATORS.has(mutation.method))
  );
}

/**
 * The name a non-computed object key spells, numbers included: `{ 0: x }` names `"0"`. Kept apart
 * from vue-api `propertyName`, which names only string keys.
 */
function keyName(key: NodeOf<"Property">["key"]): string | undefined {
  if (key.type === "Identifier") return key.name;
  return key.type === "Literal" ? String(key.value) : undefined;
}

function plainKind(script: IndexedScript | undefined, node: Node | undefined): string | undefined {
  if (node?.type === "ObjectExpression") {
    return node.properties.every(
      (property) =>
        property.type === "Property" &&
        property.kind === "init" &&
        !property.computed &&
        keyName(property.key) !== "__proto__",
    )
      ? "object"
      : undefined;
  }
  if (node?.type === "ArrayExpression") return "array";
  if (node?.type !== "NewExpression" || node.callee.type !== "Identifier") return undefined;
  if (!script || script.references.get(node.callee)?.resolved) return undefined;
  return PLAIN_CONSTRUCTORS.get(node.callee.name);
}

function readerRegistration(
  script: IndexedScript,
  call: ScopeAstNode | undefined,
  argument: ScopeAstNode,
): call is CallNode {
  return (
    call?.type === "CallExpression" &&
    call.arguments[0] === argument &&
    !!vueApiCall(script, call.callee, REACTIVE_READERS)
  );
}

function runsInline(call: ScopeAstNode | undefined, callback: ScopeAstNode): call is CallNode {
  if (call?.type !== "CallExpression") return false;
  if (call.callee === callback) return true;
  if (call.arguments[0] !== callback || call.callee.type !== "MemberExpression") return false;
  const method = memberName(call.callee);
  const receiver = unwrapTs(call.callee.object);
  return (
    method !== undefined &&
    ARRAY_ITERATORS.has(method) &&
    receiver.type === "ArrayExpression" &&
    receiver.elements.some((element) => element !== null && element.type !== "SpreadElement")
  );
}

/** A read is evidence only while the getter or effect is executing synchronously. */
function trackedReader(script: IndexedScript, at: Node | ScopeTreeNode): CallNode | undefined {
  for (let fn = script.owner(at); fn; fn = script.owner(at)) {
    if (fn.generator || (fn.async && awaitsBefore(script, fn, at))) return undefined;
    const [call, child] = valueParent(script, fn);
    if (readerRegistration(script, call, child)) return call;
    if (!runsInline(call, child)) return undefined;
    at = call;
  }
  return undefined;
}

/** Even after suspension, an effect is not an independent consumer of its own mutation. */
function enclosingReader(script: IndexedScript, at: Node): CallNode | undefined {
  for (let fn = script.owner(at); fn; fn = script.owner(fn)) {
    const [call, child] = valueParent(script, fn);
    if (readerRegistration(script, call, child)) return call;
  }
  return undefined;
}

interface SetupTiming {
  declarationOwner: Owner;
  nuxt?: NuxtProjectInfo;
  asyncSetup: NonNullable<SFCDescriptor["scriptSetup"]> | undefined;
  hasReaderOutside: (effect?: Node) => boolean;
}

type DeferredPath = "with-reader" | "without-reader" | undefined;

function inTopLevelSetup(
  script: IndexedScript,
  node: ScopeAstNode,
  setup: NonNullable<SFCDescriptor["scriptSetup"]>,
): boolean {
  return (
    !script.owner(node) &&
    node.range[0] >= setup.loc.start.offset &&
    node.range[1] <= setup.loc.end.offset
  );
}

/** Whether the mutation runs after setup and has a consumer outside its own execution. */
function laterPath(
  script: IndexedScript,
  node: Node,
  timing: SetupTiming,
  seen: Set<Node>,
): DeferredPath {
  for (let fn = script.owner(node); fn && fn !== timing.declarationOwner; fn = script.owner(fn)) {
    const deferred = runsLater(script, fn, node, timing, seen);
    if (deferred) return deferred;
  }
  return undefined;
}

function runsLater(
  script: IndexedScript,
  fn: ScopeAstNode<FunctionNode>,
  at: Node,
  timing: SetupTiming,
  seen: Set<Node>,
): DeferredPath {
  const outsideEffect = readerEvidence(timing);
  if (!timing.asyncSetup && fn.async && awaitsBefore(script, fn, at))
    return readerEvidence(timing, enclosingReader(script, at));
  const [parent, child] = valueParent(script, fn);
  if (parent?.type === "CallExpression" && parent.arguments.some((argument) => argument === child))
    return deferredCallback(script, parent, child, timing);
  const binding = functionBinding(script, fn, parent);
  if (!binding || seen.has(fn)) return undefined;
  seen.add(fn);
  try {
    let deferred: DeferredPath;
    for (const reference of binding.references) {
      if (reference.init) continue;
      const [use, used] = valueParent(script, reference.identifier);
      let path: DeferredPath;
      if (use?.type === "CallExpression" && use.callee === used) {
        path = laterPath(script, use, timing, seen);
      } else if (
        use?.type === "CallExpression" &&
        use.arguments.some((argument) => argument === used)
      ) {
        path = deferredCallback(script, use, used, timing);
      } else if (isHandlerUse(script, use, used)) path = outsideEffect;
      if (!path) return undefined;
      if (path === "with-reader" || !deferred) deferred = path;
    }
    return deferred ?? outsideEffect;
  } finally {
    seen.delete(fn);
  }
}

function readerEvidence(timing: SetupTiming, effect?: Node): DeferredPath {
  return timing.hasReaderOutside(effect) ? "with-reader" : "without-reader";
}

function deferredCallback(
  script: IndexedScript,
  call: CallNode,
  argument: ScopeAstNode,
  timing: SetupTiming,
): DeferredPath {
  if (!callsLater(script, call, argument, timing)) return undefined;
  return readerEvidence(timing, call.arguments[0] === argument ? call : undefined);
}

function awaitsBefore(script: IndexedScript, fn: FunctionNode, at: Node | ScopeTreeNode): boolean {
  for (
    let child: Node | ScopeTreeNode = at, parent = script.parent(child);
    parent && parent !== fn;
    child = parent, parent = script.parent(child)
  ) {
    if (script.owner(child) !== fn) return false;
    if (parent.type !== "BlockStatement" && parent.type !== "Program") continue;
    for (const statement of parent.body) {
      if (statement === child) break;
      if (
        statement.type === "ExpressionStatement" &&
        unwrapTs(statement.expression).type === "AwaitExpression"
      )
        return true;
      if (
        statement.type === "VariableDeclaration" &&
        statement.declarations.some(
          (declaration) => unwrapTs(declaration.init)?.type === "AwaitExpression",
        )
      )
        return true;
    }
  }
  return false;
}

/** Whether `call` runs its function argument `argument` later, as a hook or scheduled callback. */
function callsLater(
  script: IndexedScript,
  call: CallNode,
  argument: ScopeAstNode,
  { asyncSetup, nuxt }: SetupTiming,
): boolean {
  if (vueApiCall(script, call.callee, POST_RENDER_HOOKS) || isNuxtReady(script, call.callee, nuxt))
    return call.arguments[0] === argument;
  const watcher = vueApiCall(script, call.callee, SCHEDULED_VUE_CALLBACKS);
  if (watcher === "watch") {
    if (call.arguments[1] !== argument) return false;
    if (call.arguments.length < 3) return !asyncSetup;
    const options = watchOptions(call.arguments.at(2));
    if (!options || (options.has("immediate") && literalValue(options.get("immediate")) !== false))
      return false;
    const flush = literalValue(options.get("flush"));
    if (asyncSetup) return flush === "post" && inTopLevelSetup(script, call, asyncSetup);
    return !options.has("flush") || flush === "pre" || flush === "post";
  }
  if (watcher === "watchPostEffect" || watcher === "watchEffect") {
    if (call.arguments[0] !== argument) return false;
    if (
      watcher === "watchEffect" &&
      literalValue(watchOptions(call.arguments.at(1))?.get("flush")) !== "post"
    )
      return false;
    return !asyncSetup || inTopLevelSetup(script, call, asyncSetup);
  }
  if (asyncSetup) return false;
  if (watcher) return call.arguments[0] === argument;
  const callee = unwrapTs(call.callee);
  if (callee.type === "Identifier")
    return (
      call.arguments[0] === argument &&
      LATER_GLOBALS.has(callee.name) &&
      !script.references.get(callee)?.resolved
    );
  if (callee.type !== "MemberExpression") return false;
  const method = memberName(callee);
  return (
    !!method &&
    PROMISE_METHODS.has(method) &&
    (call.arguments[0] === argument || (method === "then" && call.arguments[1] === argument)) &&
    isNativePromise(script, callee.object)
  );
}

const NUXT_READY_SOURCE =
  /^(?:#app|nuxt\/app|(?:.*\/)?nuxt\/dist\/app)(?:\/(?:index|composables\/ready)(?:\.[cm]?[jt]s)?)?$/;

function isNuxtReady(
  script: IndexedScript,
  wrapped: NodeOf<"CallExpression">["callee"],
  nuxt: NuxtProjectInfo | undefined,
): boolean {
  const callee = unwrapTs(wrapped);
  const namespace = callee.type === "MemberExpression" ? unwrapTs(callee.object) : undefined;
  const identifier = namespace ?? callee;
  if (identifier.type !== "Identifier") return false;

  const registered = (name: string) => {
    if (!nuxt || nuxt.autoImportHasConfiguredResolver) return false;
    const runtime = nuxt.runtimeAutoImportEntries;
    const entry = runtime
      ? runtime.find((item) => (item.as ?? item.name) === name)
      : nuxt.autoImports.get(name);
    return entry
      ? !entry.type &&
          entry.name === "onNuxtReady" &&
          (NUXT_READY_SOURCE.test(entry.from) ||
            (entry.from === "#imports" && entry.kind === "nuxt"))
      : !runtime &&
          !nuxt.autoImportsAuthoritative &&
          !nuxt.autoImportMayOverrideNuxtReady &&
          name === "onNuxtReady";
  };

  const binding = script.references.get(identifier)?.resolved;
  if (!binding)
    return !namespace && nuxt?.autoImportEnabled === true && registered(identifier.name);
  const imported = binding.defs.at(0);
  if (imported?.type !== "ImportBinding") return false;
  const declaration = scopeNode(imported.parent);
  const specifier = scopeNode(imported.node);
  if (declaration.type !== "ImportDeclaration" || declaration.importKind === "type") return false;
  if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") return false;
  const name = namespace
    ? specifier.type === "ImportNamespaceSpecifier"
      ? memberName(callee)
      : undefined
    : specifier.type === "ImportSpecifier"
      ? propertyName(specifier.imported)
      : undefined;
  if (!name) return false;
  const source = declaration.source.value;
  return source === "#imports"
    ? registered(name)
    : name === "onNuxtReady" && NUXT_READY_SOURCE.test(source);
}

function watchOptions(wrapped: Node | undefined): Map<string, Node> | undefined {
  const node = unwrapTs(wrapped);
  if (node?.type !== "ObjectExpression") return undefined;
  const options = new Map<string, Node>();
  for (const property of node.properties) {
    if (property.type !== "Property" || property.computed || property.kind !== "init")
      return undefined;
    const key = propertyName(property.key);
    if (key === undefined || key === "__proto__") return undefined;
    options.set(key, unwrapTs(property.value));
  }
  return options;
}

function literalValue(node: Node | undefined) {
  return node?.type === "Literal" ? node.value : undefined;
}

function isGlobal(script: IndexedScript, wrapped: Node, name: string): boolean {
  const node = unwrapTs(wrapped);
  return node.type === "Identifier" && node.name === name && !script.references.get(node)?.resolved;
}

function isNativePromise(script: IndexedScript, wrapped: Node): boolean {
  const node = unwrapTs(wrapped);
  if (node.type === "NewExpression") return isGlobal(script, node.callee, "Promise");
  if (node.type !== "CallExpression") return false;
  const callee = unwrapTs(node.callee);
  if (callee.type !== "MemberExpression") return false;
  const method = memberName(callee);
  if (!method) return false;
  if (PROMISE_FACTORIES.has(method) && isGlobal(script, callee.object, "Promise")) return true;
  return PROMISE_METHODS.has(method) && isNativePromise(script, callee.object);
}

function functionBinding(
  script: IndexedScript,
  fn: FunctionNode,
  parent: ScopeAstNode | undefined,
): ScopeVariable | undefined {
  const { id } = fn;
  if (fn.type === "FunctionDeclaration" && id)
    return declaredVariables(script, fn).find((item) => item.name === id.name);
  if (parent?.type === "VariableDeclarator") return constBinding(script, parent);
  return undefined;
}

/** A named function handed out as a handler or returned from a composable runs when called. */
function isHandlerUse(
  script: IndexedScript,
  use: ScopeAstNode | undefined,
  used: ScopeAstNode,
): boolean {
  if (use?.type === "ReturnStatement" || use?.type === "ExportSpecifier") return true;
  if (use?.type !== "Property" || use.value !== used) return false;
  const [owner] = valueParent(script, script.parent(use));
  return owner?.type === "ReturnStatement";
}
