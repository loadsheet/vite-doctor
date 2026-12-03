// Parsed project modules for the MCP Tool Inventory, and how identifiers resolve across them.
import { dirname, join, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { parseScript } from "../../../../core/internal/script.js";
import {
  parseScriptScope,
  type ScopeReference,
  type ScopeVariable,
  type ScriptScope,
} from "../../../../core/internal/script-scope.js";
import type {
  ArrowFunctionExpression,
  CallExpression,
  Expression,
  Function as OxcFunction,
  ObjectExpression,
  ObjectProperty,
  Program,
} from "oxc-parser";
import {
  isNode,
  isNodeOf,
  type Node,
  type NodeOf,
  propertyName,
  walk,
} from "../../../../core/ast.js";
import type { McpLibrary } from "../shared.js";

export const SCRIPT_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
export const AUTO_IMPORT_UTIL = /(?:^|\/)(?:server|shared)\/utils\//;

export interface ParsedModule {
  file: string;
  displayPath: string;
  text: string;
  program: Program;
  scope: ScriptScope | null;
  /** Value references keyed by identifier offset in the source AST. */
  references: Map<number, ScopeReference>;
  /** Readable `const` initializers keyed by their binding identifier offset. */
  constants: Map<number, Expression>;
  stableFunctions: Set<number>;
  /** Exported top-level `const` initializers and function declarations by exported name. */
  exportedConstants: Map<string, Expression | FunctionNode>;
}

/** A value Doctor read and the module whose source it is in. */
export interface ModuleNode {
  module: ParsedModule;
  node: Node;
}

export type FunctionNode = OxcFunction | ArrowFunctionExpression;
type ScopeDefinition = ScopeVariable["defs"][number];

export function isFunction(node: Node | null | undefined): node is FunctionNode {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

/**
 * A node of the scope AST as an oxc node. `parseScriptScope` builds that AST with oxc too, but
 * scope-manager types its nodes as typescript-eslint's, so this checks instead of casting.
 */
export function scopeNode(node: unknown): Node | undefined {
  return isNode(node) ? node : undefined;
}

export interface ProjectModules {
  root: string;
  byPath: Map<string, ParsedModule | null>;
  /** Exported constants in auto-imported `utils` directories, for unbound identifiers. */
  autoImported?: Map<string, ModuleNode[]>;
  toolkitJsonResultAutoImport?: boolean;
  scanned: Array<{ path: string; displayPath: string }>;
  ctx: RuleContext;
}

interface ImportedBinding {
  source: string;
  /** The exported name, or `*` for a namespace import and `default` for a default import. */
  imported: string;
  /** Imported by an `{ name }` specifier, so `imported` is the exported name. */
  named: boolean;
}

/** The runtime import an identifier resolves to in its module. */
export function importOf(module: ParsedModule, identifier: Node): ImportedBinding | undefined {
  const variable = module.references.get(identifier.start)?.resolved;
  for (const definition of variable?.defs ?? []) {
    const binding = definitionImport(definition);
    if (binding) return binding;
  }
  return undefined;
}

/** The runtime import a scope definition declares, or undefined for any other definition. */
export function definitionImport(definition: ScopeDefinition): ImportedBinding | undefined {
  if (
    definition.type !== "ImportBinding" ||
    definition.parent.type !== "ImportDeclaration" ||
    definition.parent.importKind === "type"
  )
    return undefined;
  const node = definition.node;
  const source = definition.parent.source.value;
  if (node.type === "ImportNamespaceSpecifier") return { source, imported: "*", named: false };
  if (node.type === "ImportDefaultSpecifier") return { source, imported: "default", named: false };
  if (node.type === "ImportSpecifier" && node.importKind !== "type")
    return { source, imported: specifierName(node.imported), named: true };
  return undefined;
}

export function loadModule(
  modules: ProjectModules,
  file: string,
  displayPath?: string,
): ParsedModule | null {
  const cached = modules.byPath.get(file);
  if (cached !== undefined) return cached;
  const text = modules.ctx.fs.readText(file);
  const program = text ? parseScript(file, text) : null;
  if (!text || !isNodeOf(program, "Program")) {
    modules.byPath.set(file, null);
    return null;
  }
  let scope: ScriptScope | null = null;
  const references = new Map<number, ScopeReference>();
  try {
    scope = parseScriptScope(text, {
      dialect: file.endsWith(".tsx") ? "tsx" : /\.[cm]?ts$/.test(file) ? "ts" : "jsx",
      sourceType: "module",
    });
    for (const reference of scope.references.values()) {
      if (reference.isValueReference) references.set(reference.identifier.range[0], reference);
    }
  } catch {
    // Without scope evidence, neither tool callees nor annotation bindings are readable.
    scope = null;
    references.clear();
  }
  const module: ParsedModule = {
    file,
    displayPath: displayPath ?? file.slice(modules.root.length + 1),
    text,
    program,
    scope,
    references,
    constants: new Map(),
    stableFunctions: new Set(),
    exportedConstants: new Map(),
  };
  for (const lexicalScope of scope?.scopeManager.scopes ?? []) {
    for (const variable of lexicalScope.variables) {
      const runtimeDefinitions = variable.defs.filter(
        (definition) => definition.node.type !== "TSDeclareFunction",
      );
      const [definition] = runtimeDefinitions;
      if (
        runtimeDefinitions.length === 1 &&
        definition.type === "FunctionName" &&
        definition.node.type === "FunctionDeclaration" &&
        !variable.references.some((reference) => reference.isWrite())
      )
        module.stableFunctions.add(definition.node.range[0]);
    }
  }
  walk(program, (node) => {
    if (node.type !== "VariableDeclaration" || node.kind !== "const") return;
    for (const declarator of node.declarations) {
      if (declarator.id.type === "Identifier" && declarator.init)
        module.constants.set(declarator.id.start, declarator.init);
    }
  });
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration;
    if (declaration?.type === "FunctionDeclaration" && declaration.id?.name) {
      module.exportedConstants.set(declaration.id.name, declaration);
      continue;
    }
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== "Identifier" || !declarator.init) continue;
      module.exportedConstants.set(declarator.id.name, declarator.init);
    }
  }
  modules.byPath.set(file, module);
  return module;
}

export interface ToolCall {
  call: CallExpression;
  library: McpLibrary;
  options: ObjectExpression;
  /** `registerTool(name, …)` carries the name as its first argument. */
  nameNode?: Node;
  defaultExport: boolean;
  /** The module the definition helper or `McpServer` comes from. */
  source: string;
  /** The `McpServer` binding an SDK tool registers on. */
  server?: string;
  /** @nuxtjs/mcp-toolkit 1.x serves the tool on nitro-mcp-toolkit and auto-imports its helpers. */
  nuxtToolkit?: boolean;
}

/** The version of `name` that Node resolves from `file`, read from its installed package.json. */
export function installedVersion(
  modules: ProjectModules,
  file: string,
  name: string,
): string | undefined {
  let directory = dirname(file);
  for (;;) {
    const manifest = modules.ctx.fs.readJson(join(directory, "node_modules", name, "package.json"));
    const version =
      typeof manifest === "object" && manifest !== null && "version" in manifest
        ? manifest.version
        : undefined;
    if (typeof version === "string") return version;
    if (directory === modules.root || !directory.startsWith(modules.root)) return undefined;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** Keys of an object literal, or undefined when a spread or computed key hides one. */
export function staticKeys(object: ObjectExpression): string[] | undefined {
  const keys: string[] = [];
  for (const item of object.properties) {
    if (item.type !== "Property") return undefined;
    const key = propertyName(item);
    if (key === undefined) return undefined;
    keys.push(key);
  }
  return keys;
}

export function stableLocalInitializer(
  module: ParsedModule,
  identifier: Node,
): Expression | undefined {
  const reference = module.references.get(identifier.start);
  const variable = reference?.resolved;
  const definition = variable?.defs[0];
  if (!variable || variable.defs.length !== 1 || definition?.type !== "Variable") return undefined;
  // Another use may mutate the value or let it escape; `const` only protects the binding.
  if (variable.references.some((use) => use !== reference && !use.init && use.isValueReference))
    return undefined;
  const init = module.constants.get(definition.name.range[0]);
  if (
    init &&
    init.end <= identifier.start &&
    ![...module.exportedConstants.values()].includes(init)
  )
    return init;
  return undefined;
}

export function visitReturns(body: Node, visit: (value: Expression | null) => void) {
  walk(body, (node) => {
    if (isFunction(node)) return false;
    if (node.type !== "ReturnStatement") return;
    visit(node.argument);
    return false;
  });
}

export function outputProperty(object: ObjectExpression, key: string): Expression | undefined {
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const item = object.properties[index];
    if (item.type !== "Property") return undefined;
    const name = propertyName(item);
    if (name === undefined && item.computed) return undefined;
    if (name === key) return item.kind === "init" ? item.value : undefined;
  }
  return undefined;
}

export function resolveIdentifier(
  modules: ProjectModules,
  module: ParsedModule,
  identifier: NodeOf<"Identifier">,
  autoImports = true,
  resolveModule = resolveRelativeModule,
): ModuleNode | { reason: string } {
  const name = identifier.name;
  const reference = module.references.get(identifier.start);
  if (!reference) return { reason: `Doctor can't read the binding of \`${name}\`.` };
  if (reference.resolved) {
    for (const definition of reference.resolved.defs) {
      if (
        definition.type === "FunctionName" &&
        module.stableFunctions.has(definition.node.range[0])
      ) {
        const node = scopeNode(definition.node);
        if (node) return { module, node };
      }
      if (definition.type === "Variable" && definition.parent.kind === "const") {
        const local = module.constants.get(definition.name.range[0]);
        if (local) return { module, node: local };
      }
      const binding = definitionImport(definition);
      if (binding?.named) {
        const file = resolveModule(modules.ctx, module.file, binding.source);
        const target = file ? loadModule(modules, file) : null;
        const node = target?.exportedConstants.get(binding.imported);
        if (target && node && isStableExport(target, node)) return { module: target, node };
        return { reason: `Doctor can't read \`${name}\` from \`${binding.source}\`.` };
      }
    }
    return { reason: `Doctor can't read the binding of \`${name}\`.` };
  }
  const candidates = (autoImports && autoImportedConstants(modules).get(name)) || [];
  const [candidate] = candidates;
  if (candidates.length === 1 && isStableExport(candidate.module, candidate.node)) return candidate;
  return {
    reason:
      candidates.length > 1
        ? `\`${name}\` is exported from ${candidates.length} auto-imported files.`
        : `Doctor can't find where \`${name}\` is declared.`,
  };
}

function isStableExport(module: ParsedModule, node: Node): boolean {
  return node.type !== "FunctionDeclaration" || module.stableFunctions.has(node.start);
}

/** Nitro and Nuxt auto-import exports from `utils` directories, so unbound names resolve there. */
function autoImportedConstants(modules: ProjectModules) {
  if (modules.autoImported) return modules.autoImported;
  const index = new Map<string, ModuleNode[]>();
  for (const entry of modules.scanned) {
    if (!AUTO_IMPORT_UTIL.test(entry.displayPath)) continue;
    const text = modules.ctx.fs.readText(entry.path);
    if (!text?.includes("export")) continue;
    const module = loadModule(modules, entry.path, entry.displayPath);
    if (!module) continue;
    for (const [exported, node] of module.exportedConstants) {
      index.set(exported, [...(index.get(exported) ?? []), { module, node }]);
    }
  }
  modules.autoImported = index;
  return index;
}

export function resolveRelativeModule(
  ctx: RuleContext,
  from: string,
  source: string,
): string | undefined {
  if (!source.startsWith(".")) return undefined;
  const base = resolve(dirname(from), source);
  const stem = base.replace(/\.[cm]?js$/, "");
  const candidates = [
    base,
    ...["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].map(
      (extension) => `${stem}.${extension}`,
    ),
    ...["ts", "tsx", "js", "jsx"].map((extension) => join(base, `index.${extension}`)),
  ];
  return candidates.find((candidate) => SCRIPT_FILE.test(candidate) && ctx.fs.exists(candidate));
}

const VITE_EXTENSIONS = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"];

export function resolveViteModule(
  ctx: RuleContext,
  from: string,
  source: string,
): string | undefined {
  if (!/^\.{1,2}\//.test(source) || /[?#]/.test(source)) return undefined;
  const base = resolve(dirname(from), source);
  const isFile = (path: string) => ctx.fs.stat(path)?.isFile();
  const jsExtension = /\.(?:[cm]?js|jsx)$/.exec(base)?.[0];
  const substitutes = jsExtension
    ? [
        base.slice(0, -jsExtension.length) + jsExtension.replace("js", "ts"),
        ...(jsExtension === ".js" ? [base.slice(0, -jsExtension.length) + ".tsx"] : []),
      ]
    : [];
  const file = [base, ...substitutes, ...VITE_EXTENSIONS.map((ext) => base + ext)].find(isFile);
  if (file) return SCRIPT_FILE.test(file) ? file : undefined;
  if (ctx.fs.exists(join(base, "package.json"))) return undefined;
  const index = VITE_EXTENSIONS.map((ext) => join(base, `index${ext}`)).find(isFile);
  return index && SCRIPT_FILE.test(index) ? index : undefined;
}

export function findProperty(object: ObjectExpression, key: string): ObjectProperty | undefined {
  return object.properties.find(
    (item): item is ObjectProperty =>
      item.type === "Property" && !item.computed && propertyName(item) === key,
  );
}

/** The name an import specifier's `imported` spells: `a` in `{ a }` and in `{ "a" as b }`. */
function specifierName(
  node: { type: "Identifier"; name: string } | { type: "Literal"; value: string },
): string {
  return node.type === "Identifier" ? node.name : node.value;
}
