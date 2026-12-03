import type { SFCBlock } from "@vue/compiler-sfc";
import type {
  CallExpression,
  Expression,
  ObjectExpression,
  ObjectProperty,
  Program,
} from "oxc-parser";
import { relative } from "pathe";
import type { NuxtProjectInfo, RuleContext } from "../../../core/index.js";
import {
  analyzeScript,
  type ScopeVariable,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import { ownPropertyName } from "../../../core/internal/shared-state-writes.js";
import { createVueScriptForParsing, parseSfcFile } from "../../../core/internal/sfc.js";
import {
  collectStoreModules,
  enclosing,
  isFunctionExpression,
  isPiniaSource,
  isTransformedAppFile,
  nuxtForFile,
  moduleExportName,
  readStoreDefinition,
  resolvedCalleeImport,
  type FunctionNode,
  type LocatedStore,
  type SetupStoreUseTarget,
  type StoreModule,
} from "./shared.js";
import { storeResolver } from "./store-resolver/index.js";
import { escapeRegExp } from "../../../core/internal/utils.js";
import {
  isNode,
  memberName,
  scopeNode,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
} from "../../../core/ast.js";

/** How Pinia exposes a store key: `createSetupStore()` sorts setup results the same way. */
type StoreKeyKind = "state" | "getter" | "action";

interface StoreInventory {
  kind: "option" | "setup";
  /** Keys whose kind Doctor established, with the node that declares each one. */
  keys: Map<string, StoreKey>;
  /** Why the listing may be incomplete, such as a spread Doctor cannot read. */
  gap?: string;
}

export interface StoreKey {
  kind: StoreKeyKind;
  node: Node;
  value?: Node;
  binding?: ScopeVariable;
}

export interface CollectedStore {
  located: LocatedStore;
  scope: ScriptScope;
  /** The `defineStore()` call. */
  call: CallExpression;
  /** The names other modules import the store under. */
  exportNames: string[];
  inventory: StoreInventory;
}

export interface StoreCollection {
  stores: CollectedStore[];
  /** `defineStore()` call ranges in each store module. */
  storeCalls: Map<string, Array<[number, number]>>;
  /** Scope analyses of the store modules, by file. */
  scopes: Map<string, AnalyzedSource>;
  resolveUse: ReturnType<typeof storeResolver>["resolveUse"];
  registeredNames: ReturnType<typeof storeResolver>["registeredNames"];
  byLocated: Map<LocatedStore, CollectedStore>;
}

interface AnalyzedSource {
  scope: ScriptScope;
  /** Offsets of the SFC `<script setup>` block. */
  scriptSetup?: [number, number];
  /** Offsets of the SFC `<script>` block. */
  script?: [number, number];
}

/** Where code runs relative to Vue's and Pinia's injection context. */
type CallContext =
  /** Synchronously in `<script setup>`, a component's `setup()`, or a setup store's function. */
  | "setup"
  /** While the module evaluates: a module's top level or an SFC's plain `<script>`. */
  | "module"
  | "other";

export interface StoreCall {
  file: string;
  text: string;
  source: AnalyzedSource;
  call: CallExpression;
  store: CollectedStore;
  /** Matched to the only store exported under the called name, with no import to follow. */
  byName: boolean;
  context: CallContext;
  parents: WeakMap<Node, Node>;
  /** Where another node of the same file runs. */
  contextOf(node: Node): CallContext;
}

const DEFERRED: ReadonlySet<string> = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
  "ClassBody",
]);
const STATE_FACTORIES = new Map<string, "ref" | "reactive">([
  ["ref", "ref"],
  ["shallowRef", "ref"],
  ["reactive", "reactive"],
  ["shallowReactive", "reactive"],
]);
const VUE_SOURCES = new Set(["vue", "@vue/reactivity"]);

/** Every `defineStore()` call in the run, with what each store exposes. */
export async function collectStores(ctx: RuleContext): Promise<StoreCollection> {
  const factoryAliases = new Map<NuxtProjectInfo, string[]>();
  const modules = await collectStoreModules(
    ctx,
    await ctx.inventory.sourcePaths(),
    (file, text) => {
      if (text.includes("defineStore")) return true;
      const nuxt = nuxtForFile(ctx, file);
      if (!nuxt?.autoImportsAuthoritative) return false;
      let aliases = factoryAliases.get(nuxt);
      if (!aliases) {
        aliases = [...nuxt.autoImports].flatMap(([name, entry]) =>
          !entry.type && entry.name === "defineStore" && isPiniaSource(entry.from) ? [name] : [],
        );
        factoryAliases.set(nuxt, aliases);
      }
      return aliases.some((name) => text.includes(name));
    },
  );
  const storeCalls = new Map<string, Array<[number, number]>>();
  const scopes = new Map<string, AnalyzedSource>();
  const located: LocatedStore[] = [];
  const stores: CollectedStore[] = [];
  for (const module of modules) {
    const source = await analyzeSource(module.file, module.text);
    if (!source) continue;
    const { scope } = source;
    scopes.set(module.file, source);
    const ranges: Array<[number, number]> = [];
    storeCalls.set(module.file, ranges);
    const nuxt = nuxtForFile(ctx, module.file);
    const implicit = implicitImportsEnabled(ctx, module.file);
    walk(scope, programOf(scope), (call, ancestors) => {
      if (call.type !== "CallExpression" || !isDefineStoreCall(call, scope, nuxt, implicit)) return;
      ranges.push([call.start, call.end]);
      const definition = readStoreDefinition(call, ancestors);
      if (!definition) return;
      const store: LocatedStore = { store: definition, module };
      located.push(store);
      stores.push({
        located: store,
        scope,
        call,
        exportNames: storeExportNames(scope, store, call),
        inventory: readInventory(ctx, module, scope, call),
      });
    });
  }
  const { resolveUse, registeredNames } = storeResolver(ctx, located);
  return {
    stores,
    storeCalls,
    scopes,
    resolveUse,
    registeredNames,
    byLocated: new Map(stores.map((store) => [store.located, store])),
  };
}

async function analyzeSource(file: string, text: string): Promise<AnalyzedSource | null> {
  if (!file.endsWith(".vue")) {
    const scope = analyzeScript(text, /\.[jt]sx$/.test(file) ? "tsx" : "ts");
    return scope && { scope };
  }
  const { descriptor } = await parseSfcFile(file, text);
  const script = createVueScriptForParsing(descriptor, text);
  const scope = analyzeScript(
    script.text,
    script.lang === "jsx" || script.lang === "tsx" ? "tsx" : "ts",
  );
  const range = (block: SFCBlock | null): [number, number] | undefined =>
    block ? [block.loc.start.offset, block.loc.end.offset] : undefined;
  return (
    scope && {
      scope,
      scriptSetup: range(descriptor.scriptSetup),
      script: range(descriptor.script),
    }
  );
}

/** The oxc program scope analysis ran on. */
export function programOf(scope: ScriptScope): Program {
  return scope.ast;
}

function isDefineStoreCall(
  call: CallExpression,
  scope: ScriptScope,
  nuxt: NuxtProjectInfo | undefined,
  implicit: boolean,
): boolean {
  const callee = unwrapExpression(call.callee, TYPE_AND_PARENS);
  const binding = calleeBinding(callee, scope, nuxt, implicit);
  if (binding) return binding.name === "defineStore" && isPiniaSource(binding.from);
  return (
    implicit &&
    !nuxt?.autoImportsAuthoritative &&
    !nuxt?.autoImports.has("defineStore") &&
    callee.type === "Identifier" &&
    callee.name === "defineStore" &&
    scope.references.get(callee)?.resolved === null
  );
}

/** Whether identifiers with no declaration in `file` can be auto-imports. */
export function implicitImportsEnabled(ctx: RuleContext, file: string): boolean {
  const nuxt = nuxtForFile(ctx, file);
  return (
    !nuxt ||
    (nuxt.autoImportEnabled && isTransformedAppFile(file, relative(ctx.project.root, file), nuxt))
  );
}

export function calleeBinding(
  callee: Node,
  scope: ScriptScope,
  nuxt: ReturnType<typeof nuxtForFile>,
  implicit: boolean,
) {
  return resolvedCalleeImport(
    callee,
    (identifier) => {
      const reference = scope.references.get(identifier);
      return implicit || reference?.resolved ? reference : undefined;
    },
    nuxt,
  );
}

/** The Vue API `init` calls, imported or auto-imported, such as `ref` or `computed`. */
export function vueApiCall(
  ctx: RuleContext,
  file: string,
  scope: ScriptScope,
  init: Node | null | undefined,
): string | undefined {
  if (init?.type !== "CallExpression") return undefined;
  const callee = unwrapExpression(init.callee, TYPE_AND_PARENS);
  const nuxt = nuxtForFile(ctx, file);
  const implicit = implicitImportsEnabled(ctx, file);
  const binding = calleeBinding(callee, scope, nuxt, implicit);
  if (binding) return VUE_SOURCES.has(binding.from) ? binding.name : undefined;
  if (
    implicit &&
    !nuxt?.autoImportsAuthoritative &&
    callee.type === "Identifier" &&
    scope.references.get(callee)?.resolved === null &&
    !nuxt?.autoImports.has(callee.name)
  )
    return callee.name;
  return undefined;
}

/** `ref()` or `reactive()` from Vue, imported or auto-imported. */
export function stateFactory(
  ctx: RuleContext,
  file: string,
  scope: ScriptScope,
  init: Node | null | undefined,
): "ref" | "reactive" | undefined {
  const api = vueApiCall(ctx, file, scope, init);
  return api ? STATE_FACTORIES.get(api) : undefined;
}

function readInventory(
  ctx: RuleContext,
  module: StoreModule,
  scope: ScriptScope,
  call: CallExpression,
): StoreInventory {
  const setup = unwrapExpression(call.arguments.at(1), TYPE_AND_PARENS);
  const first = unwrapExpression(call.arguments.at(0), TYPE_AND_PARENS);
  if (first?.type !== "ObjectExpression" && isFunctionExpression(setup))
    return setupInventory(ctx, module.file, scope, setup);
  const options = first?.type === "ObjectExpression" ? first : setup;
  const inventory: StoreInventory = { kind: "option", keys: new Map() };
  if (options?.type !== "ObjectExpression") {
    inventory.gap = "Doctor cannot read the store options";
    return inventory;
  }
  const read = readProperties(options);
  const gaps: string[] = read.complete ? [] : ["the store options use a spread or computed key"];
  for (const [option, kind] of [
    ["state", "state"],
    ["actions", "action"],
    ["getters", "getter"],
  ] as const) {
    const value = read.properties.get(option);
    if (!value) {
      if (!read.complete) inventory.keys.clear();
      continue;
    }
    const properties = readProperties(
      option === "state" ? returnedObject(scope, value.value) : value.value,
    );
    if (!properties.complete) {
      gaps.push(`Doctor cannot read every key of ${option}`);
      inventory.keys.clear();
    }
    for (const [name, property] of properties.properties)
      inventory.keys.set(name, {
        kind,
        node: property.key,
        value: unwrapExpression(property.value, TYPE_AND_PARENS),
      });
  }
  if (gaps.length) inventory.gap = gaps.join("; ");
  return inventory;
}

/**
 * Classifies a setup store's returned keys the way Pinia's `createSetupStore()` does: refs that
 * are not computed and reactive objects are state, functions are actions, and computed refs are
 * getters.
 */
function setupInventory(
  ctx: RuleContext,
  file: string,
  scope: ScriptScope,
  setup: FunctionNode,
): StoreInventory {
  const inventory: StoreInventory = { kind: "setup", keys: new Map() };
  const returned = setupReturn(scope, setup);
  if (!returned) {
    inventory.gap = "Doctor cannot read the object the setup function returns";
    return inventory;
  }
  const read = readProperties(returned);
  if (!read.complete) inventory.gap = "the returned object uses a spread or computed key";
  for (const [name, property] of read.properties) {
    if (property.kind !== "init") continue;
    let value: Node | undefined = unwrapExpression(property.value, TYPE_AND_PARENS);
    let node: Node = property.key;
    let binding: ScopeVariable | undefined;
    if (value.type === "Identifier") {
      const variable = scope.references.get(value)?.resolved;
      const definition = variable?.defs.length === 1 ? variable.defs[0] : undefined;
      if (definition?.type === "FunctionName") {
        inventory.keys.set(name, { kind: "action", node: scopeNode(definition.name) });
        continue;
      }
      if (definition?.type !== "Variable" || definition.parent.kind !== "const") continue;
      value = unwrapExpression(scopeNode(definition.node.init), TYPE_AND_PARENS);
      node = scopeNode(definition.name);
      binding = variable ?? undefined;
    }
    const kind = isFunctionExpression(value) ? "action" : valueKind(ctx, file, scope, value);
    if (kind) inventory.keys.set(name, { kind, node, value, binding });
  }
  return inventory;
}

function valueKind(
  ctx: RuleContext,
  file: string,
  scope: ScriptScope,
  value: Node | undefined,
): StoreKeyKind | undefined {
  const api = vueApiCall(ctx, file, scope, value);
  if (api === "computed") return "getter";
  return api && STATE_FACTORIES.has(api) ? "state" : undefined;
}

/**
 * The object literal a setup function returns, or none when it may return something else: an
 * expression Doctor cannot read, or an early `return`.
 */
export function setupReturn(scope: ScriptScope, setup: FunctionNode): ObjectExpression | undefined {
  if (setup.body?.type !== "BlockStatement") {
    const body = unwrapExpression(setup.body, TYPE_AND_PARENS);
    return body?.type === "ObjectExpression" ? body : undefined;
  }
  const last = setup.body.body.at(-1);
  if (last?.type !== "ReturnStatement") return undefined;
  let returns = 0;
  walk(scope, setup.body, (node) => {
    if (DEFERRED.has(node.type) || node.type === "ClassDeclaration") return false;
    if (node.type === "ReturnStatement") returns++;
  });
  const object = unwrapExpression(last.argument, TYPE_AND_PARENS);
  return returns === 1 && object?.type === "ObjectExpression" ? object : undefined;
}

/** The object literal a state function returns, as with `state: () => ({ ... })`. */
export function returnedObject(
  scope: ScriptScope,
  value: Node | undefined,
): ObjectExpression | undefined {
  const fn = unwrapExpression(value, TYPE_AND_PARENS);
  return isFunctionExpression(fn) ? setupReturn(scope, fn) : undefined;
}

/**
 * The properties an object literal ends up with. A spread of something other than an object
 * literal, or a computed key, can replace any earlier key, so it drops them and marks the result
 * incomplete.
 */
export function readProperties(node: Node | undefined): {
  properties: Map<string, ObjectProperty>;
  complete: boolean;
} {
  const properties = new Map<string, ObjectProperty>();
  let complete = true;
  function collect(value: Node | undefined) {
    const object = unwrapExpression(value, TYPE_AND_PARENS);
    if (object?.type !== "ObjectExpression") {
      properties.clear();
      complete = false;
      return;
    }
    for (const property of object.properties) {
      if (property.type === "SpreadElement") collect(property.argument);
      else {
        const name = ownPropertyName(property);
        if (name !== null) properties.set(name, property);
        else if (property.computed) {
          properties.clear();
          complete = false;
        }
      }
    }
  }
  collect(node);
  return { properties, complete };
}

/** The names other modules import the store under. */
function storeExportNames(
  scope: ScriptScope,
  located: LocatedStore,
  call: CallExpression,
): string[] {
  const names = new Set<string>();
  const binding = located.store.binding;
  for (const statement of programOf(scope).body) {
    if (statement.type === "ExportDefaultDeclaration") {
      const declaration = unwrapExpression(statement.declaration, TYPE_AND_PARENS);
      if (
        declaration === call ||
        (binding && declaration.type === "Identifier" && declaration.name === binding.name)
      )
        names.add("default");
    }
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type" || !binding)
      continue;
    const declaration = statement.declaration;
    if (declaration?.type === "VariableDeclaration")
      for (const declarator of declaration.declarations)
        if (declarator.id.start === binding.start) names.add(binding.name);
    if (statement.source) continue;
    for (const specifier of statement.specifiers)
      if (specifier.exportKind !== "type" && moduleExportName(specifier.local) === binding.name)
        names.add(moduleExportName(specifier.exported));
  }
  return [...names];
}

/**
 * Calls to project stores in the run's source files, resolved to their definitions the same way
 * setup-store cycles resolve them, with where each call runs.
 */
export async function findStoreCalls(
  ctx: RuleContext,
  collection: StoreCollection,
): Promise<StoreCall[]> {
  const names = new Set<string>();
  for (const store of collection.stores)
    for (const name of store.exportNames) if (name !== "default") names.add(name);
  for (const nuxt of [ctx.project.nuxt, ...(ctx.project.workspaceNuxt ?? []).map((i) => i.nuxt)])
    for (const [name, entry] of nuxt?.autoImports ?? []) if (!entry.type) names.add(name);
  const pattern = names.size ? new RegExp([...names].map(escapeRegExp).join("|")) : undefined;
  const { resolveUse, prepareUse } = storeResolver(
    ctx,
    collection.stores.map(({ located }) => located),
    undefined,
    true,
  );
  const calls: StoreCall[] = [];
  for (const file of await ctx.inventory.sourcePaths()) {
    if (/\.mdc?$/.test(file)) continue;
    const text = ctx.fs.readText(file);
    const cached = collection.scopes.get(file);
    if (!text || (!cached && !text.includes("import") && !pattern?.test(text))) continue;
    const source = cached ?? (await analyzeSource(file, text));
    if (!source) continue;
    const { scope } = source;
    const implicit = implicitImportsEnabled(ctx, file);
    const local = new Map<number, CollectedStore>();
    const setups = new Set<Node>();
    for (const store of collection.stores) {
      const { module, store: definition } = store.located;
      if (module.file !== file) continue;
      if (definition.binding) local.set(definition.binding.start, store);
      if (definition.setup) setups.add(definition.setup);
    }
    const parents = new WeakMap<Node, Node>();
    const contextOf = (node: Node) =>
      callContext(node, parents, source, setups, (fn) =>
        isComponentSetup(ctx, file, source, fn, parents),
      );
    const uses: Array<{ node: CallExpression; target: SetupStoreUseTarget }> = [];
    walk(scope, programOf(scope), (node, ancestors) => {
      const parent = ancestors.at(-1);
      if (parent) parents.set(node, parent);
      if (node.type !== "CallExpression") return;
      const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
      const target = useTarget(scope, callee, local, implicit ? names : undefined);
      if (target) uses.push({ node, target });
    });
    for (const { node, target } of uses) {
      await prepareUse(file, target);
      const resolved = resolveUse(file, target);
      const store = resolved && collection.byLocated.get(resolved.store);
      if (!store) continue;
      calls.push({
        file,
        text,
        source,
        call: node,
        store,
        byName: resolved.byName,
        context: contextOf(node),
        parents,
        contextOf,
      });
    }
  }
  return calls;
}

function useTarget(
  scope: ScriptScope,
  callee: Expression,
  local: Map<number, CollectedStore>,
  implicitNames: Set<string> | undefined,
): SetupStoreUseTarget | undefined {
  const member = callee.type === "MemberExpression";
  const identifier = member ? unwrapExpression(callee.object, TYPE_AND_PARENS) : callee;
  if (identifier.type !== "Identifier") return undefined;
  const reference = scope.references.get(identifier);
  if (!reference?.isValueReference) return undefined;
  const variable = reference.resolved;
  if (!variable) {
    if (member || !implicitNames?.has(identifier.name)) return undefined;
    return { kind: "auto-import", name: identifier.name };
  }
  if (variable.defs.length !== 1) return undefined;
  const definition = variable.defs[0];
  if (
    definition.type === "ImportBinding" &&
    definition.parent.type === "ImportDeclaration" &&
    definition.parent.importKind !== "type"
  ) {
    const binding = definition.node;
    let name: string | undefined;
    if (member && binding.type === "ImportNamespaceSpecifier") name = memberName(callee);
    else if (!member && binding.type === "ImportDefaultSpecifier") name = "default";
    else if (!member && binding.type === "ImportSpecifier" && binding.importKind !== "type")
      name = moduleExportName(binding.imported);
    if (name !== undefined)
      return { kind: "import", name, source: String(definition.parent.source.value) };
  }
  if (
    !member &&
    definition.type === "Variable" &&
    definition.parent.kind === "const" &&
    local.has(definition.name.range[0])
  )
    return { kind: "local", start: definition.name.range[0] };
  return undefined;
}

/** Where `node` runs: the innermost function or class around it decides. */
function callContext(
  node: Node,
  parents: WeakMap<Node, Node>,
  source: AnalyzedSource,
  setups: Set<Node>,
  componentSetup: (fn: Node) => boolean,
): CallContext {
  for (let parent = parents.get(node); parent; parent = parents.get(parent)) {
    if (!DEFERRED.has(parent.type) && parent.type !== "StaticBlock") continue;
    return setups.has(parent) || componentSetup(parent) ? "setup" : "other";
  }
  const offset = node.start;
  if (!source.script && !source.scriptSetup) return "module";
  if (within(offset, source.scriptSetup)) return "setup";
  return within(offset, source.script) ? "module" : "other";
}

function within(offset: number, range: [number, number] | undefined) {
  return range !== undefined && offset >= range[0] && offset < range[1];
}

function isComponentSetup(
  ctx: RuleContext,
  file: string,
  source: AnalyzedSource,
  fn: Node,
  parents: WeakMap<Node, Node>,
): boolean {
  if (!isFunctionExpression(fn)) return false;
  const walkedParent = (node: Node) => parents.get(node);
  const { expression, parent } = enclosing(fn, walkedParent);
  const isDefineComponent = (node: CallExpression) => {
    const nuxt = nuxtForFile(ctx, file);
    const binding = calleeBinding(
      unwrapExpression(node.callee, TYPE_AND_PARENS),
      source.scope,
      nuxt,
      implicitImportsEnabled(ctx, file),
    );
    return binding
      ? binding.from === "vue" && binding.name === "defineComponent"
      : Boolean(nuxt) && vueApiCall(ctx, file, source.scope, node) === "defineComponent";
  };
  if (parent?.type === "CallExpression")
    return parent.arguments[0] === expression && isDefineComponent(parent);
  if (parent?.type !== "Property" || parent.value !== expression || parent.kind !== "init")
    return false;
  if (ownPropertyName(parent) !== "setup") return false;
  const options = parents.get(parent);
  if (
    options?.type !== "ObjectExpression" ||
    readProperties(options).properties.get("setup") !== parent
  )
    return false;
  const owner = enclosing(options, walkedParent);
  if (owner.parent?.type === "CallExpression")
    return owner.parent.arguments[0] === owner.expression && isDefineComponent(owner.parent);
  return within(fn.start, source.script) && owner.parent?.type === "ExportDefaultDeclaration";
}

export function storeRange(ctx: RuleContext, file: string, text: string, node: Node) {
  return ctx.helpers.rangeFromOffsets(file, text, node.start, node.end);
}

// Not core/ast.ts `walk`: this one follows scope-manager's visitor keys, as scope analysis did,
// and passes the ancestor stack.
export function walk(
  scope: ScriptScope,
  node: Node,
  visit: (node: Node, ancestors: Node[]) => boolean | void,
  ancestors: Node[] = [],
) {
  if (visit(node, ancestors) === false) return;
  ancestors.push(node);
  for (const key of scope.visitorKeys[node.type] ?? []) {
    const value: unknown = Reflect.get(node, key);
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child)) walk(scope, child, visit, ancestors);
  }
  ancestors.pop();
}
