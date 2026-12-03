// Reads MCP tool definitions and their server registrations from project source.
import { basename, relative } from "pathe";
import { minVersion, valid } from "semver";
import type { RuleContext, SourceRange } from "../../../../core/index.js";
import { projectWorkspacePackages } from "../../../../core/internal/applicability.js";
// oxlint-disable-next-line no-restricted-imports -- walks the project tree, so MCP Rules declare cacheScope "none".
import { selectScanFiles } from "../../../../core/internal/source-inventory.js";
import type { CallExpression } from "oxc-parser";
import {
  type Node,
  propertyName,
  scopeNode,
  staticString,
  TYPE_AND_PARENS,
  unwrapExpression,
  walk,
  isFunctionNode,
} from "../../../../core/ast.js";
import type {
  AnnotationValue,
  McpLibrary,
  McpStaticValue,
  McpToolAnnotations,
  McpToolDefinition,
} from "../shared.js";
import {
  definitionImport,
  findProperty,
  type FunctionNode,
  importOf,
  installedVersion,
  loadModule,
  type ModuleNode,
  outputProperty,
  type ParsedModule,
  type ProjectModules,
  resolveIdentifier,
  SCRIPT_FILE,
  type ToolCall,
} from "./modules.js";
import {
  findHttpErrorThrows,
  findIndentedJsonOutput,
  findObjectReturns,
  hasToolkitJsonResultAutoImport,
  toolReturn,
} from "./output.js";
import { readSchema } from "./schemas.js";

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

const TOOL_CALLEES = /\b(?:defineMcpTool|defineTool|registerTool)\b/;
const MAX_SPREAD_DEPTH = 4;

export async function readMcpTools(ctx: RuleContext): Promise<McpToolDefinition[]> {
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
  return isFunctionNode(value) && value.body ? value : undefined;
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
    else keys.push(propertyName(item, TYPE_AND_PARENS) ?? "[computed]");
  }
  return { keys, range: range(parameter) };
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
    const key = propertyName(item, TYPE_AND_PARENS);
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
