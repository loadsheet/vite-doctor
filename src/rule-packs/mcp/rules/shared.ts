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
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
// oxlint-disable-next-line no-restricted-imports -- walks the project tree, so MCP Rules declare cacheScope "none".
import { selectScanFiles } from "../../../core/internal/source-inventory.js";
import { sha256 } from "../../../core/internal/utils.js";
import { getNodeVisitorKeys } from "../../../core/internal/visitor-keys.js";
import type { AnyNode } from "../../../core/rule-authoring.js";
import { unwrapExpression, TYPE_AND_PARENS } from "../../../core/ast.js";

export function definedToolFingerprint(
  ctx: RuleContext,
  ruleId: string,
  file: string,
  tool: string,
): string {
  return sha256(JSON.stringify([ruleId, relative(ctx.project.root, file), tool]));
}

export type McpLibrary =
  | "h3-mcp"
  | "nitro-mcp-toolkit"
  | "@nuxtjs/mcp-toolkit"
  | "@vite-hub/mcp"
  | "@modelcontextprotocol/sdk";

export interface McpStaticValue {
  value: string;
  source: "literal" | "file";
  range: SourceRange;
}

type AnnotationValue =
  | { state: "resolved"; value: string | boolean | number | null | undefined }
  | { state: "invalid" | "unknown" };

export type McpToolAnnotations =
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

export type McpSchemaShape = "object" | "array" | "primitive" | "unknown";
export type McpSchemaVendor = "zod" | "valibot" | "arktype";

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

export type McpReturnShape = "array" | "object" | "primitive" | "unknown";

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

export type ResultFlag = "isError" | "resultType" | "structuredContent";

export interface McpHttpErrorThrow {
  range: SourceRange;
  kind: "createError" | "HTTPError";
}

/**
 * How the indented JSON is made: an indented `JSON.stringify()`, a plain object or array that
 * `@nuxtjs/mcp-toolkit` serializes with an indent, or the toolkit's `jsonResult()` left pretty.
 */
export type McpIndentedJsonSource = "stringify" | "plain-value" | "json-result";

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
  program: AnyNode;
  scope: ScriptScope | null;
  /** Value references keyed by identifier offset in the source AST. */
  references: Map<number, ScopeReference>;
  /** Readable `const` initializers keyed by their binding identifier offset. */
  constants: Map<number, AnyNode>;
  stableFunctions: Set<number>;
  /** Exported top-level `const` initializers and function declarations by exported name. */
  exportedConstants: Map<string, AnyNode>;
}

interface ProjectModules {
  root: string;
  byPath: Map<string, ParsedModule | null>;
  /** Exported constants in auto-imported `utils` directories, for unbound identifiers. */
  autoImported?: Map<string, Array<{ module: ParsedModule; node: AnyNode }>>;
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
  const handlers: Array<{ module: ParsedModule; call: AnyNode }> = [];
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
      for (const call of findH3McpHandlers(module)) handlers.push({ module, call });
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
    return 0;
  }
}

/**
 * The h3-mcp handlers each tool definition call is listed in, by handler, and which handlers serve
 * only the 2026-07-28 revision. A handler whose `tools` Doctor can't read may serve any tool.
 */
interface H3McpRegistrations {
  handlers: Map<AnyNode, string[]>;
  modern: Set<string>;
  unreadNonModern: boolean;
}

const HOST_CONFIG = /(?:^|\/)(?:nitro|nuxt)\.config\.[cm]?[jt]s$/;
const MODERN_ERA = /\bera\s*:\s*["'`]modern["'`]/;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|fixtures?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

function findH3McpHandlers(module: ParsedModule): AnyNode[] {
  const calls: AnyNode[] = [];
  walk(module.program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    if (callee?.type !== "Identifier") return;
    const binding = importOf(module, callee);
    if (binding?.imported === "defineMcpHandler" && H3_MCP_IMPORT.test(binding.source))
      calls.push(node);
  });
  return calls;
}

function h3McpRegistrations(
  modules: ProjectModules,
  handlers: Array<{ module: ParsedModule; call: AnyNode }>,
): H3McpRegistrations {
  const registrations: H3McpRegistrations = {
    handlers: new Map(),
    modern: new Set(),
    unreadNonModern: false,
  };
  for (const { module, call } of handlers) {
    const id = `h3-mcp:${module.displayPath}:${call.start}`;
    const options = unwrapExpression(call.arguments?.[0], TYPE_AND_PARENS);
    const modern =
      importOf(module, unwrapExpression(call.callee, TYPE_AND_PARENS))!.source.endsWith(
        "/modern",
      ) ||
      (options?.type === "ObjectExpression" &&
        staticString(findProperty(options, "era")?.value) === "modern");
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
  options: AnyNode,
): AnyNode[] | undefined {
  if (options?.type !== "ObjectExpression") return undefined;
  const option = findProperty(options, "tools");
  if (!option || option.kind !== "init" || option.method) return undefined;
  let value = unwrapExpression(option.value, TYPE_AND_PARENS);
  // `tools: () => tools` lists the same array on every request.
  if (value?.type === "ArrowFunctionExpression" && value.expression)
    value = unwrapExpression(value.body, TYPE_AND_PARENS);
  const list = resolvedValue(modules, module, value);
  if (list?.node.type !== "ArrayExpression") return undefined;
  const tools: AnyNode[] = [];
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
  node: AnyNode,
): { module: ParsedModule; node: AnyNode } | undefined {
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
}

/** The runtime import an identifier resolves to in its module. */
function importOf(module: ParsedModule, identifier: AnyNode): ImportedBinding | undefined {
  const variable = module.references.get(identifier?.start)?.resolved;
  for (const definition of variable?.defs ?? []) {
    if (
      definition.type !== "ImportBinding" ||
      definition.parent.type !== "ImportDeclaration" ||
      definition.parent.importKind === "type"
    )
      continue;
    const node = definition.node as AnyNode;
    const source = (definition.parent as AnyNode).source.value;
    if (node.type === "ImportNamespaceSpecifier") return { source, imported: "*" };
    if (node.type === "ImportDefaultSpecifier") return { source, imported: "default" };
    if (node.type === "ImportSpecifier" && node.importKind !== "type")
      return { source, imported: specifierName(node.imported) };
  }
  return undefined;
}

function loadModule(
  modules: ProjectModules,
  file: string,
  displayPath?: string,
): ParsedModule | null {
  if (modules.byPath.has(file)) return modules.byPath.get(file)!;
  const text = modules.ctx.fs.readText(file);
  const program = text ? parseScript(file, text) : null;
  if (!text || (program as AnyNode)?.type !== "Program") {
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
        definition?.type === "FunctionName" &&
        definition.node.type === "FunctionDeclaration" &&
        !variable.references.some((reference) => reference.isWrite())
      )
        module.stableFunctions.add(definition.node.range[0]);
    }
  }
  walk(program, (node) => {
    if (node.type !== "VariableDeclaration" || node.kind !== "const") return;
    for (const declarator of node.declarations ?? []) {
      if (declarator.id?.type === "Identifier" && declarator.init)
        module.constants.set(declarator.id.start, declarator.init);
    }
  });
  for (const statement of (program as AnyNode).body ?? []) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration;
    if (declaration?.type === "FunctionDeclaration" && declaration.id?.name) {
      module.exportedConstants.set(declaration.id.name, declaration);
      continue;
    }
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations ?? []) {
      if (declarator.id?.type !== "Identifier" || !declarator.init) continue;
      module.exportedConstants.set(declarator.id.name, declarator.init);
    }
  }
  modules.byPath.set(file, module);
  return module;
}

interface ToolCall {
  call: AnyNode;
  library: McpLibrary;
  options: AnyNode;
  /** `registerTool(name, …)` carries the name as its first argument. */
  nameNode?: AnyNode;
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
  for (const statement of module.program.body ?? []) {
    if (statement.type === "ExportDefaultDeclaration")
      defaultExportCalls.add(unwrapExpression(statement.declaration, TYPE_AND_PARENS)?.start);
  }
  const calls: ToolCall[] = [];
  walk(module.program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    const binding = bindings.get(callee?.start);
    if (
      callee?.type === "Identifier" &&
      binding &&
      binding.library !== "@modelcontextprotocol/sdk"
    ) {
      const options = unwrapExpression(node.arguments?.[0], TYPE_AND_PARENS);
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
    const server =
      callee?.type === "MemberExpression" &&
      !callee.computed &&
      callee.property?.name === "registerTool" &&
      unwrapExpression(callee.object, TYPE_AND_PARENS)?.type === "Identifier"
        ? bindings.get(unwrapExpression(callee.object, TYPE_AND_PARENS)?.start)
        : undefined;
    if (server?.library === "@modelcontextprotocol/sdk") {
      const options = unwrapExpression(node.arguments?.[1], TYPE_AND_PARENS);
      if (options?.type === "ObjectExpression")
        calls.push({
          call: node,
          library: "@modelcontextprotocol/sdk",
          options,
          nameNode: node.arguments?.[0],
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
        const init = unwrapExpression<AnyNode>(definition.node.init, TYPE_AND_PARENS);
        const constructor =
          init?.type === "NewExpression"
            ? unwrapExpression(init.callee, TYPE_AND_PARENS)
            : undefined;
        const imported = scope.references.get(constructor)?.resolved;
        const sdkImport = imported?.defs.find(
          (item) =>
            item.type === "ImportBinding" &&
            item.parent.type === "ImportDeclaration" &&
            item.parent.importKind !== "type" &&
            item.node.type === "ImportSpecifier" &&
            item.node.importKind !== "type" &&
            specifierName(item.node.imported) === "McpServer" &&
            isSdkServerImport(item.parent.source.value),
        );
        if (sdkImport)
          found.set(identifier.range[0], {
            library: "@modelcontextprotocol/sdk",
            source: (sdkImport.parent as AnyNode).source.value,
            server: `${module.file}#${definition.name.range[0]}`,
          });
      }
      if (
        definition.type !== "ImportBinding" ||
        definition.parent.type !== "ImportDeclaration" ||
        definition.parent.importKind === "type" ||
        definition.node.type !== "ImportSpecifier" ||
        definition.node.importKind === "type"
      )
        continue;
      const source = definition.parent.source.value;
      const library = libraryForImport(source, specifierName(definition.node.imported));
      if (library) found.set(identifier.range[0], { library, source });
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
  const range = (node: AnyNode) =>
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
  const literalName = staticString(nameNode);
  const name: McpStaticValue | undefined =
    literalName !== undefined
      ? {
          value: literalName,
          source: "literal",
          range: range(unwrapExpression(nameNode, TYPE_AND_PARENS)),
        }
      : !nameNode && discovered
        ? { value: fileToolName(found.library, fileName, toolPath), source: "file", range: callee }
        : undefined;

  const titleNode = property("title")?.value;
  const literalTitle = staticString(titleNode);
  const title: McpStaticValue | undefined =
    literalTitle !== undefined
      ? {
          value: literalTitle,
          source: "literal",
          range: range(unwrapExpression(titleNode, TYPE_AND_PARENS)),
        }
      : !titleNode && discovered && found.library !== "@vite-hub/mcp"
        ? { value: titleCase(fileName), source: "file", range: callee }
        : undefined;

  const annotationsProperty = property("annotations");
  let annotations: McpToolAnnotations = { state: "absent" };
  if (found.options.properties?.some((item: AnyNode) => item.type === "SpreadElement")) {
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
      ? found.call.arguments?.[2]
      : outputProperty(found.options, "handler");
  const descriptionNode = property("description")?.value;
  const literalDescription = staticString(descriptionNode);
  const optionsSpread = found.options.properties?.some(
    (item: AnyNode) => item.type === "SpreadElement",
  );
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
      literalDescription !== undefined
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

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const MAX_HELPER_DEPTH = 2;

interface IndentedJsonSite {
  anchor: AnyNode;
  module: ParsedModule;
  node: AnyNode;
  source: McpIndentedJsonSource;
}

const TOOLKIT_IMPORT = /^@nuxtjs\/mcp-toolkit(?:\/|$)/;
const NUXT_TOOL_RESULT_IMPORT = /^(?:@nuxtjs\/mcp-toolkit(?:\/server)?|#imports)$/;
const ARRAY_RESULT_METHODS = new Set(["map", "filter", "flatMap"]);

type OutputPosition = "result" | "content" | "block" | "text";

function findIndentedJsonOutput(
  modules: ProjectModules,
  module: ParsedModule,
  handler: AnyNode,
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
  const autoImports = nuxtToolkit || library === "nitro-mcp-toolkit";
  const resolveModule = library === "@vite-hub/mcp" ? resolveViteModule : resolveRelativeModule;
  const resolveBinding = (current: ParsedModule, identifier: AnyNode) =>
    resolveIdentifier(modules, current, identifier, autoImports, resolveModule);

  function readFunction(
    current: ParsedModule,
    node: AnyNode,
    position: OutputPosition,
    depth: number,
    anchor?: AnyNode,
  ) {
    const fn = unwrapExpression(node, TYPE_AND_PARENS);
    if (!FUNCTION_TYPES.has(fn?.type) || fn.generator || !fn.body) return;
    if (fn.body.type !== "BlockStatement") {
      readValue(current, fn.body, position, depth, anchor);
    } else {
      visitReturns(fn.body, (value) => readValue(current, value, position, depth, anchor));
    }
  }

  function readValue(
    current: ParsedModule,
    expression: AnyNode,
    position: OutputPosition,
    depth: number,
    anchor?: AnyNode,
  ) {
    const node = unwrapExpression(expression, TYPE_AND_PARENS);
    const read = (child: AnyNode, next = position) =>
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
      if (staticString(outputProperty(node, "type")) === "text")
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
      const envelope = unwrapExpression(node.arguments?.[0], TYPE_AND_PARENS);
      if (envelope?.type === "ObjectExpression")
        read(outputProperty(envelope, "content"), "content");
      return;
    }
    if (callee?.type !== "Identifier" || depth >= MAX_HELPER_DEPTH) return;
    const target = resolveBinding(current, callee);
    if (!("reason" in target))
      readFunction(target.module, target.node, position, depth + 1, anchor ?? node);
  }

  const value = unwrapExpression(handler, TYPE_AND_PARENS);
  if (value?.type === "Identifier") {
    const target = resolveBinding(module, value);
    if (!("reason" in target)) readFunction(target.module, target.node, "result", 0, value);
  } else {
    readFunction(module, value, "result", 0);
  }
  return found;
}

interface ObjectReturnSite {
  /** The call in the tool's file that leads to a helper's return. */
  anchor?: AnyNode;
  module: ParsedModule;
  node: AnyNode;
  explicit: boolean;
}

/** Object literals the handler returns, following helper calls like `findIndentedJsonOutput`. */
function findObjectReturns(
  modules: ProjectModules,
  module: ParsedModule,
  handler: AnyNode,
  tool: ToolCall,
): ObjectReturnSite[] {
  const found: ObjectReturnSite[] = [];
  const { library } = tool;
  const autoImports = library === "@nuxtjs/mcp-toolkit" || library === "nitro-mcp-toolkit";
  const resolveModule = library === "@vite-hub/mcp" ? resolveViteModule : resolveRelativeModule;
  const resolveBinding = (current: ParsedModule, identifier: AnyNode) =>
    resolveIdentifier(modules, current, identifier, autoImports, resolveModule);
  const visited = new Set<AnyNode>();

  function readFunction(current: ParsedModule, node: AnyNode, depth: number, anchor?: AnyNode) {
    const fn = unwrapExpression(node, TYPE_AND_PARENS);
    if (!FUNCTION_TYPES.has(fn?.type) || fn.generator || !fn.body || visited.has(fn)) return;
    visited.add(fn);
    if (fn.body.type !== "BlockStatement") readValue(current, fn.body, depth, false, anchor);
    else visitReturns(fn.body, (value) => readValue(current, value, depth, false, anchor));
  }

  function readValue(
    current: ParsedModule,
    expression: AnyNode,
    depth: number,
    explicit: boolean,
    anchor?: AnyNode,
  ) {
    const node = unwrapExpression(expression, TYPE_AND_PARENS);
    const read = (child: AnyNode, wrapped = explicit) =>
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
          read(node.arguments?.[0], true);
          return;
        }
        if (callee?.type !== "Identifier" || depth >= MAX_HELPER_DEPTH) return;
        const target = resolveBinding(current, callee);
        if (!("reason" in target))
          readFunction(target.module, target.node, depth + 1, anchor ?? node);
      }
    }
  }

  const value = unwrapExpression(handler, TYPE_AND_PARENS);
  if (value?.type === "Identifier") {
    const target = resolveBinding(module, value);
    if (!("reason" in target)) readFunction(target.module, target.node, 0, value);
  } else {
    readFunction(module, value, 0);
  }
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

function staticResultValue(module: ParsedModule, expression: AnyNode): { value: unknown } | null {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (node?.type === "Literal" && !node.regex) return { value: node.value };
  if (node?.type === "UnaryExpression" && node.operator === "void") return { value: undefined };
  if (
    node?.type === "Identifier" &&
    node.name === "undefined" &&
    !module.references.get(node.start)?.resolved
  )
    return { value: undefined };
  return null;
}

function returnShape(module: ParsedModule, expression: AnyNode): McpReturnShape {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (node?.type === "ObjectExpression") return "object";
  if (node?.type === "TemplateLiteral") return "primitive";
  if (node?.type === "Literal") return node.regex ? "unknown" : "primitive";
  if (node?.type === "Identifier" && node.name !== "undefined") {
    const init = stableLocalInitializer(module, node);
    return init ? returnShape(module, init) : "unknown";
  }
  const shape = valueShape(module, node);
  return shape === "array" || shape === "empty-array" ? "array" : "unknown";
}

/** The handler as a function in the tool's own file, inline or bound to a `const`. */
function sameModuleFunction(module: ParsedModule, handler: AnyNode): AnyNode {
  let value = unwrapExpression(handler, TYPE_AND_PARENS);
  if (value?.type === "Identifier") {
    const variable = module.references.get(value.start)?.resolved;
    const definition = variable?.defs.length === 1 ? variable.defs[0] : undefined;
    if (definition?.type === "FunctionName" && module.stableFunctions.has(definition.node.range[0]))
      value = definition.node;
    else if (definition?.type === "Variable" && definition.parent.kind === "const")
      value = unwrapExpression(module.constants.get(definition.name.range[0]), TYPE_AND_PARENS);
    else return undefined;
  }
  return FUNCTION_TYPES.has(value?.type) && value.body ? value : undefined;
}

function firstParameterPattern(
  fn: AnyNode,
  range: (node: AnyNode) => SourceRange,
): McpToolDefinition["firstParameterPattern"] {
  let parameter = fn?.params?.[0];
  if (parameter?.type === "AssignmentPattern") parameter = parameter.left;
  if (parameter?.type !== "ObjectPattern") return undefined;
  const keys: string[] = [];
  for (const item of parameter.properties ?? []) {
    if (item.type === "RestElement") keys.push("...");
    else if (!item.computed && item.key?.type === "Identifier") keys.push(item.key.name);
    else {
      const key = staticString(item.key);
      keys.push(key ?? "[computed]");
    }
  }
  return { keys, range: range(parameter) };
}

const H3_ERROR_SOURCES =
  /^(?:h3|nitro|nitro\/h3|nitro\/runtime|nitropack|nitropack\/runtime|#imports)$/;

/** `throw createError()` and `throw new HTTPError()` the handler body reaches, outside a `try`. */
function findHttpErrorThrows(
  module: ParsedModule,
  fn: AnyNode,
): Array<{ node: AnyNode; kind: McpHttpErrorThrow["kind"] }> {
  const found: Array<{ node: AnyNode; kind: McpHttpErrorThrow["kind"] }> = [];
  const isH3 = (identifier: AnyNode, name: string) => {
    if (identifier?.type !== "Identifier" || identifier.name !== name) return false;
    const reference = module.references.get(identifier.start);
    if (!reference) return false;
    if (!reference.resolved) return true;
    const binding = importOf(module, identifier);
    return binding?.imported === name && H3_ERROR_SOURCES.test(binding.source);
  };
  const visit = (node: AnyNode) => {
    if (!node || typeof node !== "object" || typeof node.type !== "string") return;
    if (FUNCTION_TYPES.has(node.type) || node.type === "ClassBody") return;
    if (node.type === "TryStatement") {
      if (!node.handler) visit(node.block);
      visit(node.handler?.body);
      visit(node.finalizer);
      return;
    }
    if (node.type === "ThrowStatement") {
      const error = unwrapExpression(node.argument, TYPE_AND_PARENS);
      if (
        error?.type === "CallExpression" &&
        isH3(unwrapExpression(error.callee, TYPE_AND_PARENS), "createError")
      )
        found.push({ node: error, kind: "createError" });
      else if (
        error?.type === "NewExpression" &&
        isH3(unwrapExpression(error.callee, TYPE_AND_PARENS), "HTTPError")
      )
        found.push({ node: error, kind: "HTTPError" });
      return;
    }
    for (const key of getNodeVisitorKeys(node)) {
      const value = node[key];
      if (Array.isArray(value)) for (const child of value) visit(child);
      else visit(value);
    }
  };
  if (fn.body.type === "BlockStatement") visit(fn.body);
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
function readSchemaCall(module: ParsedModule, expression: AnyNode): SchemaCall | undefined {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (node?.type !== "CallExpression") return undefined;
  const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
  if (callee?.type === "MemberExpression" && !callee.computed) {
    const receiver = unwrapExpression(callee.object, TYPE_AND_PARENS);
    const method = callee.property?.name;
    // `z.toJSONSchema(schema)` and `schema.toJsonSchema()` already return plain JSON Schema.
    if (JSON_SCHEMA_CONVERTERS.has(method)) return undefined;
    if (receiver?.type === "CallExpression") {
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
    if (receiver?.type !== "Identifier") return undefined;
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
  if (callee?.type !== "Identifier") return undefined;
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
  call: AnyNode,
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
      const inner = readSchemaCall(module, call.arguments?.[0]);
      shape = inner?.vendor === "valibot" ? inner.shape : "unknown";
      if (inner?.vendor === "valibot" && inner.valibotObject)
        return { vendor, source, factory, shape, module, valibotObject: inner.valibotObject };
    } else if (base === "object") {
      const entries = unwrapExpression(call.arguments?.[0], TYPE_AND_PARENS);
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
    unwrapExpression(call.arguments?.[0], TYPE_AND_PARENS)?.type === "ObjectExpression"
  )
    shape = "object";
  return { vendor, source, factory, shape, module };
}

const JSON_SCHEMA_PRIMITIVES = new Set(["string", "number", "integer", "boolean", "null"]);

function readSchema(
  modules: ProjectModules,
  module: ParsedModule,
  expression: AnyNode,
  definition?: { module: ParsedModule; node: AnyNode },
): McpSchema | undefined {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (!node) return undefined;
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
    const literal = staticString(type);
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
    const version = (manifest as { version?: unknown } | null)?.version;
    if (typeof version === "string") return version;
    if (directory === modules.root || !directory.startsWith(modules.root)) return undefined;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** Keys of an object literal, or undefined when a spread or computed key hides one. */
function staticKeys(object: AnyNode): string[] | undefined {
  const keys: string[] = [];
  for (const item of object.properties ?? []) {
    if (item.type !== "Property") return undefined;
    const key =
      !item.computed && item.key.type === "Identifier" ? item.key.name : staticString(item.key);
    if (key === undefined) return undefined;
    keys.push(key);
  }
  return keys;
}

function isPlainToolkitObject(module: ParsedModule, node: AnyNode, library: McpLibrary): boolean {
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
    staticString(outputProperty(node, "resultType")) !== "complete"
  )
    return false;
  return (
    !keys.includes("content") || valueShape(module, outputProperty(node, "content")) === "non-array"
  );
}

function stableLocalInitializer(module: ParsedModule, identifier: AnyNode): AnyNode {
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
}

type ValueShape = "array" | "empty-array" | "non-array" | "unknown";

function valueShape(module: ParsedModule, expression: AnyNode): ValueShape {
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
        callee?.type === "MemberExpression" &&
        !callee.computed &&
        ARRAY_RESULT_METHODS.has(callee.property?.name) &&
        FUNCTION_TYPES.has(unwrapExpression(node.arguments?.[0], TYPE_AND_PARENS)?.type)
      ) {
        const receiver = valueShape(module, callee.object);
        if (receiver === "array" || receiver === "empty-array") return receiver;
      }
    }
  }
  return "unknown";
}

function isCompactJsonLiteral(expression: AnyNode): boolean {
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

function isToolkitJsonResult(modules: ProjectModules, module: ParsedModule, callee: AnyNode) {
  if (callee?.type !== "Identifier") return false;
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
  return reference?.resolved?.defs.some(
    (definition) =>
      definition.type === "ImportBinding" &&
      definition.parent.type === "ImportDeclaration" &&
      definition.parent.importKind !== "type" &&
      TOOLKIT_IMPORT.test(definition.parent.source.value) &&
      definition.node.type === "ImportSpecifier" &&
      definition.node.importKind !== "type" &&
      specifierName(definition.node.imported) === "jsonResult",
  );
}

/** `jsonResult(data)` and `jsonResult(data, true)`; any other second argument is not read. */
function isPrettyJsonResult(call: AnyNode): boolean {
  const args = call.arguments ?? [];
  if (!args.length || args.some((argument: AnyNode) => argument.type === "SpreadElement"))
    return false;
  const pretty = unwrapExpression(args[1], TYPE_AND_PARENS);
  return pretty === undefined || (pretty.type === "Literal" && pretty.value === true);
}

/** `toolResult()` from nitro-mcp-toolkit, or from @nuxtjs/mcp-toolkit 1.x, which re-exports it. */
function isNitroToolResult(module: ParsedModule, callee: AnyNode, nuxtToolkit: boolean): boolean {
  if (callee?.type !== "Identifier") return false;
  const reference = module.references.get(callee.start);
  if (reference && !reference.resolved) return nuxtToolkit && callee.name === "toolResult";
  return !!reference?.resolved?.defs.some(
    (definition) =>
      definition.type === "ImportBinding" &&
      definition.parent.type === "ImportDeclaration" &&
      definition.parent.importKind !== "type" &&
      (definition.parent.source.value === "nitro-mcp-toolkit" ||
        (nuxtToolkit && NUXT_TOOL_RESULT_IMPORT.test(definition.parent.source.value))) &&
      definition.node.type === "ImportSpecifier" &&
      definition.node.importKind !== "type" &&
      specifierName(definition.node.imported) === "toolResult",
  );
}

function hasLiteralIndent(call: AnyNode): boolean {
  const indent = unwrapExpression(call.arguments?.[2], TYPE_AND_PARENS);
  return (
    indent?.type === "Literal" &&
    (typeof indent.value === "number" ? indent.value >= 1 : !!staticString(indent)) &&
    !call.arguments.slice(0, 3).some((argument: AnyNode) => argument.type === "SpreadElement")
  );
}

function isJsonStringify(module: ParsedModule, callee: AnyNode): boolean {
  const value = unwrapExpression(callee, TYPE_AND_PARENS);
  const receiver = unwrapExpression(value?.object, TYPE_AND_PARENS);
  const reference = module.references.get(receiver?.start);
  return (
    value?.type === "MemberExpression" &&
    !value.computed &&
    receiver?.type === "Identifier" &&
    receiver.name === "JSON" &&
    value.property?.name === "stringify" &&
    reference !== undefined &&
    !reference.resolved
  );
}

function visitReturns(node: AnyNode, visit: (value: AnyNode) => void) {
  if (!node || FUNCTION_TYPES.has(node.type)) return;
  if (node.type === "ReturnStatement") {
    visit(node.argument);
    return;
  }
  for (const key of getNodeVisitorKeys(node)) {
    const value = node[key];
    if (Array.isArray(value)) for (const child of value) visitReturns(child, visit);
    else visitReturns(value, visit);
  }
}

function outputProperty(object: AnyNode, key: string): AnyNode {
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const item = object.properties[index];
    if (item.type !== "Property") return undefined;
    const name =
      !item.computed && item.key.type === "Identifier" ? item.key.name : staticString(item.key);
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
  node: AnyNode,
  depth: number,
): ResolvedObject {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  if (depth > MAX_SPREAD_DEPTH) return { reason: "The annotations spread objects too deeply." };
  if (value?.type === "Identifier") {
    const target = resolveIdentifier(modules, module, value);
    if ("reason" in target) return target;
    const resolved = resolveObject(modules, target.module, target.node, depth + 1);
    if ("reason" in resolved) return resolved;
    return {
      values: resolved.values,
      spreads: [`${value.name} (${target.module.displayPath})`, ...resolved.spreads],
    };
  }
  if (value?.type !== "ObjectExpression")
    return { reason: "The annotations are not an object literal Doctor can read." };
  const values = new Map<string, AnnotationValue>();
  const spreads: string[] = [];
  for (const item of value.properties ?? []) {
    if (item.type === "SpreadElement") {
      const resolved = resolveObject(modules, module, item.argument, depth + 1);
      if ("reason" in resolved) return resolved;
      for (const [key, value] of resolved.values) values.set(key, value);
      spreads.push(...resolved.spreads);
      continue;
    }
    if (item.type !== "Property" || item.computed)
      return { reason: "The annotations use a computed key." };
    const key = item.key?.type === "Identifier" ? item.key.name : staticString(item.key);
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
  node: AnyNode,
  depth: number,
): AnnotationValue {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  if (!value || depth > MAX_SPREAD_DEPTH) return { state: "unknown" };
  const string = staticString(value);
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
    [
      "ObjectExpression",
      "ArrayExpression",
      "FunctionExpression",
      "ArrowFunctionExpression",
    ].includes(value.type)
  )
    return { state: "invalid" };
  return { state: "unknown" };
}

function resolveIdentifier(
  modules: ProjectModules,
  module: ParsedModule,
  identifier: AnyNode,
  autoImports = true,
  resolveModule = resolveRelativeModule,
): { module: ParsedModule; node: AnyNode } | { reason: string } {
  const name = identifier.name;
  const reference = module.references.get(identifier.start);
  if (!reference) return { reason: `Doctor can't read the binding of \`${name}\`.` };
  if (reference.resolved) {
    for (const definition of reference.resolved.defs) {
      if (
        definition.type === "FunctionName" &&
        module.stableFunctions.has(definition.node.range[0])
      )
        return { module, node: definition.node };
      if (definition.type === "Variable" && definition.parent.kind === "const") {
        const local = module.constants.get(definition.name.range[0]);
        if (local) return { module, node: local };
      }
      if (
        definition.type === "ImportBinding" &&
        definition.parent.type === "ImportDeclaration" &&
        definition.parent.importKind !== "type" &&
        definition.node.type === "ImportSpecifier" &&
        definition.node.importKind !== "type"
      ) {
        const source = definition.parent.source.value;
        const file = resolveModule(modules.ctx, module.file, source);
        const target = file ? loadModule(modules, file) : null;
        const node = target?.exportedConstants.get(specifierName(definition.node.imported));
        if (target && node && isStableExport(target, node)) return { module: target, node };
        return { reason: `Doctor can't read \`${name}\` from \`${source}\`.` };
      }
    }
    return { reason: `Doctor can't read the binding of \`${name}\`.` };
  }
  const candidates = (autoImports && autoImportedConstants(modules).get(name)) || [];
  const [candidate] = candidates;
  if (candidates.length === 1 && candidate && isStableExport(candidate.module, candidate.node))
    return candidate;
  return {
    reason:
      candidates.length > 1
        ? `\`${name}\` is exported from ${candidates.length} auto-imported files.`
        : `Doctor can't find where \`${name}\` is declared.`,
  };
}

function isStableExport(module: ParsedModule, node: AnyNode): boolean {
  return node.type !== "FunctionDeclaration" || module.stableFunctions.has(node.start);
}

/** Nitro and Nuxt auto-import exports from `utils` directories, so unbound names resolve there. */
function autoImportedConstants(modules: ProjectModules) {
  if (modules.autoImported) return modules.autoImported;
  const index = new Map<string, Array<{ module: ParsedModule; node: AnyNode }>>();
  for (const entry of modules.scanned) {
    if (!AUTO_IMPORT_UTIL.test(entry.displayPath)) continue;
    const text = modules.ctx.fs.readText(entry.path);
    if (!text?.includes("export")) continue;
    const module = loadModule(modules, entry.path, entry.displayPath);
    for (const [exported, node] of module?.exportedConstants ?? []) {
      index.set(exported, [...(index.get(exported) ?? []), { module: module!, node }]);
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

function findProperty(object: AnyNode, key: string): AnyNode {
  return object.properties?.find(
    (item: AnyNode) =>
      item.type === "Property" &&
      !item.computed &&
      (item.key?.name === key || item.key?.value === key),
  );
}

function specifierName(node: AnyNode): string {
  return node?.type === "Identifier" ? node.name : node?.value;
}

function staticString(node: AnyNode): string | undefined {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  if (value?.type === "Literal" && typeof value.value === "string") return value.value;
  if (value?.type === "TemplateLiteral" && value.expressions?.length === 0)
    return value.quasis?.[0]?.value?.cooked ?? undefined;
  return undefined;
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

function walk(node: AnyNode, visit: (node: AnyNode) => void) {
  if (!node || typeof node !== "object" || typeof node.type !== "string") return;
  visit(node);
  for (const key of getNodeVisitorKeys(node)) {
    const value = node[key];
    if (Array.isArray(value)) for (const child of value) walk(child, visit);
    else walk(value, visit);
  }
}
