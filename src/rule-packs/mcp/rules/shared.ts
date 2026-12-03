import { basename, dirname, join, relative, resolve } from "pathe";
import { minVersion, valid } from "semver";
import { scanExports } from "unimport";
import type { DiagnosticEvidence, RuleContext, SourceRange } from "../../../core/index.js";
import { projectWorkspacePackages } from "../../../core/internal/applicability.js";
import { isTransformedNitroFile } from "../../../core/internal/auto-import-edges.js";
import { parseScript } from "../../../core/internal/script.js";
import {
  parseScriptScope,
  type ScopeReference,
  type ScopeVariable,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
// oxlint-disable-next-line no-restricted-imports -- walks the project tree, so MCP Rules declare cacheScope "none".
import { selectScanFiles } from "../../../core/internal/source-inventory.js";
import { sha256 } from "../../../core/internal/utils.js";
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
  propertyName,
  staticString,
  TYPE_AND_PARENS,
  unwrapExpression,
  walk,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";

export function definedToolFingerprint(
  ctx: RuleContext,
  ruleId: string,
  file: string,
  tool: string,
): string {
  return sha256(JSON.stringify([ruleId, relative(ctx.project.root, file), tool]));
}

type McpLibrary =
  | "h3-mcp"
  | "nitro-mcp-toolkit"
  | "@nuxtjs/mcp-toolkit"
  | "@vite-hub/mcp"
  | "@modelcontextprotocol/sdk";

interface McpStaticValue {
  value: string;
  source: "literal" | "file";
  range: SourceRange;
}

type AnnotationValue =
  | { state: "resolved"; value: NodeOf<"Literal">["value"] | undefined }
  | { state: "invalid" | "unknown" };

type McpToolAnnotations =
  | { state: "absent" }
  | {
      state: "resolved";
      range: SourceRange;
      values: Map<string, AnnotationValue>;
      /** Shared objects spread into the annotations, as `name (file)`. */
      spreads: string[];
    }
  | { state: "partial"; range: SourceRange; reason: string };

/** One tool definition as the MCP Tool Inventory reads it from source. */
export interface McpToolDefinition {
  file: string;
  displayPath: string;
  library: McpLibrary;
  /** The definition call's callee, where diagnostics anchor when no field fits. */
  callee: SourceRange;
  name?: McpStaticValue;
  title?: McpStaticValue;
  description?: McpStaticValue;
  annotations: McpToolAnnotations;
  /** Output the tool returns as indented JSON text. */
  indentedJson: McpIndentedJson[];
  /** The module the definition helper comes from, such as `h3-mcp/modern`. */
  importSource: string;
  /**
   * Known server registrations: an SDK `McpServer`, a toolkit's discovery directory, or one
   * entry for each slot that lists this tool in an h3-mcp handler's `tools` array.
   */
  servers: readonly string[];
  /** The tool is served only under the 2026-07-28 protocol revision. */
  modernOnly: boolean;
  /** The options spread another object, so any option may be set without Doctor seeing it. */
  optionsSpread: boolean;
  inputSchema?: McpSchema;
  outputSchema?: McpSchema;
  /** The handler's first parameter, when it destructures an object in the tool's file. */
  firstParameterPattern?: { keys: string[]; range: SourceRange };
  /** Object literals the handler returns, directly or from a helper up to two levels deep. */
  returns: McpToolReturn[];
  /** `throw createError()` or `throw new HTTPError()` in the handler body, outside a `try`. */
  httpErrorThrows: McpHttpErrorThrow[];
}

type McpSchemaShape = "object" | "array" | "primitive" | "unknown";
type McpSchemaVendor = "zod" | "valibot" | "arktype";

export interface McpSchema {
  /** The option's value in the tool definition. */
  range: SourceRange;
  kind: "json-schema" | "library" | "unknown";
  /** The top-level JSON type the schema advertises, when Doctor can read it. */
  shape: McpSchemaShape;
  /** A schema built by calling a Standard Schema library directly. */
  library?: {
    vendor: McpSchemaVendor;
    source: string;
    factory: string;
    /**
     * Valibot's `object()` serializes with `type: "object"`, so a raw one passes list validation
     * and loses only its fields, which an empty object doesn't have.
     */
    valibotObject?: "empty" | "entries";
    /** The version installed for the file that builds the schema. */
    installedVersion?: string;
  };
  /** Where the schema is built, when the option names a binding. */
  definition?: { file: string; displayPath: string; range: SourceRange };
}

type McpReturnShape = "array" | "object" | "primitive" | "unknown";

export interface McpToolReturn {
  /** The returned object, or the call that returns it, in the tool's file. */
  range: SourceRange;
  helper?: { file: string; displayPath: string; range: SourceRange };
  /** Undefined when a spread or computed key hides one. */
  keys?: string[];
  structuredContent?: McpReturnShape;
  /**
   * Keys that decide whether the library checks the result against `outputSchema`, with their
   * static value, or `null` when the value isn't static.
   */
  flags: Partial<Record<ResultFlag, { value: unknown } | null>>;
  /** nitro-mcp-toolkit's `toolResult()` wraps the object, so the toolkit sends it as written. */
  explicit: boolean;
}

type ResultFlag = "isError" | "resultType" | "structuredContent";

interface McpHttpErrorThrow {
  range: SourceRange;
  kind: "createError" | "HTTPError";
}

/**
 * How the indented JSON is made: an indented `JSON.stringify()`, a plain object or array that
 * `@nuxtjs/mcp-toolkit` serializes with an indent, or the toolkit's `jsonResult()` left pretty.
 */
type McpIndentedJsonSource = "stringify" | "plain-value" | "json-result";

export interface McpIndentedJson {
  source: McpIndentedJsonSource;
  /** The output expression, or the call or binding that returns it, in the tool's file. */
  range: SourceRange;
  /** The output expression inside a helper or another file that the tool returns. */
  helper?: { file: string; displayPath: string; range: SourceRange };
}

export const MCP_PACKAGES = [
  "h3-mcp",
  "okmcp",
  "nitro-mcp-toolkit",
  "@nuxtjs/mcp-toolkit",
  "@vite-hub/mcp",
  "vite-hub",
  "@modelcontextprotocol/sdk",
  "@modelcontextprotocol/server",
];

const SCRIPT_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const AUTO_IMPORT_UTIL = /(?:^|\/)(?:server|shared)\/utils\//;
const TOOL_CALLEES = /\b(?:defineMcpTool|defineTool|registerTool)\b/;
const MAX_SPREAD_DEPTH = 4;

function libraryForImport(source: string, imported: string): McpLibrary | undefined {
  if (imported === "defineMcpTool") {
    if (source === "nitro-mcp-toolkit") return "nitro-mcp-toolkit";
    if (
      source === "@nuxtjs/mcp-toolkit" ||
      source.startsWith("@nuxtjs/mcp-toolkit/") ||
      source === "#imports"
    )
      return "@nuxtjs/mcp-toolkit";
    // Apps install `vite-hub` and import its `vite-hub/mcp` entry, which re-exports `@vite-hub/mcp`.
    if (source === "vite-hub/mcp" || source === "@vite-hub/mcp") return "@vite-hub/mcp";
  }
  if (imported === "defineTool" && /^(?:h3-mcp|okmcp)(?:\/|$)/.test(source)) return "h3-mcp";
  return undefined;
}

function isSdkServerImport(source: string): boolean {
  return /^@modelcontextprotocol\/(?:sdk\/server(?:\/|$)|server(?:\/|$))/.test(source);
}

export function toolLabel(tool: McpToolDefinition): string {
  return tool.name ? `"${tool.name.value}"` : `in ${tool.displayPath}`;
}

export function annotationsEvidence(tool: McpToolDefinition): DiagnosticEvidence[] {
  const { annotations } = tool;
  if (annotations.state !== "resolved")
    return [
      {
        kind: "ast",
        file: tool.file,
        range: tool.callee,
        summary: `This ${tool.library} tool definition has no annotations.`,
      },
    ];
  const keys = [...annotations.values.keys()];
  const via = annotations.spreads.length ? `, including ${annotations.spreads.join(", ")}` : "";
  return [
    {
      kind: "ast",
      file: tool.file,
      range: annotations.range,
      summary: `The annotations set ${keys.length ? keys.map((key) => `\`${key}\``).join(", ") : "no keys"}${via}.`,
    },
  ];
}

const inventories = new WeakMap<object, Promise<McpToolDefinition[]>>();

/** The MCP Tool Inventory for the project, read once per Doctor Run and shared by every MCP Rule. */
export function collectMcpTools(ctx: RuleContext): Promise<McpToolDefinition[]> {
  let inventory = inventories.get(ctx.project);
  if (!inventory) {
    inventory = readMcpTools(ctx);
    inventories.set(ctx.project, inventory);
  }
  return inventory;
}

interface ParsedModule {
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
interface ModuleNode {
  module: ParsedModule;
  node: Node;
}

type FunctionNode = OxcFunction | ArrowFunctionExpression;
type ScopeDefinition = ScopeVariable["defs"][number];

function isFunction(node: Node | null | undefined): node is FunctionNode {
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
function scopeNode(node: unknown): Node | undefined {
  return isNode(node) ? node : undefined;
}

interface ProjectModules {
  root: string;
  byPath: Map<string, ParsedModule | null>;
  /** Exported constants in auto-imported `utils` directories, for unbound identifiers. */
  autoImported?: Map<string, ModuleNode[]>;
  toolkitJsonResultAutoImport?: boolean;
  scanned: Array<{ path: string; displayPath: string }>;
  ctx: RuleContext;
}

async function readMcpTools(ctx: RuleContext): Promise<McpToolDefinition[]> {
  const root = ctx.project.root;
  const files = await selectScanFiles(root, {}, {}, ctx.project);
  const modules: ProjectModules = {
    root,
    byPath: new Map(),
    scanned: files
      .filter((entry) => entry.sourceKind !== "module" && SCRIPT_FILE.test(entry.path))
      .map((entry) => ({ path: entry.path, displayPath: entry.displayPath })),
    ctx,
  };
  const autoImportsNuxtToolkit = projectWorkspacePackages(ctx.project).some(
    (item) => "@nuxtjs/mcp-toolkit" in item.packages,
  );
  const packageRoots = projectWorkspacePackages(ctx.project)
    .map((item) => item.root)
    .sort((a, b) => b.length - a.length);
  const packages = new Map<string, PackageFacts>();
  const packageFacts = (file: string) => {
    const path = relative(root, file);
    const packageRoot =
      packageRoots.find((item) => item === "." || path === item || path.startsWith(`${item}/`)) ??
      ".";
    let facts = packages.get(packageRoot);
    if (!facts) {
      facts = { root: packageRoot, modernOnly: false };
      packages.set(packageRoot, facts);
    }
    return facts;
  };
  const found: Array<{ module: ParsedModule; call: ToolCall; facts: PackageFacts }> = [];
  const handlers: H3McpHandler[] = [];
  for (const entry of modules.scanned) {
    const text = ctx.fs.readText(entry.path);
    if (!text) continue;
    if (HOST_CONFIG.test(entry.displayPath) && MODERN_ERA.test(text))
      packageFacts(entry.path).modernOnly = true;
    const definesHandler = text.includes("defineMcpHandler");
    if (!definesHandler && !TOOL_CALLEES.test(text)) continue;
    const module = loadModule(modules, entry.path, entry.displayPath);
    if (!module) continue;
    if (definesHandler && !TEST_FILE.test(entry.displayPath))
      handlers.push(...findH3McpHandlers(module));
    for (const toolCall of findToolCalls(module, autoImportsNuxtToolkit)) {
      const facts = packageFacts(entry.path);
      let call = toolCall;
      if (call.library === "@nuxtjs/mcp-toolkit") {
        facts.nuxtToolkitMajor ??= nuxtToolkitMajor(modules, entry.path, facts.root);
        if (facts.nuxtToolkitMajor >= 1)
          call = { ...call, library: "nitro-mcp-toolkit", nuxtToolkit: true };
        else modules.toolkitJsonResultAutoImport ??= await hasToolkitJsonResultAutoImport(modules);
      }
      found.push({ module, call, facts });
    }
  }
  const registrations = h3McpRegistrations(modules, handlers);
  return found.map(({ module, call, facts }) =>
    readDefinition(modules, module, call, facts, registrations),
  );
}

interface PackageFacts {
  root: string;
  /** The package's Nitro or Nuxt config sets nitro-mcp-toolkit's `era: 'modern'`. */
  modernOnly: boolean;
  /** Major version of the package's @nuxtjs/mcp-toolkit, 0 when Doctor can't tell. */
  nuxtToolkitMajor?: number;
}

/**
 * @nuxtjs/mcp-toolkit 1.x replaced its MCP SDK runtime with nitro-mcp-toolkit, so its tools
 * behave like nitro-mcp-toolkit's. The installed version wins over the declared range; without
 * either, Doctor keeps the 0.x model that `latest` still installs.
 */
function nuxtToolkitMajor(modules: ProjectModules, file: string, packageRoot: string): number {
  const installed = installedVersion(modules, file, "@nuxtjs/mcp-toolkit");
  if (installed && valid(installed)) return Number(installed.split(".")[0]);
  const declared = projectWorkspacePackages(modules.ctx.project).find(
    (item) => item.root === packageRoot,
  )?.packages["@nuxtjs/mcp-toolkit"];
  try {
    return declared ? (minVersion(declared)?.major ?? 0) : 0;
  } catch {
    // `minVersion` throws on a range it can't parse, which tells Doctor nothing about the major.
    return 0;
  }
}

/**
 * The h3-mcp handlers each tool definition call is listed in, by handler, and which handlers serve
 * only the 2026-07-28 revision. A handler whose `tools` Doctor can't read may serve any tool.
 */
interface H3McpRegistrations {
  handlers: Map<Node, string[]>;
  modern: Set<string>;
  unreadNonModern: boolean;
}

/** A `defineMcpHandler()` call and the module it imports `defineMcpHandler` from. */
interface H3McpHandler {
  module: ParsedModule;
  call: CallExpression;
  source: string;
}

const HOST_CONFIG = /(?:^|\/)(?:nitro|nuxt)\.config\.[cm]?[jt]s$/;
const MODERN_ERA = /\bera\s*:\s*["'`]modern["'`]/;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|fixtures?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

function findH3McpHandlers(module: ParsedModule): H3McpHandler[] {
  const handlers: H3McpHandler[] = [];
  walk(module.program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    if (callee.type !== "Identifier") return;
    const binding = importOf(module, callee);
    if (binding?.imported === "defineMcpHandler" && H3_MCP_IMPORT.test(binding.source))
      handlers.push({ module, call: node, source: binding.source });
  });
  return handlers;
}

function h3McpRegistrations(modules: ProjectModules, handlers: H3McpHandler[]): H3McpRegistrations {
  const registrations: H3McpRegistrations = {
    handlers: new Map(),
    modern: new Set(),
    unreadNonModern: false,
  };
  for (const { module, call, source } of handlers) {
    const id = `h3-mcp:${module.displayPath}:${call.start}`;
    const options = unwrapExpression(call.arguments.at(0), TYPE_AND_PARENS);
    const modern =
      source.endsWith("/modern") ||
      (options?.type === "ObjectExpression" &&
        staticString(findProperty(options, "era")?.value, TYPE_AND_PARENS) === "modern");
    if (modern) registrations.modern.add(id);
    const tools = handlerTools(modules, module, options);
    if (!tools) {
      registrations.unreadNonModern ||= !modern;
      continue;
    }
    for (const tool of tools)
      registrations.handlers.set(tool, [...(registrations.handlers.get(tool) ?? []), id]);
  }
  return registrations;
}

/** The calls a handler's `tools` array lists, or undefined when Doctor can't read every entry. */
function handlerTools(
  modules: ProjectModules,
  module: ParsedModule,
  options: Node | undefined,
): Node[] | undefined {
  if (options?.type !== "ObjectExpression") return undefined;
  const option = findProperty(options, "tools");
  if (!option || option.kind !== "init" || option.method) return undefined;
  let value: Node = unwrapExpression(option.value, TYPE_AND_PARENS);
  // `tools: () => tools` lists the same array on every request.
  if (value.type === "ArrowFunctionExpression" && value.expression)
    value = unwrapExpression(value.body, TYPE_AND_PARENS);
  const list = resolvedValue(modules, module, value);
  if (list?.node.type !== "ArrayExpression") return undefined;
  const tools: Node[] = [];
  for (const element of list.node.elements) {
    const item = resolvedValue(modules, list.module, unwrapExpression(element, TYPE_AND_PARENS));
    if (item?.node.type !== "CallExpression") return undefined;
    tools.push(item.node);
  }
  return tools;
}

function resolvedValue(
  modules: ProjectModules,
  module: ParsedModule,
  node: Node | null,
): ModuleNode | undefined {
  if (node?.type !== "Identifier") return node ? { module, node } : undefined;
  const target = resolveIdentifier(modules, module, node, false);
  return "reason" in target
    ? undefined
    : { module: target.module, node: unwrapExpression(target.node, TYPE_AND_PARENS) };
}

const H3_MCP_IMPORT = /^(?:h3-mcp|okmcp)(?:\/|$)/;

interface ImportedBinding {
  source: string;
  /** The exported name, or `*` for a namespace import and `default` for a default import. */
  imported: string;
  /** Imported by an `{ name }` specifier, so `imported` is the exported name. */
  named: boolean;
}

/** The runtime import an identifier resolves to in its module. */
function importOf(module: ParsedModule, identifier: Node): ImportedBinding | undefined {
  const variable = module.references.get(identifier.start)?.resolved;
  for (const definition of variable?.defs ?? []) {
    const binding = definitionImport(definition);
    if (binding) return binding;
  }
  return undefined;
}

/** The runtime import a scope definition declares, or undefined for any other definition. */
function definitionImport(definition: ScopeDefinition): ImportedBinding | undefined {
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

function loadModule(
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

interface ToolCall {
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

interface ToolBinding {
  library: McpLibrary;
  source: string;
  server?: string;
}

function findToolCalls(module: ParsedModule, autoImportsNuxtToolkit: boolean): ToolCall[] {
  const bindings = bindingsByCalleeStart(module, autoImportsNuxtToolkit);
  const defaultExportCalls = new Set<number>();
  for (const statement of module.program.body) {
    if (statement.type === "ExportDefaultDeclaration")
      defaultExportCalls.add(unwrapExpression(statement.declaration, TYPE_AND_PARENS).start);
  }
  const calls: ToolCall[] = [];
  walk(module.program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    const binding = bindings.get(callee.start);
    if (
      callee.type === "Identifier" &&
      binding &&
      binding.library !== "@modelcontextprotocol/sdk"
    ) {
      const options = unwrapExpression(node.arguments.at(0), TYPE_AND_PARENS);
      if (options?.type === "ObjectExpression")
        calls.push({
          call: node,
          library: binding.library,
          options,
          defaultExport: defaultExportCalls.has(node.start),
          source: binding.source,
        });
      return;
    }
    const receiver =
      callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.property.name === "registerTool"
        ? unwrapExpression(callee.object, TYPE_AND_PARENS)
        : undefined;
    const server = receiver?.type === "Identifier" ? bindings.get(receiver.start) : undefined;
    if (server?.library === "@modelcontextprotocol/sdk") {
      const options = unwrapExpression(node.arguments.at(1), TYPE_AND_PARENS);
      if (options?.type === "ObjectExpression")
        calls.push({
          call: node,
          library: "@modelcontextprotocol/sdk",
          options,
          nameNode: node.arguments.at(0),
          defaultExport: false,
          source: server.source,
          server: server.server,
        });
    }
  });
  return calls;
}

/** Maps helper and SDK receiver offsets to their lexically resolved library. */
function bindingsByCalleeStart(
  module: ParsedModule,
  autoImportsNuxtToolkit: boolean,
): Map<number, ToolBinding> {
  const found = new Map<number, ToolBinding>();
  const scope = module.scope;
  if (!scope) return found;
  for (const reference of module.references.values()) {
    const identifier = reference.identifier;
    const variable = reference.resolved;
    if (!variable) {
      if (identifier.name === "defineMcpTool" && autoImportsNuxtToolkit)
        found.set(identifier.range[0], { library: "@nuxtjs/mcp-toolkit", source: "#imports" });
      continue;
    }
    for (const definition of variable.defs) {
      if (definition.type === "Variable" && definition.parent.kind === "const") {
        const init = unwrapExpression(scopeNode(definition.node.init), TYPE_AND_PARENS);
        const constructor =
          init?.type === "NewExpression"
            ? unwrapExpression(init.callee, TYPE_AND_PARENS)
            : undefined;
        const sdkImport = scope.references
          .get(constructor)
          ?.resolved?.defs.map(definitionImport)
          .find(
            (item) =>
              item?.named && item.imported === "McpServer" && isSdkServerImport(item.source),
          );
        if (sdkImport)
          found.set(identifier.range[0], {
            library: "@modelcontextprotocol/sdk",
            source: sdkImport.source,
            server: `${module.file}#${definition.name.range[0]}`,
          });
      }
      const binding = definitionImport(definition);
      if (!binding?.named) continue;
      const library = libraryForImport(binding.source, binding.imported);
      if (library) found.set(identifier.range[0], { library, source: binding.source });
    }
  }
  return found;
}

function readDefinition(
  modules: ProjectModules,
  module: ParsedModule,
  found: ToolCall,
  facts: PackageFacts,
  registrations: H3McpRegistrations,
): McpToolDefinition {
  const range = (node: Node) =>
    modules.ctx.helpers.rangeFromOffsets(module.file, module.text, node.start, node.end);
  const property = (key: string) => findProperty(found.options, key);
  const callee = range(unwrapExpression(found.call.callee, TYPE_AND_PARENS));
  const fileName = basename(module.file).replace(SCRIPT_FILE, "");
  const toolPath = /(?:^|\/)mcp\/tools\/(.+)$/.exec(
    module.displayPath.replace(SCRIPT_FILE, ""),
  )?.[1];
  const discovered =
    found.defaultExport &&
    found.library !== "h3-mcp" &&
    found.library !== "@modelcontextprotocol/sdk" &&
    toolPath !== undefined;

  const nameNode =
    discovered && found.library === "@vite-hub/mcp"
      ? undefined
      : (found.nameNode ?? property("name")?.value);
  const literalName = staticString(nameNode, TYPE_AND_PARENS);
  const name: McpStaticValue | undefined =
    nameNode && literalName !== undefined
      ? {
          value: literalName,
          source: "literal",
          range: range(unwrapExpression(nameNode, TYPE_AND_PARENS)),
        }
      : !nameNode && discovered
        ? { value: fileToolName(found.library, fileName, toolPath), source: "file", range: callee }
        : undefined;

  const titleNode = property("title")?.value;
  const literalTitle = staticString(titleNode, TYPE_AND_PARENS);
  const title: McpStaticValue | undefined =
    titleNode && literalTitle !== undefined
      ? {
          value: literalTitle,
          source: "literal",
          range: range(unwrapExpression(titleNode, TYPE_AND_PARENS)),
        }
      : !titleNode && discovered && found.library !== "@vite-hub/mcp"
        ? { value: titleCase(fileName), source: "file", range: callee }
        : undefined;

  const optionsSpread = found.options.properties.some((item) => item.type === "SpreadElement");
  const annotationsProperty = property("annotations");
  let annotations: McpToolAnnotations = { state: "absent" };
  if (optionsSpread) {
    annotations = {
      state: "partial",
      range: callee,
      reason: "The tool options spread another object.",
    };
  } else if (annotationsProperty) {
    const resolved = resolveObject(modules, module, annotationsProperty.value, 0);
    annotations =
      "reason" in resolved
        ? { state: "partial", range: range(annotationsProperty.value), reason: resolved.reason }
        : {
            state: "resolved",
            range: range(annotationsProperty.value),
            values: resolved.values,
            spreads: resolved.spreads,
          };
  }

  const handler =
    found.library === "@modelcontextprotocol/sdk"
      ? found.call.arguments.at(2)
      : outputProperty(found.options, "handler");
  const descriptionNode = property("description")?.value;
  const literalDescription = staticString(descriptionNode, TYPE_AND_PARENS);
  const schema = (key: string) => {
    const option = property(key);
    if (!option || option.kind !== "init" || option.method) return undefined;
    return readSchema(modules, module, option.value);
  };
  const handlerFunction = sameModuleFunction(module, handler);
  const outputSchema = schema("outputSchema");
  return {
    file: module.file,
    displayPath: module.displayPath,
    library: found.library,
    callee,
    name,
    title,
    description:
      descriptionNode && literalDescription !== undefined
        ? {
            value: literalDescription,
            source: "literal",
            range: range(unwrapExpression(descriptionNode, TYPE_AND_PARENS)),
          }
        : undefined,
    importSource: found.source,
    servers: toolServers(found, module, registrations, discovered),
    modernOnly: modernOnly(found, facts, registrations),
    optionsSpread,
    inputSchema: schema("inputSchema"),
    outputSchema,
    firstParameterPattern: firstParameterPattern(handlerFunction, range),
    returns: findObjectReturns(modules, module, handler, found).map((site) =>
      toolReturn(modules, module, site),
    ),
    httpErrorThrows: handlerFunction
      ? findHttpErrorThrows(module, handlerFunction).map((site) => ({
          range: range(site.node),
          kind: site.kind,
        }))
      : [],
    annotations,
    indentedJson: findIndentedJsonOutput(
      modules,
      module,
      handler,
      found,
      outputSchema !== undefined,
    ).map((site) => ({
      source: site.source,
      range: range(site.anchor),
      ...(site.anchor !== site.node
        ? {
            helper: {
              file: site.module.file,
              displayPath: site.module.displayPath,
              range: modules.ctx.helpers.rangeFromOffsets(
                site.module.file,
                site.module.text,
                site.node.start,
                site.node.end,
              ),
            },
          }
        : {}),
    })),
  };
}

/**
 * Tools that register on the same server. SDK tools share an `McpServer` binding; toolkit tools
 * share the directory they're discovered from; h3-mcp tools share each handler whose `tools`
 * array lists them, including repeated entries within the same handler.
 */
function toolServers(
  found: ToolCall,
  module: ParsedModule,
  registrations: H3McpRegistrations,
  discovered: boolean,
): readonly string[] {
  if (found.library === "@modelcontextprotocol/sdk") return found.server ? [found.server] : [];
  if (found.library === "@vite-hub/mcp") return [];
  if (found.library === "h3-mcp") {
    return TEST_FILE.test(module.displayPath) ? [] : (registrations.handlers.get(found.call) ?? []);
  }
  if (!discovered) return [];
  const directory = /^(.*?(?:^|\/)mcp\/)tools\//.exec(module.displayPath)?.[1];
  return directory === undefined ? [] : [`${found.library}:${directory}`];
}

/**
 * Only the serving handler pins the protocol revision: every h3-mcp handler that lists the tool,
 * and any handler whose tools Doctor can't read, must serve 2026-07-28 only.
 */
function modernOnly(
  found: ToolCall,
  facts: PackageFacts,
  registrations: H3McpRegistrations,
): boolean {
  if (found.library === "nitro-mcp-toolkit") return facts.modernOnly;
  if (found.library !== "h3-mcp") return false;
  const handlers = registrations.handlers.get(found.call) ?? [];
  return (
    handlers.length > 0 &&
    handlers.every((handler) => registrations.modern.has(handler)) &&
    !registrations.unreadNonModern
  );
}

function fileToolName(library: McpLibrary, fileName: string, toolPath: string | undefined) {
  if (library === "@nuxtjs/mcp-toolkit" || library === "nitro-mcp-toolkit")
    return kebabCase(fileName);
  // ViteHub names a tool after its path below `mcp/tools/`, without the extension or a trailing `/index`.
  if (library === "@vite-hub/mcp" && toolPath) return toolPath.replace(/\/index$/i, "");
  return fileName;
}

const MAX_HELPER_DEPTH = 2;

interface IndentedJsonSite {
  anchor: Node;
  module: ParsedModule;
  node: Node;
  source: McpIndentedJsonSource;
}

const TOOLKIT_IMPORT = /^@nuxtjs\/mcp-toolkit(?:\/|$)/;
const NUXT_TOOL_RESULT_IMPORT = /^(?:@nuxtjs\/mcp-toolkit(?:\/server)?|#imports)$/;
const ARRAY_RESULT_METHODS = new Set(["map", "filter", "flatMap"]);

type OutputPosition = "result" | "content" | "block" | "text";

/** Binds identifiers the way the tool's library resolves helpers its handler calls. */
function toolBindingResolver(modules: ProjectModules, library: McpLibrary) {
  const autoImports = library === "@nuxtjs/mcp-toolkit" || library === "nitro-mcp-toolkit";
  const resolveModule = library === "@vite-hub/mcp" ? resolveViteModule : resolveRelativeModule;
  return (current: ParsedModule, identifier: NodeOf<"Identifier">) =>
    resolveIdentifier(modules, current, identifier, autoImports, resolveModule);
}

/**
 * Calls `read` with the handler function: inline, or bound to an identifier the tool's library
 * resolves, anchored at that identifier.
 */
function readHandler(
  module: ParsedModule,
  handler: Node | undefined,
  resolveBinding: ReturnType<typeof toolBindingResolver>,
  read: (module: ParsedModule, node: Node | undefined, anchor?: Node) => void,
) {
  const value = unwrapExpression(handler, TYPE_AND_PARENS);
  if (value?.type !== "Identifier") {
    read(module, value);
    return;
  }
  const target = resolveBinding(module, value);
  if (!("reason" in target)) read(target.module, target.node, value);
}

function findIndentedJsonOutput(
  modules: ProjectModules,
  module: ParsedModule,
  handler: Node | undefined,
  tool: ToolCall,
  hasOutputSchema: boolean,
): IndentedJsonSite[] {
  const found: IndentedJsonSite[] = [];
  const { library } = tool;
  // @nuxtjs/mcp-toolkit 0.24.4 (`normalizeToolResult`) and nitro-mcp-toolkit (`toCallToolResult`)
  // send a returned object or array that is not a CallToolResult as `JSON.stringify(result, null,
  // 2)`, and 0.x `jsonResult(data)` indents too. With an `outputSchema`, nitro-mcp-toolkit also
  // sends the object as `structuredContent`, which clients may read instead of the text.
  const nuxtToolkit = library === "@nuxtjs/mcp-toolkit";
  const plainValues = nuxtToolkit || (library === "nitro-mcp-toolkit" && !hasOutputSchema);
  const resolveBinding = toolBindingResolver(modules, library);

  function readFunction(
    current: ParsedModule,
    node: Node | undefined,
    position: OutputPosition,
    depth: number,
    anchor?: Node,
  ) {
    const fn = unwrapExpression(node, TYPE_AND_PARENS);
    if (!isFunction(fn) || fn.generator || !fn.body) return;
    if (fn.body.type !== "BlockStatement") {
      readValue(current, fn.body, position, depth, anchor);
    } else {
      visitReturns(fn.body, (value) => readValue(current, value, position, depth, anchor));
    }
  }

  function readValue(
    current: ParsedModule,
    expression: Node | null | undefined,
    position: OutputPosition,
    depth: number,
    anchor?: Node,
  ) {
    const node = unwrapExpression(expression, TYPE_AND_PARENS);
    const read = (child: Node | null | undefined, next = position) =>
      readValue(current, child, next, depth, anchor);
    if (node?.type === "ConditionalExpression") {
      read(node.consequent);
      read(node.alternate);
    } else if (node?.type === "LogicalExpression") {
      if (node.operator !== "&&") read(node.left);
      read(node.right);
    } else if (node?.type === "AwaitExpression") {
      read(node.argument);
    } else if (node?.type === "ObjectExpression" && position === "result") {
      if (plainValues && isPlainToolkitObject(current, node, library))
        found.push({ anchor: anchor ?? node, module: current, node, source: "plain-value" });
      else read(outputProperty(node, "content"), "content");
    } else if (
      plainValues &&
      position === "result" &&
      (node?.type === "ArrayExpression" || node?.type === "CallExpression") &&
      valueShape(current, node) === "array"
    ) {
      found.push({ anchor: anchor ?? node, module: current, node, source: "plain-value" });
      return;
    } else if (
      plainValues &&
      (position === "result" || position === "content") &&
      node?.type === "Identifier"
    ) {
      read(stableLocalInitializer(current, node));
    } else if (node?.type === "ArrayExpression" && position === "content") {
      for (const element of node.elements) read(element, "block");
    } else if (node?.type === "ObjectExpression" && position === "block") {
      if (staticString(outputProperty(node, "type"), TYPE_AND_PARENS) === "text")
        read(outputProperty(node, "text"), "text");
    }

    if (node?.type !== "CallExpression") return;
    if (isJsonStringify(current, node.callee)) {
      if ((position === "text" || position === "result") && hasLiteralIndent(node))
        found.push({ anchor: anchor ?? node, module: current, node, source: "stringify" });
      return;
    }
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    if (nuxtToolkit && position === "result" && isToolkitJsonResult(modules, current, callee)) {
      if (isPrettyJsonResult(node) && !isCompactJsonLiteral(node.arguments[0]))
        found.push({ anchor: anchor ?? node, module: current, node, source: "json-result" });
      return;
    }
    if (
      position === "result" &&
      library === "nitro-mcp-toolkit" &&
      isNitroToolResult(current, callee, tool.nuxtToolkit === true)
    ) {
      const envelope = unwrapExpression(node.arguments.at(0), TYPE_AND_PARENS);
      if (envelope?.type === "ObjectExpression")
        read(outputProperty(envelope, "content"), "content");
      return;
    }
    if (callee.type !== "Identifier" || depth >= MAX_HELPER_DEPTH) return;
    const target = resolveBinding(current, callee);
    if (!("reason" in target))
      readFunction(target.module, target.node, position, depth + 1, anchor ?? node);
  }

  readHandler(module, handler, resolveBinding, (current, node, anchor) =>
    readFunction(current, node, "result", 0, anchor),
  );
  return found;
}

interface ObjectReturnSite {
  /** The call in the tool's file that leads to a helper's return. */
  anchor?: Node;
  module: ParsedModule;
  node: ObjectExpression;
  explicit: boolean;
}

/** Object literals the handler returns, following helper calls like `findIndentedJsonOutput`. */
function findObjectReturns(
  modules: ProjectModules,
  module: ParsedModule,
  handler: Node | undefined,
  tool: ToolCall,
): ObjectReturnSite[] {
  const found: ObjectReturnSite[] = [];
  const { library } = tool;
  const resolveBinding = toolBindingResolver(modules, library);
  const visited = new Set<Node>();

  function readFunction(
    current: ParsedModule,
    node: Node | undefined,
    depth: number,
    anchor?: Node,
  ) {
    const fn = unwrapExpression(node, TYPE_AND_PARENS);
    if (!isFunction(fn) || fn.generator || !fn.body || visited.has(fn)) return;
    visited.add(fn);
    if (fn.body.type !== "BlockStatement") readValue(current, fn.body, depth, false, anchor);
    else visitReturns(fn.body, (value) => readValue(current, value, depth, false, anchor));
  }

  function readValue(
    current: ParsedModule,
    expression: Node | null | undefined,
    depth: number,
    explicit: boolean,
    anchor?: Node,
  ) {
    const node = unwrapExpression(expression, TYPE_AND_PARENS);
    const read = (child: Node | null | undefined, wrapped = explicit) =>
      readValue(current, child, depth, wrapped, anchor);
    switch (node?.type) {
      case "ConditionalExpression":
        read(node.consequent);
        read(node.alternate);
        return;
      case "LogicalExpression":
        // An object literal is truthy, so `object && other` never returns the object.
        if (node.operator !== "&&") read(node.left);
        read(node.right);
        return;
      case "AwaitExpression":
        read(node.argument);
        return;
      case "ObjectExpression":
        found.push({ anchor, module: current, node, explicit });
        return;
      case "Identifier":
        read(stableLocalInitializer(current, node));
        return;
      case "CallExpression": {
        const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
        if (
          library === "nitro-mcp-toolkit" &&
          isNitroToolResult(current, callee, tool.nuxtToolkit === true)
        ) {
          read(node.arguments.at(0), true);
          return;
        }
        if (callee.type !== "Identifier" || depth >= MAX_HELPER_DEPTH) return;
        const target = resolveBinding(current, callee);
        if (!("reason" in target))
          readFunction(target.module, target.node, depth + 1, anchor ?? node);
      }
    }
  }

  readHandler(module, handler, resolveBinding, (current, node, anchor) =>
    readFunction(current, node, 0, anchor),
  );
  return found;
}

function toolReturn(
  modules: ProjectModules,
  module: ParsedModule,
  site: ObjectReturnSite,
): McpToolReturn {
  const anchor = site.anchor ?? site.node;
  const structuredContent = outputProperty(site.node, "structuredContent");
  return {
    range: modules.ctx.helpers.rangeFromOffsets(module.file, module.text, anchor.start, anchor.end),
    ...(site.anchor
      ? {
          helper: {
            file: site.module.file,
            displayPath: site.module.displayPath,
            range: modules.ctx.helpers.rangeFromOffsets(
              site.module.file,
              site.module.text,
              site.node.start,
              site.node.end,
            ),
          },
        }
      : {}),
    keys: staticKeys(site.node),
    structuredContent:
      structuredContent === undefined ? undefined : returnShape(site.module, structuredContent),
    flags: Object.fromEntries(
      (["isError", "resultType", "structuredContent"] as const).flatMap((key) => {
        const value = outputProperty(site.node, key);
        return value === undefined ? [] : [[key, staticResultValue(site.module, value)]];
      }),
    ),
    explicit: site.explicit,
  };
}

function staticResultValue(
  module: ParsedModule,
  expression: Expression,
): { value: unknown } | null {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (node.type === "Literal" && !("regex" in node)) return { value: node.value };
  if (node.type === "UnaryExpression" && node.operator === "void") return { value: undefined };
  if (
    node.type === "Identifier" &&
    node.name === "undefined" &&
    !module.references.get(node.start)?.resolved
  )
    return { value: undefined };
  return null;
}

function returnShape(module: ParsedModule, expression: Expression): McpReturnShape {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (node.type === "ObjectExpression") return "object";
  if (node.type === "TemplateLiteral") return "primitive";
  if (node.type === "Literal") return "regex" in node ? "unknown" : "primitive";
  if (node.type === "Identifier" && node.name !== "undefined") {
    const init = stableLocalInitializer(module, node);
    return init ? returnShape(module, init) : "unknown";
  }
  const shape = valueShape(module, node);
  return shape === "array" || shape === "empty-array" ? "array" : "unknown";
}

/** The handler as a function in the tool's own file, inline or bound to a `const`. */
function sameModuleFunction(
  module: ParsedModule,
  handler: Node | undefined,
): FunctionNode | undefined {
  let value: Node | undefined = unwrapExpression(handler, TYPE_AND_PARENS);
  if (value?.type === "Identifier") {
    const variable = module.references.get(value.start)?.resolved;
    const definition = variable?.defs.length === 1 ? variable.defs[0] : undefined;
    if (definition?.type === "FunctionName" && module.stableFunctions.has(definition.node.range[0]))
      value = scopeNode(definition.node);
    else if (definition?.type === "Variable" && definition.parent.kind === "const")
      value = unwrapExpression(module.constants.get(definition.name.range[0]), TYPE_AND_PARENS);
    else return undefined;
  }
  return isFunction(value) && value.body ? value : undefined;
}

function firstParameterPattern(
  fn: FunctionNode | undefined,
  range: (node: Node) => SourceRange,
): McpToolDefinition["firstParameterPattern"] {
  let parameter = fn?.params.at(0);
  if (parameter?.type === "AssignmentPattern") parameter = parameter.left;
  if (parameter?.type !== "ObjectPattern") return undefined;
  const keys: string[] = [];
  for (const item of parameter.properties) {
    if (item.type === "RestElement") keys.push("...");
    else keys.push(propertyName(item) ?? "[computed]");
  }
  return { keys, range: range(parameter) };
}

const H3_ERROR_SOURCES =
  /^(?:h3|nitro|nitro\/h3|nitro\/runtime|nitropack|nitropack\/runtime|#imports)$/;

/** `throw createError()` and `throw new HTTPError()` the handler body reaches, outside a `try`. */
function findHttpErrorThrows(
  module: ParsedModule,
  fn: FunctionNode,
): Array<{ node: Node; kind: McpHttpErrorThrow["kind"] }> {
  const found: Array<{ node: Node; kind: McpHttpErrorThrow["kind"] }> = [];
  const isH3 = (identifier: Node, name: string) => {
    if (identifier.type !== "Identifier" || identifier.name !== name) return false;
    const reference = module.references.get(identifier.start);
    if (!reference) return false;
    if (!reference.resolved) return true;
    const binding = importOf(module, identifier);
    return binding?.imported === name && H3_ERROR_SOURCES.test(binding.source);
  };
  const visit = (root: Node | null | undefined) => {
    if (!root) return;
    walk(root, (node) => {
      if (isFunction(node) || node.type === "ClassBody") return false;
      if (node.type === "TryStatement") {
        if (!node.handler) visit(node.block);
        visit(node.handler?.body);
        visit(node.finalizer);
        return false;
      }
      if (node.type !== "ThrowStatement") return;
      const error = unwrapExpression(node.argument, TYPE_AND_PARENS);
      if (
        error.type === "CallExpression" &&
        isH3(unwrapExpression(error.callee, TYPE_AND_PARENS), "createError")
      )
        found.push({ node: error, kind: "createError" });
      else if (
        error.type === "NewExpression" &&
        isH3(unwrapExpression(error.callee, TYPE_AND_PARENS), "HTTPError")
      )
        found.push({ node: error, kind: "HTTPError" });
      return false;
    });
  };
  if (fn.body?.type === "BlockStatement") visit(fn.body);
  return found;
}

const ZOD_OBJECT = new Set(["object", "strictObject", "looseObject", "record", "partialRecord"]);
const ZOD_ARRAY = new Set(["array", "tuple"]);
const ZOD_PRIMITIVE = new Set([
  "string",
  "number",
  "int",
  "boolean",
  "bigint",
  "literal",
  "enum",
  "nativeEnum",
  "null",
  "email",
  "url",
  "uuid",
]);
const VALIBOT_OBJECT = new Set([
  "object",
  "strictObject",
  "looseObject",
  "objectWithRest",
  "record",
]);
const VALIBOT_ARRAY = new Set(["array", "tuple", "strictTuple", "looseTuple", "tupleWithRest"]);
const VALIBOT_PRIMITIVE = new Set([
  "string",
  "number",
  "boolean",
  "bigint",
  "literal",
  "picklist",
  "enum",
  "null",
]);
/** Chained methods that change a schema's top-level JSON type or can't be read statically. */
const SHAPE_CHANGING_METHODS = new Set([
  "optional",
  "nullable",
  "nullish",
  "or",
  "and",
  "transform",
  "pipe",
  "preprocess",
  "default",
  "prefault",
  "catch",
]);

interface SchemaCall {
  vendor: McpSchemaVendor;
  source: string;
  factory: string;
  shape: McpSchemaShape;
  module: ParsedModule;
  valibotObject?: "empty" | "entries";
}

const JSON_SCHEMA_CONVERTERS = new Set(["toJSONSchema", "toJsonSchema"]);

function schemaVendor(source: string): McpSchemaVendor | undefined {
  if (/^zod(?:\/|$)/.test(source)) return "zod";
  if (source === "valibot") return "valibot";
  if (source === "arktype") return "arktype";
  return undefined;
}

/** A schema built by calling Zod, Valibot, or ArkType imported in the same module. */
function readSchemaCall(
  module: ParsedModule,
  expression: Node | null | undefined,
): SchemaCall | undefined {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (node?.type !== "CallExpression") return undefined;
  const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
  if (callee.type === "MemberExpression" && !callee.computed) {
    const receiver = unwrapExpression(callee.object, TYPE_AND_PARENS);
    const method = callee.property.name;
    // `z.toJSONSchema(schema)` and `schema.toJsonSchema()` already return plain JSON Schema.
    if (JSON_SCHEMA_CONVERTERS.has(method)) return undefined;
    if (receiver.type === "CallExpression") {
      const inner = readSchemaCall(module, receiver);
      if (!inner) return undefined;
      const shape =
        method === "array" && inner.vendor !== "valibot"
          ? "array"
          : SHAPE_CHANGING_METHODS.has(method)
            ? "unknown"
            : inner.shape;
      return { ...inner, shape };
    }
    if (receiver.type !== "Identifier") return undefined;
    const binding = importOf(module, receiver);
    const vendor = binding && schemaVendor(binding.source);
    // `z.object()` with `import { z }`, `import * as z`, or `import z`; `v.object()` likewise.
    if (
      !vendor ||
      (binding.imported !== "*" && binding.imported !== "default" && binding.imported !== "z")
    )
      return undefined;
    return schemaFactory(module, vendor, binding.source, method, node);
  }
  if (callee.type !== "Identifier") return undefined;
  const binding = importOf(module, callee);
  const vendor = binding && schemaVendor(binding.source);
  if (!vendor || binding.imported === "*" || binding.imported === "default") return undefined;
  if (JSON_SCHEMA_CONVERTERS.has(binding.imported)) return undefined;
  return schemaFactory(module, vendor, binding.source, binding.imported, node);
}

function schemaFactory(
  module: ParsedModule,
  vendor: McpSchemaVendor,
  source: string,
  factory: string,
  call: CallExpression,
): SchemaCall {
  const base = factory.replace(/Async$/, "");
  let shape: McpSchemaShape = "unknown";
  if (vendor === "zod")
    shape = ZOD_OBJECT.has(base)
      ? "object"
      : ZOD_ARRAY.has(base)
        ? "array"
        : ZOD_PRIMITIVE.has(base)
          ? "primitive"
          : "unknown";
  else if (vendor === "valibot") {
    if (base === "pipe") {
      const inner = readSchemaCall(module, call.arguments.at(0));
      shape = inner?.vendor === "valibot" ? inner.shape : "unknown";
      if (inner?.vendor === "valibot" && inner.valibotObject)
        return { vendor, source, factory, shape, module, valibotObject: inner.valibotObject };
    } else if (base === "object") {
      const entries = unwrapExpression(call.arguments.at(0), TYPE_AND_PARENS);
      return {
        vendor,
        source,
        factory,
        shape: "object",
        module,
        valibotObject:
          entries?.type === "ObjectExpression" && entries.properties.length === 0
            ? "empty"
            : "entries",
      };
    } else
      shape = VALIBOT_OBJECT.has(base)
        ? "object"
        : VALIBOT_ARRAY.has(base)
          ? "array"
          : VALIBOT_PRIMITIVE.has(base)
            ? "primitive"
            : "unknown";
  } else if (
    factory === "type" &&
    unwrapExpression(call.arguments.at(0), TYPE_AND_PARENS)?.type === "ObjectExpression"
  )
    shape = "object";
  return { vendor, source, factory, shape, module };
}

const JSON_SCHEMA_PRIMITIVES = new Set(["string", "number", "integer", "boolean", "null"]);

function readSchema(
  modules: ProjectModules,
  module: ParsedModule,
  expression: Node,
  definition?: ModuleNode,
): McpSchema | undefined {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  const reference = node.type === "Identifier" ? module.references.get(node.start) : undefined;
  if (node.type === "Identifier" && node.name === "undefined" && reference && !reference.resolved)
    return undefined;
  const range = modules.ctx.helpers.rangeFromOffsets(
    module.file,
    module.text,
    node.start,
    node.end,
  );
  const located = (schema: McpSchema): McpSchema =>
    definition
      ? {
          ...schema,
          definition: {
            file: definition.module.file,
            displayPath: definition.module.displayPath,
            range: modules.ctx.helpers.rangeFromOffsets(
              definition.module.file,
              definition.module.text,
              definition.node.start,
              definition.node.end,
            ),
          },
        }
      : schema;
  if (node.type === "Identifier" && !definition) {
    const target = resolveIdentifier(modules, module, node, false);
    if ("reason" in target) return { range, kind: "unknown", shape: "unknown" };
    const resolved = readSchema(modules, target.module, target.node, target);
    return resolved && { ...resolved, range };
  }
  if (node.type === "ObjectExpression") {
    const type = outputProperty(node, "type");
    const literal = staticString(type, TYPE_AND_PARENS);
    if (literal !== undefined)
      return located({
        range,
        kind: "json-schema",
        shape:
          literal === "object"
            ? "object"
            : literal === "array"
              ? "array"
              : JSON_SCHEMA_PRIMITIVES.has(literal)
                ? "primitive"
                : "unknown",
      });
    return located({ range, kind: "unknown", shape: "unknown" });
  }
  const call = readSchemaCall(module, node);
  if (!call) return located({ range, kind: "unknown", shape: "unknown" });
  return located({
    range,
    kind: "library",
    shape: call.shape,
    library: {
      vendor: call.vendor,
      source: call.source,
      factory: call.factory,
      ...(call.valibotObject ? { valibotObject: call.valibotObject } : {}),
      installedVersion: installedVersion(
        modules,
        call.module.file,
        call.vendor === "zod" ? "zod" : call.vendor,
      ),
    },
  });
}

/** The version of `name` that Node resolves from `file`, read from its installed package.json. */
function installedVersion(modules: ProjectModules, file: string, name: string): string | undefined {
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
function staticKeys(object: ObjectExpression): string[] | undefined {
  const keys: string[] = [];
  for (const item of object.properties) {
    if (item.type !== "Property") return undefined;
    const key = propertyName(item);
    if (key === undefined) return undefined;
    keys.push(key);
  }
  return keys;
}

function isPlainToolkitObject(
  module: ParsedModule,
  node: ObjectExpression,
  library: McpLibrary,
): boolean {
  const keys = staticKeys(node);
  if (
    !keys?.length ||
    keys.some(
      (key) =>
        key === "structuredContent" || key === "isError" || key === "__proto__" || key === "toJSON",
    )
  )
    return false;
  if (
    library === "nitro-mcp-toolkit" &&
    keys.includes("resultType") &&
    staticString(outputProperty(node, "resultType"), TYPE_AND_PARENS) !== "complete"
  )
    return false;
  return (
    !keys.includes("content") || valueShape(module, outputProperty(node, "content")) === "non-array"
  );
}

function stableLocalInitializer(module: ParsedModule, identifier: Node): Expression | undefined {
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

type ValueShape = "array" | "empty-array" | "non-array" | "unknown";

function valueShape(module: ParsedModule, expression: Node | undefined): ValueShape {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  switch (node?.type) {
    case "ArrayExpression":
      return node.elements.length ? "array" : "empty-array";
    case "ObjectExpression":
    case "Literal":
    case "TemplateLiteral":
      return "non-array";
    case "Identifier":
      return valueShape(module, stableLocalInitializer(module, node));
    case "CallExpression": {
      const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
      if (
        callee.type === "MemberExpression" &&
        !callee.computed &&
        ARRAY_RESULT_METHODS.has(callee.property.name) &&
        isFunction(unwrapExpression(node.arguments.at(0), TYPE_AND_PARENS))
      ) {
        const receiver = valueShape(module, callee.object);
        if (receiver === "array" || receiver === "empty-array") return receiver;
      }
    }
  }
  return "unknown";
}

function isCompactJsonLiteral(expression: Node | undefined): boolean {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  return (
    node?.type === "Literal" ||
    node?.type === "TemplateLiteral" ||
    (node?.type === "ArrayExpression" && node.elements.length === 0) ||
    (node?.type === "ObjectExpression" && node.properties.length === 0)
  );
}

async function hasToolkitJsonResultAutoImport(modules: ProjectModules): Promise<boolean> {
  const nuxt = modules.ctx.project.nuxt;
  const nitro = nuxt?.nitroAutoImports;
  if (nuxt?.manifest?.isCurrent && nitro?.enabled === false) return false;
  if (nitro?.authoritative) {
    const entry = nitro.entries?.find(
      ({ as, name, type }) => !type && (as ?? name) === "jsonResult",
    );
    return (
      nitro.customResolver !== true &&
      entry?.name === "jsonResult" &&
      TOOLKIT_IMPORT.test(entry.from.replace(/^.*\/node_modules\//, ""))
    );
  }
  for (const entry of modules.scanned) {
    if (!AUTO_IMPORT_UTIL.test(entry.displayPath)) continue;
    try {
      const exports = await scanExports(entry.path, false);
      if (exports.some(({ as, name, type }) => !type && (as ?? name) === "jsonResult"))
        return false;
    } catch {
      return false;
    }
  }
  return true;
}

function isToolkitJsonResult(modules: ProjectModules, module: ParsedModule, callee: Node) {
  if (callee.type !== "Identifier") return false;
  const reference = module.references.get(callee.start);
  if (reference && !reference.resolved) {
    const nitro = modules.ctx.project.nuxt?.nitroAutoImports;
    return (
      callee.name === "jsonResult" &&
      modules.toolkitJsonResultAutoImport === true &&
      (!nitro?.authoritative ||
        !nitro.transform ||
        isTransformedNitroFile(module.file, module.text, nitro.transform))
    );
  }
  return !!reference?.resolved?.defs.some((definition) => {
    const binding = definitionImport(definition);
    return (
      binding?.named && TOOLKIT_IMPORT.test(binding.source) && binding.imported === "jsonResult"
    );
  });
}

/** `jsonResult(data)` and `jsonResult(data, true)`; any other second argument is not read. */
function isPrettyJsonResult(call: CallExpression): boolean {
  const args = call.arguments;
  if (!args.length || args.some((argument) => argument.type === "SpreadElement")) return false;
  const pretty = unwrapExpression(args.at(1), TYPE_AND_PARENS);
  return pretty === undefined || (pretty.type === "Literal" && pretty.value === true);
}

/** `toolResult()` from nitro-mcp-toolkit, or from @nuxtjs/mcp-toolkit 1.x, which re-exports it. */
function isNitroToolResult(module: ParsedModule, callee: Node, nuxtToolkit: boolean): boolean {
  if (callee.type !== "Identifier") return false;
  const reference = module.references.get(callee.start);
  if (reference && !reference.resolved) return nuxtToolkit && callee.name === "toolResult";
  return !!reference?.resolved?.defs.some((definition) => {
    const binding = definitionImport(definition);
    return (
      binding?.named &&
      (binding.source === "nitro-mcp-toolkit" ||
        (nuxtToolkit && NUXT_TOOL_RESULT_IMPORT.test(binding.source))) &&
      binding.imported === "toolResult"
    );
  });
}

function hasLiteralIndent(call: CallExpression): boolean {
  const indent = unwrapExpression(call.arguments.at(2), TYPE_AND_PARENS);
  return (
    indent?.type === "Literal" &&
    (typeof indent.value === "number"
      ? indent.value >= 1
      : !!staticString(indent, TYPE_AND_PARENS)) &&
    !call.arguments.slice(0, 3).some((argument) => argument.type === "SpreadElement")
  );
}

function isJsonStringify(module: ParsedModule, callee: Expression): boolean {
  const value = unwrapExpression(callee, TYPE_AND_PARENS);
  if (value.type !== "MemberExpression" || value.computed) return false;
  const receiver = unwrapExpression(value.object, TYPE_AND_PARENS);
  const reference = module.references.get(receiver.start);
  return (
    receiver.type === "Identifier" &&
    receiver.name === "JSON" &&
    value.property.name === "stringify" &&
    reference !== undefined &&
    !reference.resolved
  );
}

function visitReturns(body: Node, visit: (value: Expression | null) => void) {
  walk(body, (node) => {
    if (isFunction(node)) return false;
    if (node.type !== "ReturnStatement") return;
    visit(node.argument);
    return false;
  });
}

function outputProperty(object: ObjectExpression, key: string): Expression | undefined {
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const item = object.properties[index];
    if (item.type !== "Property") return undefined;
    const name = propertyName(item);
    if (name === undefined && item.computed) return undefined;
    if (name === key) return item.kind === "init" ? item.value : undefined;
  }
  return undefined;
}

type ResolvedObject =
  | { values: Map<string, AnnotationValue>; spreads: string[] }
  | { reason: string };

function resolveObject(
  modules: ProjectModules,
  module: ParsedModule,
  node: Node,
  depth: number,
): ResolvedObject {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  if (depth > MAX_SPREAD_DEPTH) return { reason: "The annotations spread objects too deeply." };
  if (value.type === "Identifier") {
    const target = resolveIdentifier(modules, module, value);
    if ("reason" in target) return target;
    const resolved = resolveObject(modules, target.module, target.node, depth + 1);
    if ("reason" in resolved) return resolved;
    return {
      values: resolved.values,
      spreads: [`${value.name} (${target.module.displayPath})`, ...resolved.spreads],
    };
  }
  if (value.type !== "ObjectExpression")
    return { reason: "The annotations are not an object literal Doctor can read." };
  const values = new Map<string, AnnotationValue>();
  const spreads: string[] = [];
  for (const item of value.properties) {
    if (item.type === "SpreadElement") {
      const resolved = resolveObject(modules, module, item.argument, depth + 1);
      if ("reason" in resolved) return resolved;
      for (const [key, entry] of resolved.values) values.set(key, entry);
      spreads.push(...resolved.spreads);
      continue;
    }
    if (item.computed) return { reason: "The annotations use a computed key." };
    const key = propertyName(item);
    if (key === undefined) return { reason: "The annotations use a key Doctor can't read." };
    values.set(
      key,
      item.kind === "init" && !item.method
        ? resolveAnnotationValue(modules, module, item.value, depth)
        : { state: "unknown" },
    );
  }
  return { values, spreads };
}

function resolveAnnotationValue(
  modules: ProjectModules,
  module: ParsedModule,
  node: Node,
  depth: number,
): AnnotationValue {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  if (depth > MAX_SPREAD_DEPTH) return { state: "unknown" };
  const string = staticString(value, TYPE_AND_PARENS);
  if (string !== undefined) return { state: "resolved", value: string };
  if (value.type === "Literal") return { state: "resolved", value: value.value };
  if (value.type === "UnaryExpression" && value.operator === "void")
    return { state: "resolved", value: undefined };
  if (value.type === "Identifier") {
    const target = resolveIdentifier(modules, module, value);
    if (!("reason" in target))
      return resolveAnnotationValue(modules, target.module, target.node, depth + 1);
    const reference = module.references.get(value.start);
    if (value.name === "undefined" && reference && !reference.resolved)
      return { state: "resolved", value: undefined };
  }
  if (
    value.type === "ObjectExpression" ||
    value.type === "ArrayExpression" ||
    value.type === "FunctionExpression" ||
    value.type === "ArrowFunctionExpression"
  )
    return { state: "invalid" };
  return { state: "unknown" };
}

function resolveIdentifier(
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

function resolveRelativeModule(ctx: RuleContext, from: string, source: string): string | undefined {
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

function resolveViteModule(ctx: RuleContext, from: string, source: string): string | undefined {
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

function findProperty(object: ObjectExpression, key: string): ObjectProperty | undefined {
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

// Same transforms @nuxtjs/mcp-toolkit applies to a definition's file name.
function kebabCase(value: string) {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .toLowerCase();
}

function titleCase(value: string) {
  return value
    .replace(/[-_]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}
