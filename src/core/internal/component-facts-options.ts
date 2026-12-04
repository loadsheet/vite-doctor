// Reads the options object of a component, `export default { ... }` or `defineOptions({ ... })`,
// and the static JSON a `doctor` option spells.
import type { ObjectPropertyKind, Program } from "oxc-parser";

import {
  propertyName,
  scopeNode,
  staticString,
  TYPE_AND_PARENS,
  unwrapExpression,
} from "../ast.js";
import type { Node, NodeOf } from "../ast.js";
import type { DoctorComponentOption } from "../primitives.js";
import type { RangeOf } from "./component-facts.js";
import { analyzeScriptProgram } from "./script-scope.js";

export type OptionRead = "absent" | "unknown" | { value: Node };
/** What `findOption` found: the winning value, and a later part that may replace it. */
export interface OptionLookup {
  value?: Node;
  /** Present when the options, or a spread or computed key in them, cannot be read statically. */
  unknown?: Node | null;
}
type StaticJson = { value: unknown } | { unreadable: Node };

/**
 * The name a key spells without computing it: `a` and `"a"`. Unlike `propertyName` in core/ast.ts,
 * `["a"]` has none here.
 */
export function plainKey(node: Node): string | undefined {
  return "computed" in node && node.computed ? undefined : propertyName(node);
}

/** The key of an options property: `plainKey`, and a computed literal such as `["a"]` too. */
export function optionKey(property: ObjectPropertyKind): string | undefined {
  if (property.type === "Property" && property.computed && property.key.type === "Literal")
    return String(property.key.value);
  return plainKey(property);
}

/** The options object a component declares: the argument of `defineComponent()`, or the value. */
export function componentOptions(declaration: Node | null | undefined): Node | undefined {
  const options = unwrapExpression(declaration, TYPE_AND_PARENS) ?? undefined;
  return options?.type === "CallExpression" &&
    options.callee.type === "Identifier" &&
    options.callee.name === "defineComponent"
    ? options.arguments.at(0)
    : options;
}

export function readOption(options: Node | null | undefined, name: string): OptionRead {
  const result = findOption(options, name);
  return "unknown" in result ? "unknown" : result.value ? { value: result.value } : "absent";
}

/** The last property of `options` named `name`, looking through spreads. */
export function findOption(options: Node | null | undefined, name: string): OptionLookup {
  const object = unwrapExpression(options, TYPE_AND_PARENS);
  if (object?.type !== "ObjectExpression") return { unknown: object };
  let unknown: Node | undefined;
  for (const property of object.properties.toReversed()) {
    if (property.type === "SpreadElement") {
      const spread = findOption(property.argument, name);
      if ("unknown" in spread) unknown ??= spread.unknown ?? property;
      if (spread.value) return unknown ? { value: spread.value, unknown } : { value: spread.value };
      continue;
    }
    const key = optionKey(property);
    if (key === name)
      return unknown ? { value: property.value, unknown } : { value: property.value };
    if (property.computed && key === undefined) unknown ??= property;
  }
  return unknown ? { unknown } : {};
}

export function readDoctorOption(node: Node, rangeOf: RangeOf): DoctorComponentOption {
  const range = rangeOf(node.start, node.end);
  const read = staticJson(node);
  return "unreadable" in read
    ? { range, unreadable: rangeOf(read.unreadable.start, read.unreadable.end), cause: "computed" }
    : { range, value: read.value };
}

function staticJson(input: Node): StaticJson {
  const node = unwrapExpression(input, TYPE_AND_PARENS);
  // Regex and bigint literals are not JSON; only they carry these properties.
  if (node.type === "Literal" && !("regex" in node) && !("bigint" in node))
    return { value: node.value };
  if (node.type === "TemplateLiteral" && !node.expressions.length)
    return { value: staticString(node) };
  if (
    node.type === "UnaryExpression" &&
    node.operator === "-" &&
    node.argument.type === "Literal" &&
    typeof node.argument.value === "number"
  )
    return { value: -node.argument.value };
  if (node.type === "ArrayExpression") {
    const value: unknown[] = [];
    for (const element of node.elements) {
      if (!element || element.type === "SpreadElement") return { unreadable: element ?? node };
      const item = staticJson(element);
      if ("unreadable" in item) return item;
      value.push(item.value);
    }
    return { value };
  }
  if (node.type === "ObjectExpression") {
    const value: Record<string, unknown> = {};
    for (const property of node.properties) {
      const key = optionKey(property);
      if (
        property.type === "SpreadElement" ||
        key === undefined ||
        property.kind !== "init" ||
        property.method
      )
        return { unreadable: property };
      const item = staticJson(property.value);
      if ("unreadable" in item) return item;
      value[key] = item.value;
    }
    return { value };
  }
  return { unreadable: node };
}

/** The object a `components` option names: written inline, or a `const` object literal. */
export function localComponentRegistry(
  program: Program | null,
  value: Node | null | undefined,
): NodeOf<"ObjectExpression"> | undefined {
  if (value?.type === "ObjectExpression") return value;
  if (value?.type !== "Identifier" || !program) return undefined;
  const { scopes } = analyzeScriptProgram(program, "module");
  for (const scope of scopes) {
    const variable = scope.references.find(
      (reference) => scopeNode(reference.identifier) === value,
    )?.resolved;
    if (!variable || variable.defs.length !== 1) continue;
    const definition = variable.defs[0];
    const init = definition.type === "Variable" ? scopeNode(definition.node.init) : undefined;
    if (
      definition.type === "Variable" &&
      definition.parent.kind === "const" &&
      definition.node.id.type === "Identifier" &&
      init?.type === "ObjectExpression" &&
      variable.references.every(
        (reference) => reference.init === true || scopeNode(reference.identifier) === value,
      )
    )
      return init;
  }
  return undefined;
}
