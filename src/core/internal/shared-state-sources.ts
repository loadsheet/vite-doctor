import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { ModuleExportName } from "oxc-parser";
import type { RuleContext } from "../primitives.js";
import {
  declaredVariables,
  isNode,
  scopeNode,
  TYPE_AND_PARENS,
  unwrapExpression,
  type Node,
  type NodeOf,
} from "../ast.js";
import { analyzeScript, type ScopeVariable, type ScriptScope } from "./script-scope.js";
import { createVueScriptForParsing, parseSfcFile } from "./sfc.js";

/** The module Nuxt serves auto-imports from. */
export const NUXT_IMPORTS = "#imports";
const SCRIPT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** A file read for write analysis: plain scripts have one scope, SFCs up to two. */
export interface LoadedSource {
  file: string;
  text: string;
  script?: ScriptScope;
  setup?: ScriptScope;
  descriptor?: SFCDescriptor;
}

export async function loadSource(
  ctx: RuleContext,
  file: string,
): Promise<LoadedSource | undefined> {
  const text = ctx.fs.readText(file);
  if (text === undefined) return undefined;
  if (file.endsWith(".vue")) {
    const { descriptor } = await parseSfcFile(file, text);
    const parseBlock = (block: SFCDescriptor["script"]) => {
      if (!block || block.src) return undefined;
      const script = createVueScriptForParsing({ script: block }, text);
      return (
        analyzeScript(script.text, script.lang === "jsx" || script.lang === "tsx" ? "tsx" : "ts") ??
        undefined
      );
    };
    return {
      file,
      text,
      script: parseBlock(descriptor.script),
      setup: parseBlock(descriptor.scriptSetup),
      descriptor,
    };
  }
  if (!SCRIPT_RE.test(file)) return undefined;
  const scope = analyzeScript(text, /\.[jt]sx$/.test(file) ? "tsx" : "ts");
  return scope ? { file, text, script: scope } : undefined;
}

/** Whether `source` reaches `name` with no import or declaration, or imports it from `#imports`. */
export function usesAutoImport(
  source: LoadedSource,
  name: string,
  kind: "implicit" | "explicit",
): boolean {
  return [source.script, source.setup].some((scope) => {
    if (!scope) return false;
    if (kind === "implicit") return !unresolvedIds(scope, name).next().done;
    return scope.ast.body.some(
      (statement) =>
        statement.type === "ImportDeclaration" &&
        statement.importKind !== "type" &&
        statement.source.value === NUXT_IMPORTS &&
        statement.specifiers.some(
          (specifier) =>
            specifier.type === "ImportNamespaceSpecifier" ||
            (specifier.type === "ImportSpecifier" &&
              specifier.importKind !== "type" &&
              exportedName(specifier.imported) === name),
        ),
    );
  });
}

/** The identifiers in `scope` that name no declaration and are read as values. */
export function* unresolvedIds(scope: ScriptScope, name: string): Generator<Node> {
  for (const reference of scope.scopeManager.globalScope?.through ?? [])
    if (reference.isValueReference && reference.identifier.name === name)
      yield scopeNode(reference.identifier);
}

export function isModuleVariable(variable: ScopeVariable): boolean {
  return variable.scope.type === "module" || variable.scope.type === "global";
}

/** The names of the module-level value bindings in `scope`, imports of types excluded. */
export function moduleValueNames(scope: ScriptScope | undefined): Set<string> {
  const names = new Set<string>();
  for (const lexical of scope?.scopeManager.scopes ?? [])
    for (const variable of lexical.variables)
      if (
        isModuleVariable(variable) &&
        variable.isValueVariable &&
        variable.defs.some(
          (definition) =>
            definition.type !== "ImportBinding" ||
            (!isTypeOnlyImport(scopeNode(definition.parent)) &&
              !isTypeOnlyImport(scopeNode(definition.node))),
        )
      )
        names.add(variable.name);
  return names;
}

function isTypeOnlyImport(node: Node | undefined): boolean {
  return !!node && "importKind" in node && node.importKind === "type";
}

/** The names `scope` exports itself, so that an `export *` does not forward them. */
function explicitExports(scope: ScriptScope): Set<string> {
  const names = new Set<string>();
  for (const statement of scope.ast.body) {
    if (statement.type === "ExportDefaultDeclaration") names.add("default");
    if (
      statement.type === "ExportAllDeclaration" &&
      statement.exportKind !== "type" &&
      statement.exported
    )
      names.add(exportedName(statement.exported));
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    for (const specifier of statement.specifiers)
      if (specifier.exportKind !== "type") names.add(exportedName(specifier.exported));
    const { declaration } = statement;
    if (!declaration) continue;
    for (const node of declaration.type === "VariableDeclaration"
      ? declaration.declarations
      : [declaration])
      for (const variable of declaredVariables(scope, node)) names.add(variable.name);
    if ("id" in declaration && declaration.id?.type === "Identifier")
      names.add(declaration.id.name);
  }
  return names;
}

/** An `export * from "..."` without a name. */
function isStarExport(node: Node): boolean {
  return node.type === "ExportAllDeclaration" && node.exportKind !== "type" && !node.exported;
}

/** The name an import or export specifier spells, for `"a"` as well as `a`. */
export function exportedName(node: ModuleExportName): string {
  return node.type === "Identifier" ? node.name : node.value;
}

/** How a reference reaches the state: through a namespace member, a call, or both. */
export interface Entry {
  slot?: ExportSlot;
  namespace?: boolean;
  call: boolean;
}

export interface ExportSlot {
  file: string;
  name: string;
  origins: Array<{ slot: ExportSlot; namespace: boolean }>;
}

// TYPE_AND_PARENS holds the wrapper types of `Node["type"]`; widened so that `has` takes any node.
const TRANSPARENT_TYPES: ReadonlySet<string> = TYPE_AND_PARENS;

export function isTypeOrParenWrapper(node: Node): boolean {
  return TRANSPARENT_TYPES.has(node.type);
}

/** The parent of a script node, or `undefined` for the program. */
export type ParentLookup = (node: Node | null | undefined) => Node | undefined;

const parentIndexes = new WeakMap<ScriptScope, ParentLookup>();

export function parentIndex(scope: ScriptScope): ParentLookup {
  let index = parentIndexes.get(scope);
  if (index) return index;
  const parents = new WeakMap<Node, Node>();
  const keys = scope.visitorKeys;
  const stack: Node[] = [scope.ast];
  for (let node = stack.pop(); node; node = stack.pop()) {
    for (const key of keys[node.type] ?? []) {
      const value: unknown = Reflect.get(node, key);
      for (const child of Array.isArray(value) ? value : [value]) {
        if (!isNode(child)) continue;
        parents.set(child, node);
        stack.push(child);
      }
    }
  }
  index = (node) => (node ? parents.get(node) : undefined);
  parentIndexes.set(scope, index);
  return index;
}

export interface ImportedRoot {
  variable: ScopeVariable;
  scope: ScriptScope;
  entry: Entry;
}

export function scanImports(
  source: LoadedSource,
  specifiers: ReadonlySet<string>,
  slot: ExportSlot,
  call: boolean,
  forward: (name: string, namespace: boolean) => void,
): ImportedRoot[] {
  const imported: ImportedRoot[] = [];
  const { script, setup } = source;
  const scanForwarding = (id: Node, parents: ParentLookup, namespace: boolean) => {
    const parent = parents(id);
    if (
      parent?.type === "ExportSpecifier" &&
      parent.local === id &&
      parent.exportKind !== "type" &&
      !isTypeExport(parents(parent))
    )
      forward(exportedName(parent.exported), namespace);
    let outer = parent;
    while (outer && isTypeOrParenWrapper(outer)) outer = parents(outer);
    if (
      outer?.type === "ExportDefaultDeclaration" &&
      unwrapExpression(outer.declaration, TYPE_AND_PARENS) === id
    )
      forward("default", namespace);
  };
  for (const scope of [script, setup]) {
    if (!scope) continue;
    const parents = parentIndex(scope);
    const explicit = explicitExports(scope);
    const stars = scope.ast.body.filter(isStarExport);
    for (const statement of scope.ast.body) {
      if (statement.type === "ImportDeclaration") {
        if (statement.importKind === "type" || !specifiers.has(statement.source.value)) continue;
        for (const specifier of statement.specifiers) {
          if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
          const namespace = specifier.type === "ImportNamespaceSpecifier";
          if (
            specifier.type !== "ImportNamespaceSpecifier" &&
            importedName(specifier) !== slot.name
          )
            continue;
          for (const variable of declaredVariables(scope, specifier)) {
            imported.push({ variable, scope, entry: { slot, namespace, call } });
            for (const reference of variable.references)
              scanForwarding(scopeNode(reference.identifier), parents, namespace);
            if (script && scope === setup)
              for (const id of unresolvedIds(script, variable.name))
                scanForwarding(id, parentIndex(script), namespace);
          }
        }
      } else if (statement.type === "ExportNamedDeclaration") {
        if (
          statement.exportKind === "type" ||
          statement.source === null ||
          !specifiers.has(statement.source.value)
        )
          continue;
        for (const specifier of statement.specifiers)
          if (specifier.exportKind !== "type" && exportedName(specifier.local) === slot.name)
            forward(exportedName(specifier.exported), false);
      } else if (statement.type === "ExportAllDeclaration") {
        if (statement.exportKind === "type" || !specifiers.has(statement.source.value)) continue;
        if (statement.exported) forward(exportedName(statement.exported), true);
        else if (stars.length === 1 && slot.name !== "default" && !explicit.has(slot.name))
          forward(slot.name, false);
      }
    }
  }
  return imported;
}

function isTypeExport(node: Node | undefined): boolean {
  return node?.type === "ExportNamedDeclaration" && node.exportKind === "type";
}

function importedName(specifier: NodeOf<"ImportSpecifier" | "ImportDefaultSpecifier">): string {
  return specifier.type === "ImportDefaultSpecifier" ? "default" : exportedName(specifier.imported);
}
