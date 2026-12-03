// What a tool handler returns: indented JSON text, result objects and HTTP error throws.
import { scanExports } from "unimport";
import { isTransformedNitroFile } from "../../../../core/internal/auto-import-edges.js";
import type { CallExpression, Expression, ObjectExpression } from "oxc-parser";
import {
  type Node,
  type NodeOf,
  staticString,
  TYPE_AND_PARENS,
  unwrapExpression,
  walk,
  isFunctionNode,
} from "../../../../core/ast.js";
import type {
  McpHttpErrorThrow,
  McpIndentedJsonSource,
  McpLibrary,
  McpReturnShape,
  McpToolReturn,
} from "../shared.js";
import {
  AUTO_IMPORT_UTIL,
  definitionImport,
  type FunctionNode,
  importOf,
  outputProperty,
  type ParsedModule,
  type ProjectModules,
  resolveIdentifier,
  resolveRelativeModule,
  resolveViteModule,
  stableLocalInitializer,
  staticKeys,
  type ToolCall,
  visitReturns,
} from "./modules.js";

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

export function findIndentedJsonOutput(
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
    if (!isFunctionNode(fn) || fn.generator || !fn.body) return;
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
export function findObjectReturns(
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
    if (!isFunctionNode(fn) || fn.generator || !fn.body || visited.has(fn)) return;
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

export function toolReturn(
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

const H3_ERROR_SOURCES =
  /^(?:h3|nitro|nitro\/h3|nitro\/runtime|nitropack|nitropack\/runtime|#imports)$/;

/** `throw createError()` and `throw new HTTPError()` the handler body reaches, outside a `try`. */
export function findHttpErrorThrows(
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
      if (isFunctionNode(node) || node.type === "ClassBody") return false;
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
        isFunctionNode(unwrapExpression(node.arguments.at(0), TYPE_AND_PARENS))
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

export async function hasToolkitJsonResultAutoImport(modules: ProjectModules): Promise<boolean> {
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
