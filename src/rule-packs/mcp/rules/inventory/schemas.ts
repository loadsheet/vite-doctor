// Reads the JSON type an MCP tool's input or output schema advertises.
import type { CallExpression } from "oxc-parser";
import {
  type Node,
  staticString,
  TYPE_AND_PARENS,
  unwrapExpression,
} from "../../../../core/ast.js";
import type { McpSchema, McpSchemaShape, McpSchemaVendor } from "../shared.js";
import {
  importOf,
  installedVersion,
  type ModuleNode,
  outputProperty,
  type ParsedModule,
  type ProjectModules,
  resolveIdentifier,
} from "./modules.js";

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

export function readSchema(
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
