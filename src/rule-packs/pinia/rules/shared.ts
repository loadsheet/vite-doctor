import { relative, resolve } from "pathe";
import type { NuxtProjectInfo, RuleContext } from "../../../core/index.js";
import type { ArrowFunctionExpression, Function, Node, Program } from "oxc-parser";
import { parseScriptResult } from "../../../core/internal/script.js";
import {
  parseScriptScope,
  type ScopeReference,
  type ScopeVariable,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import { parseSfcFile, parseVueScriptsResult } from "../../../core/internal/sfc.js";
// oxlint-disable-next-line no-restricted-imports -- walks the project tree, so the Rules that call it declare cacheScope "none".
import { selectScanFiles } from "../../../core/internal/source-inventory.js";
import { getNodeVisitorKeys } from "../../../core/internal/visitor-keys.js";
import {
  isNode,
  memberName,
  type NodeOf,
  propertyKey,
  propertyName,
  unwrapExpression,
  TYPE_AND_PARENS,
  staticString,
} from "../../../core/ast.js";

/** A function a setup store or watcher may run: `function () {}` or `() => {}`. */
export type FunctionNode = Function | ArrowFunctionExpression;

export interface StoreDefinition {
  id: string;
  idStart: number;
  idEnd: number;
  binding?: { name: string; start: number; end: number };
  /** The setup function of a setup store; option stores have none. */
  setup?: FunctionNode;
}

/** A `useXStore()` call at the top level of a setup function, and its top-level reads. */
export interface SetupStoreUse {
  callee: { name: string; start: number; end: number };
  target: SetupStoreUseTarget;
  runtimes: number;
  reads: Array<{ start: number; end: number; runtimes: number }>;
}

const CLIENT = 1;

const SERVER = 2;

export const setupRuntimes = { client: CLIENT, server: SERVER } as const;

export type SetupStoreUseTarget =
  /** A store defined in the same file under `name`. */
  | { kind: "local"; start: number }
  /** `name` imported from `source`. */
  | { kind: "import"; name: string; source: string }
  /** No import or declaration, as with `@pinia/nuxt` or `unplugin-auto-import`. */
  | { kind: "auto-import"; name: string };

export interface StoreWithUses extends StoreDefinition {
  /** Empty for option stores. */
  uses: SetupStoreUse[];
}

export interface StoreModule {
  file: string;
  displayPath: string;
  text: string;
  program: Program | null;
}

export interface LocatedStore<S extends StoreDefinition = StoreDefinition> {
  store: S;
  module: StoreModule;
}

export function isFunctionExpression(node: Node | null | undefined): node is FunctionNode {
  return node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";
}

const UNKNOWN_OPTION = Symbol("unknown Vue watcher option");

const EARLY_STORE_PROPERTIES: ReadonlySet<string> = new Set([
  "$id",
  "$patch",
  "$reset",
  "$subscribe",
  "$onAction",
  "$dispose",
]);

// Code in these nodes runs later than the setup function body, or not at all.
const DEFERRED_SCOPES: ReadonlySet<string> = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
  "ClassDeclaration",
  "ClassExpression",
]);

export function findStoreDefinitions(program: Program | null, source: string): StoreDefinition[] {
  return analyzeStoreScript(program, source).definitions;
}

/**
 * Store definitions with the stores each setup function uses synchronously: `useXStore()` calls
 * outside nested functions, and the property reads, destructuring, and `storeToRefs()` calls on
 * their result that also run before the setup function returns.
 */
export function findStoreUses(
  program: Program | null,
  source: string,
  nuxt?: NuxtProjectInfo,
): StoreWithUses[] {
  const { definitions, references } = analyzeStoreScript(program, source);
  const local = new Set(definitions.flatMap((definition) => definition.binding?.start ?? []));
  return definitions.map((definition) => ({
    ...definition,
    uses: definition.setup ? setupUses(definition.setup, references, local, nuxt) : [],
  }));
}

/** Scanned script and SFC files that mention `defineStore`, parsed. */
export async function collectStoreModules(
  ctx: RuleContext,
  sourcePaths?: readonly string[],
  mentionsFactory: (file: string, text: string) => boolean = (_, text) =>
    text.includes("defineStore"),
): Promise<StoreModule[]> {
  const files =
    sourcePaths ??
    (await selectScanFiles(ctx.project.root, {}, {}, ctx.project))
      .filter((entry) => entry.sourceKind !== "module")
      .map((entry) => entry.path);
  const modules: StoreModule[] = [];
  for (const file of files) {
    if (/\.mdc?$/.test(file)) continue;
    const text = ctx.fs.readText(file);
    if (!text || !mentionsFactory(file, text)) continue;
    const program = file.endsWith(".vue")
      ? parseVueScriptsResult(file, (await parseSfcFile(file, text)).descriptor, text).ast
      : parseScriptResult(file, text).ast;
    modules.push({ file, displayPath: relative(ctx.project.root, file), text, program });
  }
  return modules;
}

export function expectedStoreName(id: string): string {
  const words = id
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  if (words.at(-1)?.toLowerCase() === "store") words.pop();
  if (words.length > 1 && words[0].toLowerCase() === "use") words.shift();
  return `use${words.map((word) => word[0].toUpperCase() + word.slice(1)).join("")}Store`;
}

export function isConventionalStoreName(name: string, id: string): boolean {
  return normalizeName(name) === normalizeName(expectedStoreName(id));
}

function normalizeName(name: string) {
  return name.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
}

function analyzeStoreScript(
  program: Program | null,
  source: string,
): { definitions: StoreDefinition[]; references: Map<number, ScopeReference> } {
  if (!program) return { definitions: [], references: new Map() };
  const references = scopeReferences(program, source);
  const definitions: StoreDefinition[] = [];
  walk(program, [], (node, ancestors) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    if (
      importedCallee(callee, references, "pinia") !== "defineStore" &&
      !(
        callee.type === "Identifier" &&
        callee.name === "defineStore" &&
        references.get(callee.start)?.resolved === null
      )
    )
      return;
    const definition = readStoreDefinition(node, ancestors);
    if (definition) definitions.push(definition);
  });
  return { definitions, references };
}

/** Scope references keyed by identifier offset, or none when the script cannot be analyzed. */
function scopeReferences(program: Program, source: string): Map<number, ScopeReference> {
  const references = new Map<number, ScopeReference>();
  // Preserve offsets while excluding SFC markup outside the parsed script statements.
  const script: string[] = source
    .split("")
    .map((char) => (/^[\n\r\u2028\u2029]$/.test(char) ? char : " "));
  for (const statement of program.body) {
    for (let offset = statement.start; offset < statement.end; offset++)
      script[offset] = source[offset];
  }
  try {
    const { scopeManager } = parseScriptScope(script.join(""), {
      dialect: containsJsx(program) ? "tsx" : "ts",
      sourceType: "module",
    });
    for (const scope of scopeManager.scopes) {
      for (const reference of scope.references)
        references.set(reference.identifier.range[0], reference);
    }
  } catch {
    // Without binding evidence, recovered or unsupported syntax cannot establish a Pinia call.
  }
  return references;
}

function containsJsx(root: Node): boolean {
  let found = false;
  walk(root, [], (node) => {
    if (node.type === "JSXElement" || node.type === "JSXFragment") found = true;
    return !found;
  });
  return found;
}

function importedCallee(
  node: Node,
  references: Map<number, ScopeReference>,
  source: string,
): string | undefined {
  const binding = calleeImport(node, references);
  return binding?.from === source ? binding.name : undefined;
}

function calleeImport(
  node: Node,
  references: Map<number, ScopeReference>,
  nuxt?: NuxtProjectInfo,
): { from: string; name: string } | undefined {
  return resolvedCalleeImport(node, (identifier) => references.get(identifier.start), nuxt);
}

export function resolvedCalleeImport(
  node: Node,
  referenceOf: (identifier: NodeOf<"Identifier">) => ScopeReference | undefined,
  nuxt?: NuxtProjectInfo,
): { from: string; name: string } | undefined {
  const callee = unwrapExpression(node, TYPE_AND_PARENS);
  const member = callee.type === "MemberExpression";
  const identifier = member ? unwrapExpression(callee.object, TYPE_AND_PARENS) : callee;
  if (identifier.type !== "Identifier") return undefined;
  const reference = referenceOf(identifier);
  if (!reference?.isValueReference) return undefined;
  if (!reference.resolved && !member && nuxt?.autoImportEnabled)
    return nuxtValueImport(nuxt, identifier.name);
  const definitions = reference.resolved?.defs;
  if (definitions?.length !== 1) return undefined;
  const definition = definitions[0];
  if (
    definition.type !== "ImportBinding" ||
    definition.parent.type !== "ImportDeclaration" ||
    definition.parent.importKind === "type"
  )
    return undefined;
  const binding = definition.node;
  const name =
    member && binding.type === "ImportNamespaceSpecifier"
      ? memberName(callee, TYPE_AND_PARENS)
      : !member && binding.type === "ImportSpecifier" && binding.importKind !== "type"
        ? moduleExportName(binding.imported)
        : undefined;
  if (name === undefined) return undefined;
  const from = String(definition.parent.source.value);
  return from === "#imports" ? nuxtValueImport(nuxt, name) : { from, name };
}

export function nuxtValueImport(nuxt: NuxtProjectInfo | undefined, name: string) {
  const entry = nuxt?.autoImportsAuthoritative ? nuxt.autoImports.get(name) : undefined;
  return entry && !entry.type ? entry : undefined;
}

function isRefHelper(node: Node, references: Map<number, ScopeReference>, nuxt?: NuxtProjectInfo) {
  const binding = calleeImport(node, references, nuxt);
  if (!binding) return false;
  const from = binding.from.replaceAll("\\", "/");
  return (
    (binding.name === "toRefs" && from === "vue") ||
    (binding.name === "storeToRefs" && isPiniaSource(from))
  );
}

export function isPiniaSource(source: string): boolean {
  return (
    source === "pinia" ||
    /^(?:.*\/node_modules\/|node_modules\/)?@pinia\/nuxt\/dist\/runtime\/composables(?:\.[cm]?js)?$/.test(
      source.replaceAll("\\", "/"),
    )
  );
}

function setupUses(
  setup: FunctionNode,
  references: Map<number, ScopeReference>,
  localStores: Set<number>,
  nuxt?: NuxtProjectInfo,
): SetupStoreUse[] {
  const uses: SetupStoreUse[] = [];
  const bindings = new Map<unknown, SetupStoreUse>();
  const identifiers: Array<{ node: Node; ancestors: Node[] }> = [];
  walkSynchronous(setup.body, references, (node, ancestors) => {
    if (node.type === "Identifier") identifiers.push({ node, ancestors: [...ancestors] });
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    if (callee.type !== "Identifier") return;
    const target = storeUseTarget(references.get(callee.start), callee.name, localStores);
    if (!target) return;
    const runtimes = executionRuntimes(node, ancestors);
    if (!runtimes) return;
    const use: SetupStoreUse = {
      callee: { name: callee.name, start: callee.start, end: callee.end },
      target,
      runtimes,
      reads: [],
    };
    uses.push(use);
    const { expression, parent } = enclosing(node, stackParent(ancestors));
    const read = readOf(expression, parent, ancestors, references, nuxt);
    if (read) use.reads.push({ ...read, runtimes });
    if (
      parent?.type === "VariableDeclarator" &&
      parent.init === expression &&
      parent.id.type === "Identifier"
    ) {
      const variable = references.get(parent.id.start)?.resolved;
      if (variable) bindings.set(variable, use);
    }
  });
  for (const { node, ancestors } of identifiers) {
    const reference = references.get(node.start);
    const use = reference?.isValueReference && bindings.get(reference.resolved);
    if (!use || reference.init) continue;
    const { expression, parent } = enclosing(node, stackParent(ancestors));
    const read = readOf(expression, parent, ancestors, references, nuxt);
    const runtimes = use.runtimes & executionRuntimes(node, ancestors);
    if (read && runtimes) use.reads.push({ ...read, runtimes });
  }
  for (const use of uses) use.reads.sort((a, b) => a.start - b.start);
  return uses;
}

function storeUseTarget(
  reference: ScopeReference | undefined,
  name: string,
  localStores: Set<number>,
): SetupStoreUseTarget | undefined {
  if (!reference?.isValueReference) return undefined;
  const variable = reference.resolved;
  if (!variable) return { kind: "auto-import", name };
  if (variable.defs.length !== 1) return undefined;
  const definition = variable.defs[0];
  if (
    definition.type === "ImportBinding" &&
    definition.parent.type === "ImportDeclaration" &&
    definition.parent.importKind !== "type" &&
    definition.node.type === "ImportSpecifier" &&
    definition.node.importKind !== "type"
  )
    return {
      kind: "import",
      name: moduleExportName(definition.node.imported),
      source: String(definition.parent.source.value),
    };
  if (definition.type === "Variable" && localStores.has(definition.name.range[0]))
    return { kind: "local", start: definition.name.range[0] };
  return undefined;
}

/**
 * The location of a read of `expression`, a store, that runs where it appears: a property access
 * other than Pinia's `$` APIs, which exist before setup finishes, destructuring, a spread, or
 * `storeToRefs()` and `toRefs()`.
 */
function readOf(
  expression: Node,
  parent: Node | undefined,
  ancestors: Node[],
  references: Map<number, ScopeReference>,
  nuxt?: NuxtProjectInfo,
): { start: number; end: number } | undefined {
  if (!parent) return undefined;
  if (parent.type === "MemberExpression" && parent.object === expression) {
    const name = memberName(parent, TYPE_AND_PARENS);
    if (name === undefined || EARLY_STORE_PROPERTIES.has(name)) return undefined;
    const outer = enclosing(parent, stackParent(ancestors));
    if (
      (outer.parent?.type === "AssignmentExpression" && outer.parent.left === outer.expression) ||
      outer.parent?.type === "UpdateExpression" ||
      (outer.parent?.type === "UnaryExpression" && outer.parent.operator === "delete")
    )
      return undefined;
    return { start: parent.start, end: parent.end };
  }
  if (
    (parent.type === "VariableDeclarator" &&
      parent.init === expression &&
      parent.id.type === "ObjectPattern") ||
    (parent.type === "AssignmentExpression" &&
      parent.right === expression &&
      parent.left.type === "ObjectPattern")
  )
    return { start: parent.start, end: parent.end };
  if (parent.type === "SpreadElement") return { start: parent.start, end: parent.end };
  if (
    parent.type === "CallExpression" &&
    parent.arguments.at(0) === expression &&
    isRefHelper(parent.callee, references, nuxt)
  )
    return { start: parent.start, end: parent.end };
  return undefined;
}

/** The outermost transparent wrapper around `node` and the node that contains it. */
export function enclosing(
  node: Node,
  parentOf: (node: Node) => Node | undefined,
): { expression: Node; parent: Node | undefined } {
  let expression = node;
  let parent = parentOf(node);
  while (parent && isTypeOrParens(parent)) {
    expression = parent;
    parent = parentOf(parent);
  }
  return { expression, parent };
}

/** Parent lookup in an ancestor stack whose last entry is the parent of the visited node. */
function stackParent(ancestors: readonly Node[]) {
  return (node: Node): Node | undefined => {
    const index = ancestors.lastIndexOf(node);
    return index < 0 ? ancestors.at(-1) : ancestors[index - 1];
  };
}

function isTypeOrParens(node: Node): boolean {
  const wrappers: ReadonlySet<string> = TYPE_AND_PARENS;
  return wrappers.has(node.type);
}

export function readStoreDefinition(
  call: NodeOf<"CallExpression">,
  ancestors: readonly Node[],
): StoreDefinition | undefined {
  const id = readStoreId(call);
  return id && { ...id, binding: readBinding(call, ancestors), setup: readSetup(call) };
}

export function readStoreId(
  call: NodeOf<"CallExpression">,
): Omit<StoreDefinition, "binding" | "setup"> | undefined {
  const firstNode = unwrapExpression(call.arguments.at(0), TYPE_AND_PARENS);
  if (firstNode?.type === "ObjectExpression") {
    const property = firstNode.properties.find(
      (item) => item.type === "Property" && !item.computed && propertyName(item) === "id",
    );
    const value = property?.type === "Property" ? property.value : undefined;
    const id = staticString(value, TYPE_AND_PARENS);
    if (id === undefined || !value) return undefined;
    return { id, idStart: value.start, idEnd: value.end };
  }
  const id = staticString(firstNode, TYPE_AND_PARENS);
  if (id === undefined || !firstNode) return undefined;
  return { id, idStart: firstNode.start, idEnd: firstNode.end };
}

function readSetup(call: NodeOf<"CallExpression">): FunctionNode | undefined {
  if (unwrapExpression(call.arguments.at(0), TYPE_AND_PARENS)?.type === "ObjectExpression")
    return undefined;
  const setup = unwrapExpression(call.arguments.at(1), TYPE_AND_PARENS);
  return isFunctionExpression(setup) ? setup : undefined;
}

/** The variables a declarator, function or import declares. */
export function declaredVariables(scope: ScriptScope, node: Node): ScopeVariable[] {
  // Boundary: scope-manager types its input as TS-ESTree; it analyzed these oxc nodes.
  return scope.scopeManager.getDeclaredVariables(node as never);
}

/** The name an import or export specifier spells: `a` in `{ a }` and in `{ "a" as b }`. */
export function moduleExportName(
  node: { type: "Identifier"; name: string } | { type: "Literal"; value: string },
): string {
  return node.type === "Literal" ? node.value : node.name;
}

function readBinding(
  call: NodeOf<"CallExpression">,
  ancestors: readonly Node[],
): StoreDefinition["binding"] {
  const { expression, parent } = enclosing(call, stackParent(ancestors));
  if (
    parent?.type !== "VariableDeclarator" ||
    parent.init !== expression ||
    parent.id.type !== "Identifier"
  )
    return undefined;
  return { name: parent.id.name, start: parent.id.start, end: parent.id.end };
}

/** Walks the code that runs when `body` runs, skipping nested functions and classes. */
function walkSynchronous(
  body: Node | null,
  references: Map<number, ScopeReference>,
  visit: (node: Node, ancestors: Node[]) => void,
) {
  if (!body) return;
  walk(body, [], (node, ancestors) => {
    visit(node, ancestors);
    return (
      !DEFERRED_SCOPES.has(node.type) ||
      (isFunctionExpression(node) && eagerlyInvoked(node, ancestors, references))
    );
  });
}

function eagerlyInvoked(
  node: FunctionNode,
  ancestors: Node[],
  references: Map<number, ScopeReference>,
) {
  const { expression, parent } = enclosing(node, stackParent(ancestors));
  const call = parent?.type === "ArrayExpression" ? ancestors.at(-2) : parent;
  if (call?.type !== "CallExpression" || node.async || node.generator) return false;
  if (call.callee === expression) return true;
  const api = importedCallee(call.callee, references, "vue");
  const [source, callback, options] = call.arguments;
  if (api === "watch") {
    if (source === expression || source === parent) return true;
    return callback === expression && optionValue(options, "immediate") === true;
  }
  if (source !== expression) return false;
  const flush = optionValue(callback, "flush");
  return (
    api === "watchSyncEffect" ||
    (api === "watchEffect" && (flush === undefined || flush === "pre" || flush === "sync"))
  );
}

function optionValue(options: Node | undefined, name: string): unknown {
  if (!options) return undefined;
  const object = unwrapExpression(options, TYPE_AND_PARENS);
  if (object.type !== "ObjectExpression") return UNKNOWN_OPTION;
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index];
    if (property.type !== "Property" || property.computed) return UNKNOWN_OPTION;
    if (propertyKey(property.key, false) !== name) continue;
    const value = unwrapExpression(property.value, TYPE_AND_PARENS);
    return value.type === "Literal" ? value.value : UNKNOWN_OPTION;
  }
  return undefined;
}

function executionRuntimes(node: Node, ancestors: Node[]): number {
  let runtimes = CLIENT | SERVER;
  let child = node;
  for (let index = ancestors.length - 1; index >= 0; index--) {
    const parent = ancestors[index];
    if (
      (parent.type === "IfStatement" || parent.type === "ConditionalExpression") &&
      child !== parent.test
    )
      runtimes &= conditionRuntimes(parent.test, child === parent.consequent);
    if (parent.type === "LogicalExpression" && child === parent.right)
      runtimes &=
        parent.operator === "??" ? 0 : conditionRuntimes(parent.left, parent.operator === "&&");
    child = parent;
  }
  return runtimes;
}

function conditionRuntimes(node: Node, truthy: boolean): number {
  const test = unwrapExpression(node, TYPE_AND_PARENS);
  if (test.type === "UnaryExpression" && test.operator === "!")
    return conditionRuntimes(test.argument, !truthy);
  if (test.type === "Literal" && typeof test.value === "boolean")
    return test.value === truthy ? CLIENT | SERVER : 0;
  if (test.type === "LogicalExpression" && test.operator !== "??") {
    const left = conditionRuntimes(test.left, truthy);
    const right = conditionRuntimes(test.right, truthy);
    return (test.operator === "&&") === truthy ? left & right : left | right;
  }
  if (test.type !== "MemberExpression" || memberName(test, TYPE_AND_PARENS) !== "SSR") return 0;
  const object = unwrapExpression(test.object, TYPE_AND_PARENS);
  if (
    object.type === "MemberExpression" &&
    memberName(object, TYPE_AND_PARENS) === "env" &&
    object.object.type === "MetaProperty" &&
    object.object.meta.name === "import" &&
    object.object.property.name === "meta"
  )
    return truthy ? SERVER : CLIENT;
  return 0;
}

// Not core/ast.ts `walk`: this one passes the whole ancestor stack and visits children in
// visitor-key order rather than source order.
function walk(
  node: Node,
  ancestors: Node[],
  visit: (node: Node, ancestors: Node[]) => boolean | void,
) {
  if (visit(node, ancestors) === false) return;
  ancestors.push(node);
  for (const key of getNodeVisitorKeys(node)) {
    const value: unknown = Reflect.get(node, key);
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) walk(child, ancestors, visit);
    } else if (isNode(value)) walk(value, ancestors, visit);
  }
  ancestors.pop();
}

/** Whether Nuxt's app auto-import transform covers `file`; Nitro scans server code itself. */
export function isTransformedAppFile(
  file: string,
  relativePath: string,
  nuxt: NuxtProjectInfo,
): boolean {
  if (/(^|\/)server\//.test(relativePath)) return false;
  const transform = nuxt.manifest?.isCurrent ? nuxt.manifest.autoImportTransform : undefined;
  if (!transform) return true;
  if (transform.include.some((pattern) => matchesPattern(file, pattern))) return true;
  return !transform.exclude.some((pattern) => matchesPattern(file, pattern));
}

function matchesPattern(file: string, pattern: { source: string; flags: string }): boolean {
  try {
    return new RegExp(pattern.source, pattern.flags).test(file);
  } catch {
    return false;
  }
}

export function nuxtForFile(ctx: RuleContext, file: string) {
  return nuxtForPackage(ctx, packageRoot(ctx, file));
}

export function nuxtForPackage(ctx: RuleContext, ownPackage: string) {
  return (
    ctx.project.workspaceNuxt?.find((item) => resolve(ctx.project.root, item.root) === ownPackage)
      ?.nuxt ?? ctx.project.nuxt
  );
}

export function packageRoot(ctx: RuleContext, file: string): string {
  const roots = (ctx.project.workspacePackages ?? [])
    .map((item) => resolve(ctx.project.root, item.root))
    .filter((root) => file.startsWith(`${root}/`))
    .sort((left, right) => right.length - left.length);
  return roots[0] ?? ctx.project.root;
}
