import { basename, dirname, isAbsolute, join, relative, resolve } from "pathe";
import type {
  AutoImportEntry,
  DoctorFramework,
  NuxtProjectInfo,
  RuleContext,
} from "../../../core/index.js";
import {
  hostImportResolvers,
  type HostImportResolver,
} from "../../../core/internal/host-imports.js";
import { parseScript } from "../../../core/internal/script.js";
import { parseScriptScope, type ScopeReference } from "../../../core/internal/script-scope.js";
import { parseSfcFile, parseVueScripts } from "../../../core/internal/sfc.js";
// oxlint-disable-next-line no-restricted-imports -- walks the project tree, so the Rules that call it declare cacheScope "none".
import { selectScanFiles } from "../../../core/internal/source-inventory.js";
import { getNodeVisitorKeys } from "../../../core/internal/visitor-keys.js";
import type { AnyNode } from "../../../core/rule-authoring.js";
import { unwrapExpression, TYPE_AND_PARENS, staticString } from "../../../core/ast.js";

export interface StoreDefinition {
  id: string;
  idStart: number;
  idEnd: number;
  binding?: { name: string; start: number; end: number };
  /** The setup function of a setup store; option stores have none. */
  setup?: AnyNode;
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
  program: AnyNode;
}

export interface LocatedStore<S extends StoreDefinition = StoreDefinition> {
  store: S;
  module: StoreModule;
}

interface ImportAlias {
  find: string | RegExp;
  replacement?: string;
}

/** Vite's import configuration for one environment, from Runtime Evidence. */
export interface EnvironmentResolution {
  root: string;
  runtime: number;
  extensions: string[];
  aliases?: ImportAlias[];
}

function readImportAliases(value: unknown): ImportAlias[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const aliases: ImportAlias[] = [];
  for (const alias of value) {
    const find = alias?.find;
    const replacement = typeof alias?.replacement === "string" ? alias.replacement : undefined;
    if (typeof find === "string") aliases.push({ find, replacement });
    else if (typeof find?.source === "string" && typeof find.flags === "string") {
      try {
        aliases.push({ find: new RegExp(find.source, find.flags), replacement });
      } catch {
        return undefined;
      }
    } else return undefined;
  }
  return aliases;
}

export function importResolutionEvidence(runtime: unknown): EnvironmentResolution[] {
  if (!runtime || typeof runtime !== "object" || !("importResolution" in runtime)) return [];
  const evidence = runtime.importResolution;
  if (!evidence || typeof evidence !== "object") return [];
  const { root, environments, aliases } = evidence as Record<string, unknown>;
  if (typeof root !== "string" || !environments || typeof environments !== "object") return [];
  const importAliases = readImportAliases(aliases);
  return Object.values(environments).flatMap((environment) => {
    if (!environment || typeof environment !== "object") return [];
    const { consumer, extensions } = environment as Record<string, unknown>;
    if (consumer !== "client" && consumer !== "server") return [];
    if (!Array.isArray(extensions) || !extensions.every((ext) => typeof ext === "string"))
      return [];
    return [{ root, runtime: setupRuntimes[consumer], extensions, aliases: importAliases }];
  });
}

const VITE_EXTENSIONS = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"];
const NUXT_EXTENSIONS = [
  ".mjs",
  ".js",
  ".cjs",
  ".mts",
  ".ts",
  ".cts",
  ".tsx",
  ".jsx",
  ".vue",
  ".json",
];
const COMPANION_SUFFIX = /^\.(?:(?:test|spec)\.[cm]?[jt]sx?|d\.[cm]?ts)$/;

function configCompanionExtensions(ctx: RuleContext, root: string, nuxt?: NuxtProjectInfo) {
  const suffixes = new Set<string>();
  const roots = nuxt ? [root, ...nuxt.layers.map((layer) => resolve(root, layer.root))] : [root];
  for (const directory of new Set(roots)) {
    for (const name of nuxt ? ["nuxt", "vite"] : ["vite"]) {
      for (const extension of ["ts", "mts", "js", "mjs", "cts", "cjs"]) {
        const file = resolve(directory, `${name}.config.${extension}`);
        if (!ctx.fs.stat(file)?.isFile()) continue;
        const text = ctx.fs.readText(file);
        const body = text ? (parseScript(file, text)?.body as AnyNode[] | undefined) : undefined;
        const exported = body?.find((node) => node.type === "ExportDefaultDeclaration");
        let config = unwrapExpression(exported?.declaration, TYPE_AND_PARENS);
        if (
          config?.type === "CallExpression" &&
          config.callee?.type === "Identifier" &&
          config.callee.name === (name === "nuxt" ? "defineNuxtConfig" : "defineConfig")
        )
          config = unwrapExpression(config.arguments[0], TYPE_AND_PARENS);
        if (name === "nuxt" && configOption(config, "extends") !== undefined) return null;
        const vite = name === "nuxt" ? configOption(config, "vite") : config;
        if (vite === undefined && name === "nuxt") continue;
        if (configOption(vite, "environments") !== undefined) return null;
        const resolver = configOption(vite, "resolve");
        if (resolver === undefined) continue;
        const order = configOption(resolver, "extensions");
        if (order === undefined) continue;
        if (order?.type !== "ArrayExpression") return null;
        for (const item of order.elements) {
          const suffix = staticString(item, TYPE_AND_PARENS);
          if (suffix === undefined) return null;
          suffixes.add(suffix);
        }
      }
    }
  }
  return suffixes;
}

function configOption(node: AnyNode, name: string): AnyNode {
  const object = unwrapExpression(node, TYPE_AND_PARENS);
  if (object?.type !== "ObjectExpression") return null;
  for (const property of [...object.properties].reverse()) {
    if (property.type !== "Property") return null;
    const key =
      !property.computed && property.key?.type === "Identifier"
        ? property.key.name
        : staticString(property.key, TYPE_AND_PARENS);
    if (key === undefined) return null;
    if (key === name) return unwrapExpression(property.value, TYPE_AND_PARENS);
  }
  return undefined;
}

const TRANSPARENT_WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);

const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression"]);
const UNKNOWN_OPTION = Symbol("unknown Vue watcher option");
const EARLY_STORE_PROPERTIES = new Set([
  "$id",
  "$patch",
  "$reset",
  "$subscribe",
  "$onAction",
  "$dispose",
]);

// Code in these nodes runs later than the setup function body, or not at all.
const DEFERRED_SCOPES = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
  "ClassDeclaration",
  "ClassExpression",
]);

export function findStoreDefinitions(program: AnyNode, source: string): StoreDefinition[] {
  return analyzeStoreScript(program, source).definitions;
}

/**
 * Store definitions with the stores each setup function uses synchronously: `useXStore()` calls
 * outside nested functions, and the property reads, destructuring, and `storeToRefs()` calls on
 * their result that also run before the setup function returns.
 */
export function findStoreUses(
  program: AnyNode,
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
      ? parseVueScripts(file, (await parseSfcFile(file, text)).descriptor, text)
      : parseScript(file, text);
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
  if (words.length > 1 && words[0]!.toLowerCase() === "use") words.shift();
  return `use${words.map((word) => word[0]!.toUpperCase() + word.slice(1)).join("")}Store`;
}

export function isConventionalStoreName(name: string, id: string): boolean {
  return normalizeName(name) === normalizeName(expectedStoreName(id));
}

function normalizeName(name: string) {
  return name.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
}

function analyzeStoreScript(
  program: AnyNode,
  source: string,
): { definitions: StoreDefinition[]; references: Map<number, ScopeReference> } {
  if (program?.type !== "Program") return { definitions: [], references: new Map() };
  const references = scopeReferences(program, source);
  const definitions: StoreDefinition[] = [];
  walk(program, [], (node, ancestors) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    if (
      importedCallee(callee, references, "pinia") !== "defineStore" &&
      !(
        callee?.type === "Identifier" &&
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
function scopeReferences(program: AnyNode, source: string): Map<number, ScopeReference> {
  const references = new Map<number, ScopeReference>();
  // Preserve offsets while excluding SFC markup outside the parsed script statements.
  const script: string[] = source
    .split("")
    .map((char) => (/^[\n\r\u2028\u2029]$/.test(char) ? char : " "));
  for (const statement of program.body ?? []) {
    for (let offset = statement.start; offset < statement.end; offset++)
      script[offset] = source[offset]!;
  }
  let jsx = false;
  walk(program, [], (node) => {
    if (node.type === "JSXElement" || node.type === "JSXFragment") jsx = true;
  });
  try {
    const { scopeManager } = parseScriptScope(script.join(""), {
      dialect: jsx ? "tsx" : "ts",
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

function importedCallee(
  node: AnyNode,
  references: Map<number, ScopeReference>,
  source: string,
): string | undefined {
  const binding = calleeImport(node, references);
  return binding?.from === source ? binding.name : undefined;
}

function calleeImport(
  node: AnyNode,
  references: Map<number, ScopeReference>,
  nuxt?: NuxtProjectInfo,
): { from: string; name: string } | undefined {
  return resolvedCalleeImport(node, (identifier) => references.get(identifier.start), nuxt);
}

export function resolvedCalleeImport(
  node: AnyNode,
  referenceOf: (identifier: AnyNode) => ScopeReference | undefined,
  nuxt?: NuxtProjectInfo,
): { from: string; name: string } | undefined {
  const callee = unwrapExpression(node, TYPE_AND_PARENS);
  const member = callee?.type === "MemberExpression";
  const identifier = member ? unwrapExpression(callee.object, TYPE_AND_PARENS) : callee;
  if (identifier?.type !== "Identifier") return undefined;
  const reference = referenceOf(identifier);
  if (!reference?.isValueReference) return undefined;
  if (!reference.resolved && !member && nuxt?.autoImportEnabled)
    return nuxtValueImport(nuxt, identifier.name);
  const definitions = reference.resolved?.defs;
  if (definitions?.length !== 1) return undefined;
  const definition = definitions[0]!;
  if (
    definition.type !== "ImportBinding" ||
    definition.parent.type !== "ImportDeclaration" ||
    definition.parent.importKind === "type"
  )
    return undefined;
  const binding = definition.node;
  const name =
    member && binding.type === "ImportNamespaceSpecifier"
      ? memberName(callee)
      : !member && binding.type === "ImportSpecifier" && binding.importKind !== "type"
        ? importedName(binding)
        : undefined;
  if (name === undefined) return undefined;
  const from = String(definition.parent.source.value);
  return from === "#imports" ? nuxtValueImport(nuxt, name) : { from, name };
}

function nuxtValueImport(nuxt: NuxtProjectInfo | undefined, name: string) {
  const entry = nuxt?.autoImportsAuthoritative ? nuxt.autoImports.get(name) : undefined;
  return entry && !entry.type ? entry : undefined;
}

function isRefHelper(
  node: AnyNode,
  references: Map<number, ScopeReference>,
  nuxt?: NuxtProjectInfo,
) {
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
  setup: AnyNode,
  references: Map<number, ScopeReference>,
  localStores: Set<number>,
  nuxt?: NuxtProjectInfo,
): SetupStoreUse[] {
  const uses: SetupStoreUse[] = [];
  const bindings = new Map<unknown, SetupStoreUse>();
  const identifiers: Array<{ node: AnyNode; ancestors: AnyNode[] }> = [];
  walkSynchronous(setup.body, references, (node, ancestors) => {
    if (node.type === "Identifier") identifiers.push({ node, ancestors: [...ancestors] });
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    if (callee?.type !== "Identifier") return;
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
    const { expression, parent } = enclosing(node, ancestors);
    const read = readOf(expression, parent, ancestors, references, nuxt);
    if (read) use.reads.push({ ...read, runtimes });
    if (
      parent?.type === "VariableDeclarator" &&
      parent.init === expression &&
      parent.id?.type === "Identifier"
    ) {
      const variable = references.get(parent.id.start)?.resolved;
      if (variable) bindings.set(variable, use);
    }
  });
  for (const { node, ancestors } of identifiers) {
    const reference = references.get(node.start);
    const use = reference?.isValueReference && bindings.get(reference.resolved);
    if (!use || reference.init) continue;
    const { expression, parent } = enclosing(node, ancestors);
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
  const definition = variable.defs[0]!;
  if (
    definition.type === "ImportBinding" &&
    definition.parent.type === "ImportDeclaration" &&
    definition.parent.importKind !== "type" &&
    definition.node.type === "ImportSpecifier" &&
    definition.node.importKind !== "type"
  )
    return {
      kind: "import",
      name: importedName(definition.node),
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
  expression: AnyNode,
  parent: AnyNode,
  ancestors: AnyNode[],
  references: Map<number, ScopeReference>,
  nuxt?: NuxtProjectInfo,
): { start: number; end: number } | undefined {
  if (!parent) return undefined;
  if (parent.type === "MemberExpression" && parent.object === expression) {
    const name = memberName(parent);
    if (name === undefined || EARLY_STORE_PROPERTIES.has(name)) return undefined;
    const outer = enclosing(parent, ancestors.slice(0, ancestors.lastIndexOf(parent)));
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
      parent.id?.type === "ObjectPattern") ||
    (parent.type === "AssignmentExpression" &&
      parent.right === expression &&
      parent.left?.type === "ObjectPattern")
  )
    return { start: parent.start, end: parent.end };
  if (parent.type === "SpreadElement") return { start: parent.start, end: parent.end };
  if (
    parent.type === "CallExpression" &&
    parent.arguments?.[0] === expression &&
    isRefHelper(parent.callee, references, nuxt)
  )
    return { start: parent.start, end: parent.end };
  return undefined;
}

/** The outermost transparent wrapper around `node` and the node that contains it. */
function enclosing(node: AnyNode, ancestors: AnyNode[]): { expression: AnyNode; parent: AnyNode } {
  let expression = node;
  let index = ancestors.length - 1;
  while (index >= 0 && TRANSPARENT_WRAPPERS.has(ancestors[index].type))
    expression = ancestors[index--];
  return { expression, parent: ancestors[index] };
}

export function readStoreDefinition(
  call: AnyNode,
  ancestors: AnyNode[],
): StoreDefinition | undefined {
  const id = readStoreId(call);
  return id && { ...id, binding: readBinding(call, ancestors), setup: readSetup(call) };
}

function readStoreId(call: AnyNode): Omit<StoreDefinition, "binding" | "setup"> | undefined {
  const first = call.arguments?.[0];
  const firstNode = unwrapExpression(first, TYPE_AND_PARENS);
  if (firstNode?.type === "ObjectExpression") {
    const property = firstNode.properties?.find(
      (item: AnyNode) =>
        item.type === "Property" &&
        !item.computed &&
        (item.key?.name === "id" || item.key?.value === "id"),
    );
    const id = staticString(property?.value, TYPE_AND_PARENS);
    if (id === undefined) return undefined;
    return { id, idStart: property.value.start, idEnd: property.value.end };
  }
  const id = staticString(firstNode, TYPE_AND_PARENS);
  if (id === undefined) return undefined;
  return { id, idStart: firstNode.start, idEnd: firstNode.end };
}

function readSetup(call: AnyNode): AnyNode | undefined {
  if (unwrapExpression(call.arguments?.[0], TYPE_AND_PARENS)?.type === "ObjectExpression")
    return undefined;
  const setup = unwrapExpression(call.arguments?.[1], TYPE_AND_PARENS);
  return FUNCTIONS.has(setup?.type) ? setup : undefined;
}

function importedName(specifier: AnyNode): string {
  return specifier.imported.type === "Identifier"
    ? specifier.imported.name
    : specifier.imported.value;
}

function memberName(node: AnyNode): string | undefined {
  return node.computed ? staticString(node.property, TYPE_AND_PARENS) : node.property?.name;
}

function readBinding(call: AnyNode, ancestors: AnyNode[]): StoreDefinition["binding"] {
  const { expression, parent } = enclosing(call, ancestors);
  if (
    parent?.type !== "VariableDeclarator" ||
    parent.init !== expression ||
    parent.id?.type !== "Identifier"
  )
    return undefined;
  return { name: parent.id.name, start: parent.id.start, end: parent.id.end };
}

/** Walks the code that runs when `body` runs, skipping nested functions and classes. */
function walkSynchronous(
  body: AnyNode,
  references: Map<number, ScopeReference>,
  visit: (node: AnyNode, ancestors: AnyNode[]) => void,
) {
  walk(body, [], (node, ancestors) => {
    visit(node, ancestors);
    return (
      !DEFERRED_SCOPES.has(node.type) ||
      (FUNCTIONS.has(node.type) && eagerlyInvoked(node, ancestors, references))
    );
  });
}

function eagerlyInvoked(
  node: AnyNode,
  ancestors: AnyNode[],
  references: Map<number, ScopeReference>,
) {
  const { expression, parent } = enclosing(node, ancestors);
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

function optionValue(options: AnyNode, name: string): unknown {
  if (!options) return undefined;
  const object = unwrapExpression(options, TYPE_AND_PARENS);
  if (object?.type !== "ObjectExpression") return UNKNOWN_OPTION;
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index];
    if (property.type !== "Property" || property.computed) return UNKNOWN_OPTION;
    if ((property.key.name ?? property.key.value) !== name) continue;
    const value = unwrapExpression(property.value, TYPE_AND_PARENS);
    return value?.type === "Literal" ? value.value : UNKNOWN_OPTION;
  }
  return undefined;
}

function executionRuntimes(node: AnyNode, ancestors: AnyNode[]): number {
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

function conditionRuntimes(node: AnyNode, truthy: boolean): number {
  const test = unwrapExpression(node, TYPE_AND_PARENS);
  if (test?.type === "UnaryExpression" && test.operator === "!")
    return conditionRuntimes(test.argument, !truthy);
  if (test?.type === "Literal" && typeof test.value === "boolean")
    return test.value === truthy ? CLIENT | SERVER : 0;
  if (test?.type === "LogicalExpression" && test.operator !== "??") {
    const left = conditionRuntimes(test.left, truthy);
    const right = conditionRuntimes(test.right, truthy);
    return (test.operator === "&&") === truthy ? left & right : left | right;
  }
  const object = unwrapExpression(test?.object, TYPE_AND_PARENS);
  if (
    test?.type === "MemberExpression" &&
    memberName(test) === "SSR" &&
    object?.type === "MemberExpression" &&
    memberName(object) === "env" &&
    object.object?.type === "MetaProperty" &&
    object.object.meta?.name === "import" &&
    object.object.property?.name === "meta"
  )
    return truthy ? SERVER : CLIENT;
  return 0;
}

function walk(
  node: AnyNode,
  ancestors: AnyNode[],
  visit: (node: AnyNode, ancestors: AnyNode[]) => boolean | void,
) {
  if (!node || typeof node !== "object" || typeof node.type !== "string") return;
  if (visit(node, ancestors) === false) return;
  ancestors.push(node);
  for (const key of getNodeVisitorKeys(node)) {
    const value = node[key];
    if (Array.isArray(value)) for (const child of value) walk(child, ancestors, visit);
    else walk(value, ancestors, visit);
  }
  ancestors.pop();
}

type Registrations = Array<[string, AutoImportEntry]>;
type NamesByStore<S extends StoreDefinition> = Map<LocatedStore<S>, string[]>;

/** What a store resolver keeps between calls: the stores by file and its caches. */
interface ResolverState<S extends StoreDefinition> {
  ctx: RuleContext;
  useHostImports: boolean;
  byFile: Map<string, LocatedStore<S>[]>;
  programs: Map<string, StoreModule["program"]>;
  companionExtensions: Map<string, Set<string> | null>;
  resolutions: EnvironmentResolution[];
  resolveImport: HostImportResolver | undefined;
  resolvedImports: Map<string, string | undefined>;
  frameworks: Map<string, DoctorFramework>;
  inventories: Map<NuxtProjectInfo, { shared: Registrations; relative: Registrations }>;
  packageIndexes: Map<string, NamesByStore<S>>;
  directoryIndexes: Map<string, NamesByStore<S>>;
}

/**
 * Resolves a `useXStore` reference in `file` to the store it calls: through imports, re-exports,
 * and Nuxt's auto-import registrations, or, with no import and no authoritative registrations, to
 * the only store exported under that name (`byName`), as `@pinia/nuxt` and `unplugin-auto-import`
 * would resolve it.
 */
export function storeResolver<S extends StoreDefinition>(
  ctx: RuleContext,
  stores: LocatedStore<S>[],
  host?: EnvironmentResolution,
  useHostImports = false,
) {
  const vite = ctx.project.runtimeEvidence?.vite;
  const state: ResolverState<S> = {
    ctx,
    useHostImports,
    byFile: new Map(),
    programs: new Map(),
    companionExtensions: new Map(),
    resolutions: host ? [host] : importResolutionEvidence(vite),
    resolveImport: vite && typeof vite === "object" ? hostImportResolvers.get(vite) : undefined,
    resolvedImports: new Map(),
    frameworks: new Map(
      ctx.project.workspacePackages?.map((item) => [
        resolve(ctx.project.root, item.root),
        item.framework,
      ]),
    ),
    inventories: new Map(),
    packageIndexes: new Map(),
    directoryIndexes: new Map(),
  };
  for (const store of stores) {
    const file = store.module.file;
    const local = state.byFile.get(file) ?? [];
    local.push(store);
    state.byFile.set(file, local);
    state.programs.set(file, store.module.program);
  }

  return {
    resolveUse: (file: string, target: SetupStoreUseTarget) => resolveUse(state, file, target),
    registeredNames: (file: string, store: LocatedStore<S>) => registeredNames(state, file, store),
    prepareUse: (from: string, target: SetupStoreUseTarget) => prepareUse(state, from, target),
  };
}

function isFile<S extends StoreDefinition>(state: ResolverState<S>, candidate: string) {
  return state.byFile.has(candidate) || state.ctx.fs.stat(candidate)?.isFile();
}

function extensionFile<S extends StoreDefinition>(
  state: ResolverState<S>,
  base: string,
  extensions: string[],
  resolved: boolean,
  own: string,
) {
  if (resolved)
    return extensions
      .map((extension) => `${base}${extension}`)
      .find((candidate) => isFile(state, candidate));
  const dir = dirname(base);
  const filename = basename(base);
  const prefix = `${filename}.`;
  const candidates = state.ctx.fs.readDir(dir)?.filter((entry) => {
    if (!entry.name.startsWith(prefix)) return false;
    const suffix = entry.name.slice(filename.length);
    if (!isFile(state, resolve(dir, entry.name))) return false;
    if (!COMPANION_SUFFIX.test(suffix)) return true;
    if (!state.companionExtensions.has(own))
      state.companionExtensions.set(
        own,
        configCompanionExtensions(state.ctx, own, nuxtForPackage(state.ctx, own)),
      );
    const configured = state.companionExtensions.get(own);
    return configured === null || configured?.has(suffix);
  });
  if (!candidates?.length) return undefined;
  if (candidates.length > 1) return null;
  const candidate = candidates[0]!.name;
  return extensions.includes(candidate.slice(filename.length)) ? resolve(dir, candidate) : null;
}

function fileForBase<S extends StoreDefinition>(
  state: ResolverState<S>,
  base: string,
  extensions: string[],
  resolved: boolean,
  own: string,
) {
  if (isFile(state, base)) return base;
  const ts = base.replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
  if (ts !== base && isFile(state, ts)) return ts;
  const file = extensionFile(state, base, extensions, resolved, own);
  if (file !== undefined) return file;
  const manifestPath = `${base}/package.json`;
  const index = extensionFile(state, `${base}/index`, extensions, resolved, own);
  if (!state.ctx.fs.exists(manifestPath)) return index;
  if (!index) return null;
  const manifest = state.ctx.fs.readJson(manifestPath);
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return null;
  if (
    ["exports", "browser", "main", "module", "jsnext:main", "jsnext"].some((key) =>
      Object.hasOwn(manifest, key),
    )
  )
    return null;

  function maySelectOtherEntry(entry: string) {
    const target = join(base, entry);
    if (state.ctx.fs.exists(target)) return target !== index;
    const ts = target.replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
    if (ts !== target && isFile(state, ts)) return ts !== index;
    const tsx = target.replace(/\.js$/, ".tsx");
    if (tsx !== target && isFile(state, tsx)) return tsx !== index;
    const candidate = extensionFile(state, target, extensions, resolved, own);
    return candidate !== undefined && candidate !== index;
  }

  const entries = ["index.js", "index.json", "index.node", ...Object.values(manifest)];
  if (entries.some((entry) => typeof entry === "string" && entry && maySelectOtherEntry(entry)))
    return null;
  return index;
}

function ordersFor<S extends StoreDefinition>(state: ResolverState<S>, file: string) {
  return state.resolutions.filter((environment) => {
    const path = relative(environment.root, file);
    return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
  });
}

function moduleFile<S extends StoreDefinition>(
  state: ResolverState<S>,
  from: string,
  source: string,
) {
  const orders = ordersFor(state, from);
  if (state.useHostImports && orders.length)
    return state.resolvedImports.get(JSON.stringify([from, source]));
  const own = packageRoot(state.ctx, from);
  const framework = state.frameworks.get(own) ?? state.ctx.project.framework;
  const defaults = framework === "nuxt" ? NUXT_EXTENSIONS : VITE_EXTENSIONS;
  const bare = source.split("?")[0]!;
  const guessedAlias = /^(?:~~?|@@?)\//.test(bare);
  if (orders.length && orders.every(({ aliases }) => aliases !== undefined)) {
    const files = orders.map(({ aliases, extensions }) => {
      const alias = aliases!.find(({ find }) => {
        if (typeof find === "string") return bare === find || bare.startsWith(`${find}/`);
        find.lastIndex = 0;
        return find.test(bare);
      });
      if (!alias) {
        if (guessedAlias) return undefined;
        const [base] = importBases(state.ctx, from, bare);
        return base && fileForBase(state, base, extensions, true, own);
      }
      if (alias.replacement === undefined) return undefined;
      if (typeof alias.find !== "string") alias.find.lastIndex = 0;
      const target = bare.replace(alias.find, alias.replacement);
      return isAbsolute(target)
        ? fileForBase(state, resolve(target), extensions, true, own)
        : undefined;
    });
    const [file] = files;
    return file && files.every((candidate) => candidate === file) ? file : undefined;
  }
  let match: string | undefined;
  for (const base of importBases(state.ctx, from, source)) {
    const files =
      orders.length && !guessedAlias
        ? orders.map(({ extensions }) => fileForBase(state, base, extensions, true, own))
        : [fileForBase(state, base, defaults, false, own)];
    const [file] = files;
    if (files.some((candidate) => candidate !== file)) return undefined;
    if (file === null || (file && match && file !== match)) return undefined;
    match ??= file;
  }
  return match;
}

function program<S extends StoreDefinition>(state: ResolverState<S>, file: string) {
  if (!state.programs.has(file)) {
    const text = state.ctx.fs.readText(file);
    state.programs.set(file, text && !file.endsWith(".vue") ? parseScript(file, text) : undefined);
  }
  return state.programs.get(file);
}

async function prepareUse<S extends StoreDefinition>(
  state: ResolverState<S>,
  from: string,
  target: SetupStoreUseTarget,
): Promise<void> {
  if (!state.resolveImport || target.kind === "local" || !ordersFor(state, from).length) return;
  const nuxt = nuxtForFile(state.ctx, from);
  const source =
    target.kind === "import" && target.source !== "#imports"
      ? target.source
      : nuxt?.autoImportsAuthoritative
        ? nuxtValueImport(nuxt, target.name)?.from
        : undefined;
  if (!source) return;
  const pending = [{ from, source }];
  while (pending.length) {
    const edge = pending.pop()!;
    const key = JSON.stringify([edge.from, edge.source]);
    if (state.resolvedImports.has(key)) continue;
    const id = await state.resolveImport(edge.source, edge.from).catch(() => undefined);
    const file = id && isAbsolute(id) && !/[?#\0]/.test(id) ? resolve(id) : undefined;
    state.resolvedImports.set(key, file);
    if (!file || !ordersFor(state, file).length || file.split("/").includes("node_modules"))
      continue;
    for (const statement of program(state, file)?.body ?? []) {
      if (
        (statement.type === "ExportNamedDeclaration" ||
          statement.type === "ExportAllDeclaration" ||
          statement.type === "ImportDeclaration") &&
        statement.exportKind !== "type" &&
        statement.importKind !== "type" &&
        typeof statement.source?.value === "string"
      ) {
        pending.push({ from: file, source: statement.source.value });
      }
    }
  }
}

function declarationStore<S extends StoreDefinition>(
  state: ResolverState<S>,
  file: string,
  declaration: StoreModule["program"],
  name: string,
) {
  const binding = declaration?.declarations?.find(
    (entry: StoreModule["program"]) => entry.id?.type === "Identifier" && entry.id.name === name,
  )?.id;
  return (
    binding &&
    state.byFile.get(file)?.find((candidate) => candidate.store.binding?.start === binding.start)
  );
}

function localExport<S extends StoreDefinition>(
  state: ResolverState<S>,

  file: string,
  body: AnyNode[],
  local: string,
  seen: Set<string>,
  immutable = false,
) {
  for (const statement of body) {
    const declaration = statement.declaration ?? statement;
    if (!immutable || declaration.kind === "const") {
      const store = declarationStore(state, file, declaration, local);
      if (store) return store;
    }
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const imported = statement.specifiers.find((entry: AnyNode) => entry.local.name === local);
    const name =
      imported?.type === "ImportDefaultSpecifier"
        ? "default"
        : imported?.type === "ImportSpecifier" && imported.importKind !== "type"
          ? exportName(imported.imported)
          : undefined;
    if (!name) continue;
    const target = moduleFile(state, file, statement.source.value);
    return (target && exported(state, target, name, seen)) || null;
  }
  return null;
}

// `null` means the export might exist but cannot be proven to be a store; `undefined` means absent.
function exported<S extends StoreDefinition>(
  state: ResolverState<S>,

  file: string,
  name: string,
  seen = new Set<string>(),
): LocatedStore<S> | null | undefined {
  const key = `${file}\0${name}`;
  if (seen.has(key)) return undefined;
  const body = program(state, file)?.body;
  if (!body) return null;
  const path = new Set(seen).add(key);
  for (const statement of body) {
    if (name === "default" && statement.type === "ExportDefaultDeclaration") {
      const declaration = unwrapExpression(statement.declaration, TYPE_AND_PARENS);
      if (declaration?.type === "Identifier")
        return localExport(state, file, body, declaration.name, path, true);
      const id = declaration?.type === "CallExpression" ? readStoreId(declaration) : undefined;
      return (
        (id && state.byFile.get(file)?.find((entry) => entry.store.idStart === id.idStart)) || null
      );
    }
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    const declaration = statement.declaration;
    if (declaration?.id?.name === name) return null;
    if (declaration?.type === "VariableDeclaration") {
      const store = declarationStore(state, file, declaration, name);
      if (store) return store;
      if (
        declaration.declarations.some((entry: StoreModule["program"]) => bindsName(entry.id, name))
      )
        return null;
    }
    for (const item of statement.specifiers ?? []) {
      if (item.exportKind === "type" || exportName(item.exported) !== name) continue;
      const local = exportName(item.local);
      if (!local) return null;
      if (statement.source) {
        const target = moduleFile(state, file, statement.source.value);
        return (target && exported(state, target, local, path)) || null;
      }
      return localExport(state, file, body, local, path);
    }
  }
  if (name === "default") return undefined;
  let match: LocatedStore<S> | undefined;
  for (const statement of body) {
    if (statement.type !== "ExportAllDeclaration" || statement.exportKind === "type") continue;
    if (statement.exported) {
      if (exportName(statement.exported) === name) return null;
      continue;
    }
    const target = moduleFile(state, file, statement.source.value);
    if (!target) return null;
    const store = exported(state, target, name, path);
    if (store === null || (store && match && match !== store)) return null;
    match ??= store;
  }
  return match;
}

function resolveUse<S extends StoreDefinition>(
  state: ResolverState<S>,

  file: string,
  target: SetupStoreUseTarget,
): { store: LocatedStore<S>; byName: boolean } | undefined {
  const ownPackage = packageRoot(state.ctx, file);
  const nuxt = nuxtForFile(state.ctx, file);
  if (target.kind === "local") {
    const store = state.byFile
      .get(file)
      ?.find((item) => item.store.binding?.start === target.start);
    return store && { store, byName: false };
  }
  if (target.kind === "import" && target.source !== "#imports") {
    const imported = moduleFile(state, file, target.source);
    const store = imported && exported(state, imported, target.name);
    return store ? { store, byName: false } : undefined;
  }
  if (target.kind === "auto-import" && nuxt?.autoImportEnabled === false) return undefined;
  if (nuxt?.autoImportsAuthoritative) {
    const registration = nuxtValueImport(nuxt, target.name);
    const store = registration && registeredStore(state, file, registration);
    return store ? { store, byName: false } : undefined;
  }
  if (target.kind === "import" || nuxt?.autoImports.has(target.name)) return undefined;
  const named = [
    ...new Set(
      [...state.byFile.keys()].flatMap(
        (candidate) => exported(state, candidate, target.name) ?? [],
      ),
    ),
  ];
  const samePackage = named.filter(
    (store) => packageRoot(state.ctx, store.module.file) === ownPackage,
  );
  const candidates = samePackage.length ? samePackage : named;
  return candidates.length === 1 ? { store: candidates[0]!, byName: true } : undefined;
}

function registeredStore<S extends StoreDefinition>(
  state: ResolverState<S>,
  file: string,
  registration: AutoImportEntry,
) {
  const imported = moduleFile(state, file, registration.from);
  return imported ? exported(state, imported, registration.name) : undefined;
}

function indexRegistrations<S extends StoreDefinition>(
  state: ResolverState<S>,
  file: string,
  entries: Registrations,
): NamesByStore<S> {
  const index: NamesByStore<S> = new Map();
  for (const [name, entry] of entries) {
    const store = registeredStore(state, file, entry);
    if (!store) continue;
    let names = index.get(store);
    if (!names) index.set(store, (names = []));
    names.push(name);
  }
  return index;
}

function registeredNames<S extends StoreDefinition>(
  state: ResolverState<S>,
  file: string,
  store: LocatedStore<S>,
): string[] | undefined {
  const ownPackage = packageRoot(state.ctx, file);
  const nuxt = nuxtForPackage(state.ctx, ownPackage);
  if (!nuxt?.autoImportsAuthoritative) return undefined;
  let inventory = state.inventories.get(nuxt);
  if (!inventory) {
    inventory = { shared: [], relative: [] };
    state.inventories.set(nuxt, inventory);
    for (const [name, entry] of nuxt.autoImports) {
      if (entry.type) continue;
      (isRelativeImport(entry.from) ? inventory.relative : inventory.shared).push([name, entry]);
    }
  }
  const packageKey = ordersFor(state, file).length ? `${ownPackage}\0resolved` : ownPackage;
  let shared = state.packageIndexes.get(packageKey);
  if (!shared)
    state.packageIndexes.set(
      packageKey,
      (shared = indexRegistrations(state, file, inventory.shared)),
    );
  const names = shared.get(store) ?? [];
  if (!inventory.relative.length) return names;
  const directory = dirname(file);
  let local = state.directoryIndexes.get(directory);
  if (!local)
    state.directoryIndexes.set(
      directory,
      (local = indexRegistrations(state, file, inventory.relative)),
    );
  return [...names, ...(local.get(store) ?? [])];
}

function exportName(node: StoreModule["program"]): string {
  return node?.name ?? node?.value;
}

function bindsName(pattern: StoreModule["program"], name: string): boolean {
  switch (pattern?.type) {
    case "Identifier":
      return pattern.name === name;
    case "RestElement":
      return bindsName(pattern.argument, name);
    case "AssignmentPattern":
      return bindsName(pattern.left, name);
    case "ArrayPattern":
      return pattern.elements.some((element: StoreModule["program"]) => bindsName(element, name));
    case "ObjectPattern":
      return pattern.properties.some((property: StoreModule["program"]) =>
        bindsName(property.value ?? property.argument, name),
      );
    default:
      return false;
  }
}

function isRelativeImport(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

function importBases(ctx: RuleContext, from: string, specifier: string): string[] {
  const bare = specifier.split("?")[0]!;
  const root = ctx.project.root;
  if (isAbsolute(bare)) return [bare];
  if (isRelativeImport(bare)) return [resolve(dirname(from), bare)];
  if (/^(?:~~|@@)\//.test(bare)) {
    const own = packageRoot(ctx, from);
    return [own, root].map((base) => resolve(base, bare.slice(3)));
  }
  if (/^[~@]\//.test(bare)) {
    const own = packageRoot(ctx, from);
    const appDir = nuxtForPackage(ctx, own)?.appDir;
    return [
      ...(appDir ? [appDir] : []),
      ...[own, root].flatMap((base) => [resolve(base, "app"), resolve(base, "src"), base]),
    ].map((base) => resolve(base, bare.slice(2)));
  }
  return [];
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

function nuxtForPackage(ctx: RuleContext, ownPackage: string) {
  return (
    ctx.project.workspaceNuxt?.find((item) => resolve(ctx.project.root, item.root) === ownPackage)
      ?.nuxt ?? ctx.project.nuxt
  );
}

function packageRoot(ctx: RuleContext, file: string): string {
  const roots = (ctx.project.workspacePackages ?? [])
    .map((item) => resolve(ctx.project.root, item.root))
    .filter((root) => file.startsWith(`${root}/`))
    .sort((left, right) => right.length - left.length);
  return roots[0] ?? ctx.project.root;
}
