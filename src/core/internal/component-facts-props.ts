// Reads the declaration macros of `<script setup>`: props, emits and models.
import type { BindingPattern, CallExpression, TSSignature } from "oxc-parser";

import { TYPE_AND_PARENS, staticString, unwrapExpression } from "../ast.js";
import type { Node, NodeOf } from "../ast.js";
import type { ComponentFacts, ComponentPropFact } from "../primitives.js";
import { camelize } from "./component-facts.js";
import type { RangeOf } from "./component-facts.js";
import { findOption, plainKey, readOption } from "./component-facts-options.js";

export type IsGlobal = (name: string) => boolean;
type OmittedValue = ComponentPropFact["omittedValue"];
type TypeDeclaration = NodeOf<"TSInterfaceDeclaration" | "TSTypeAliasDeclaration">;
/** The type aliases and interfaces of a file by name; a name declared twice has `undefined`. */
export type TypeTable = Map<string, TypeDeclaration | undefined>;

const DECLARATION_MACROS = new Set([
  "defineProps",
  "defineEmits",
  "defineModel",
  "defineOptions",
  "defineSlots",
  "withDefaults",
]);
const PROP_CONSTRUCTORS = new Set([
  "Array",
  "Boolean",
  "Date",
  "Function",
  "Number",
  "Object",
  "String",
  "Symbol",
  "BigInt",
]);

/** Whether `call` calls the plain identifier `name`, as in `defineProps()`. */
export function callsIdentifier(call: CallExpression, name: string): boolean {
  return call.callee.type === "Identifier" && call.callee.name === name;
}

/** Reads a top-level macro statement; `false` when the statement is code of the component's own. */
export function readMacroStatement(
  facts: ComponentFacts,
  statement: Node,
  types: TypeTable,
  rangeOf: RangeOf,
  isGlobal: IsGlobal,
): boolean {
  if (statement.type === "ExpressionStatement")
    return readMacroCall(facts, statement.expression, undefined, types, rangeOf, isGlobal);
  if (statement.type !== "VariableDeclaration") return false;
  let recognized = false;
  let allRecognized = true;
  for (const declarator of statement.declarations) {
    const handled = readMacroCall(facts, declarator.init, declarator.id, types, rangeOf, isGlobal);
    recognized ||= handled;
    allRecognized &&= handled;
  }
  return recognized && allRecognized;
}

function readMacroCall(
  facts: ComponentFacts,
  call: Node | null | undefined,
  id: BindingPattern | undefined,
  types: TypeTable,
  rangeOf: RangeOf,
  isGlobal: IsGlobal,
): boolean {
  if (call?.type !== "CallExpression" || call.callee.type !== "Identifier") return false;
  const name = call.callee.name;
  if (!DECLARATION_MACROS.has(name)) return false;
  if (name === "withDefaults") {
    const inner = call.arguments.at(0);
    if (inner?.type !== "CallExpression" || !callsIdentifier(inner, "defineProps")) return false;
    const defaults = call.arguments.at(1);
    readProps(facts, inner, id, types, rangeOf, isGlobal, defaults);
    if (defaults && defaults.type !== "ObjectExpression") facts.props = undefined;
    return true;
  }
  if (name === "defineProps") {
    readProps(facts, call, id, types, rangeOf, isGlobal);
    return true;
  }
  if (name === "defineEmits") {
    if (id?.type === "Identifier") facts.emitBinding = id.name;
    else if (id) return false;
    facts.emits = readEmits(call, types);
    return true;
  }
  if (name === "defineModel") {
    const first = call.arguments.at(0);
    const modelName =
      first?.type === "Literal" && typeof first.value === "string" ? first.value : "modelValue";
    const options = first?.type === "ObjectExpression" ? first : call.arguments.at(1);
    facts.models.push({
      name: modelName,
      binding: id?.type === "Identifier" ? id.name : undefined,
      default: hasProperty(options, "default"),
      range: rangeOf(call.start, call.end),
    });
  }
  return true;
}

function readProps(
  facts: ComponentFacts,
  call: CallExpression,
  id: BindingPattern | undefined,
  types: TypeTable,
  rangeOf: RangeOf,
  isGlobal: IsGlobal,
  defaults?: Node,
): void {
  const typeArgument = call.typeArguments?.params.at(0);
  facts.props = typeArgument
    ? propsFromType(typeArgument, types, rangeOf, isGlobal, defaults)
    : propsFromRuntime(call.arguments.at(0), rangeOf, isGlobal);
  if (id?.type === "Identifier") {
    facts.propsBinding = id.name;
    return;
  }
  if (id?.type !== "ObjectPattern") return;
  const aliases: Record<string, string> = {};
  for (const property of id.properties) {
    if (property.type === "RestElement") {
      if (property.argument.type === "Identifier") facts.propsBinding = property.argument.name;
      continue;
    }
    const key = plainKey(property);
    if (!key) {
      facts.props = undefined;
      continue;
    }
    const value =
      property.value.type === "AssignmentPattern" ? property.value.left : property.value;
    if (value.type === "Identifier") aliases[value.name] = camelize(key);
    if (property.value.type === "AssignmentPattern") {
      const prop = facts.props?.find((item) => item.name === camelize(key));
      if (!prop) continue;
      if (defaults) prop.localFallback = true;
      else setDefault(prop, staticString(property.value.right));
    }
  }
  facts.propAliases = aliases;
}

/** The string elements of an array such as `["a", "b"]`; `undefined` when any element is not one. */
function allStringElements(array: NodeOf<"ArrayExpression">) {
  const elements: Array<{ value: string; start: number; end: number }> = [];
  for (const element of array.elements) {
    if (element?.type !== "Literal" || typeof element.value !== "string") return undefined;
    elements.push({ value: element.value, start: element.start, end: element.end });
  }
  return elements;
}

function propsFromRuntime(
  argument: Node | undefined,
  rangeOf: RangeOf,
  isGlobal: IsGlobal,
): ComponentPropFact[] | undefined {
  if (!argument) return [];
  if (argument.type === "ArrayExpression") {
    return allStringElements(argument)?.map((element) => ({
      name: camelize(element.value),
      default: false,
      omittedValue: "undefined",
      range: rangeOf(element.start, element.end),
    }));
  }
  if (argument.type !== "ObjectExpression") return undefined;
  const props: ComponentPropFact[] = [];
  for (const property of argument.properties) {
    const key = plainKey(property);
    if (property.type === "SpreadElement" || !key) return undefined;
    const prop: ComponentPropFact = {
      name: camelize(key),
      default: false,
      range: rangeOf(property.start, property.end),
    };
    const options = unwrapExpression(property.value, TYPE_AND_PARENS);
    if (options.type === "ObjectExpression") {
      if (readPropDefault(prop, options, "default")) {
        const type = readOption(options, "type");
        prop.omittedValue =
          type === "absent"
            ? "undefined"
            : type === "unknown"
              ? undefined
              : runtimeOmittedValue(type.value, isGlobal);
      }
    } else {
      prop.omittedValue = runtimeOmittedValue(options, isGlobal);
    }
    props.push(prop);
  }
  return props;
}

function propsFromType(
  type: Node,
  types: TypeTable,
  rangeOf: RangeOf,
  isGlobal: IsGlobal,
  defaults?: Node,
): ComponentPropFact[] | undefined {
  const members = typeMembers(type, types, new Set<string>());
  if (!members) return undefined;
  const props = new Map<string, ComponentPropFact>();
  for (const member of members) {
    if (member.type !== "TSPropertySignature" && member.type !== "TSMethodSignature")
      return undefined;
    const key = plainKey(member);
    if (!key) return undefined;
    const prop: ComponentPropFact = {
      name: camelize(key),
      default: false,
      range: rangeOf(member.start, member.end),
    };
    if (!defaults || readPropDefault(prop, defaults, key))
      prop.omittedValue = typedOmittedValue(
        member.type === "TSPropertySignature" ? member.typeAnnotation?.typeAnnotation : undefined,
        types,
        isGlobal,
        new Set(),
      );
    const previous = props.get(prop.name);
    if (!previous) props.set(prop.name, prop);
    else if (previous.omittedValue !== prop.omittedValue) delete previous.omittedValue;
  }
  return [...props.values()];
}

/** Records the default `options` gives `prop`; `true` when it sets none, so the type decides. */
function readPropDefault(prop: ComponentPropFact, options: Node, key: string): boolean {
  const fallback = findOption(options, key);
  const unknown = "unknown" in fallback;
  if (fallback.value) {
    setDefault(prop, unknown ? undefined : staticString(fallback.value));
    if (unknown) delete prop.omittedValue;
  }
  return !unknown && !fallback.value;
}

function constructorOmittedValue(name: string, isGlobal: IsGlobal): OmittedValue {
  if (!PROP_CONSTRUCTORS.has(name) || !isGlobal(name)) return undefined;
  return name === "Boolean" ? "false" : "undefined";
}

function combineOmittedValues(values: OmittedValue[]): OmittedValue {
  if (values.includes(undefined)) return undefined;
  return values.includes("false") ? "false" : "undefined";
}

function runtimeOmittedValue(type: Node | null | undefined, isGlobal: IsGlobal): OmittedValue {
  const node = unwrapExpression(type, TYPE_AND_PARENS);
  if (node?.type === "ArrayExpression")
    return combineOmittedValues(
      node.elements.map((item) => {
        const constructor = unwrapExpression(item, TYPE_AND_PARENS);
        return constructor?.type === "Identifier"
          ? constructorOmittedValue(constructor.name, isGlobal)
          : undefined;
      }),
    );
  if (node?.type === "Literal" && node.value === null) return "undefined";
  return node?.type === "Identifier" ? constructorOmittedValue(node.name, isGlobal) : undefined;
}

function typedOmittedValue(
  type: Node | null | undefined,
  types: TypeTable,
  isGlobal: IsGlobal,
  seen: Set<string>,
): OmittedValue {
  switch (type?.type) {
    case "TSBooleanKeyword":
      return constructorOmittedValue("Boolean", isGlobal);
    case "TSStringKeyword":
      return constructorOmittedValue("String", isGlobal);
    case "TSNumberKeyword":
      return constructorOmittedValue("Number", isGlobal);
    case "TSNullKeyword":
    case "TSUndefinedKeyword":
      return "undefined";
    case "TSLiteralType": {
      const literalType = type.literal.type === "Literal" ? typeof type.literal.value : undefined;
      if (literalType === "boolean") return constructorOmittedValue("Boolean", isGlobal);
      if (literalType === "string") return constructorOmittedValue("String", isGlobal);
      if (literalType === "number") return constructorOmittedValue("Number", isGlobal);
      return undefined;
    }
    case "TSUnionType":
      return combineOmittedValues(
        type.types.map((part) => typedOmittedValue(part, types, isGlobal, seen)),
      );
    case "TSParenthesizedType":
      return typedOmittedValue(type.typeAnnotation, types, isGlobal, seen);
  }
  if (type?.type !== "TSTypeReference" || type.typeName.type !== "Identifier") return undefined;
  const name = type.typeName.name;
  if (seen.has(name)) return undefined;
  const declaration = types.get(name);
  if (declaration?.type !== "TSTypeAliasDeclaration" || declaration.typeParameters)
    return undefined;
  seen.add(name);
  const value = typedOmittedValue(declaration.typeAnnotation, types, isGlobal, seen);
  seen.delete(name);
  return value;
}

/** The members a type spells when Doctor can resolve every part of it: literals, aliases, interfaces. */
function typeMembers(
  type: Node | null | undefined,
  types: TypeTable,
  seen: Set<string>,
): TSSignature[] | undefined {
  switch (type?.type) {
    case "TSTypeLiteral":
      return type.members;
    case "TSIntersectionType": {
      const members: TSSignature[] = [];
      for (const part of type.types) {
        const partMembers = typeMembers(part, types, seen);
        if (!partMembers) return undefined;
        members.push(...partMembers);
      }
      return members;
    }
    case "TSTypeReference":
      return referencedMembers(type.typeName, type.typeArguments, types, seen);
    default:
      return undefined;
  }
}

function referencedMembers(
  typeName: Node,
  typeArguments: Node | null,
  types: TypeTable,
  seen: Set<string>,
): TSSignature[] | undefined {
  if (typeName.type !== "Identifier" || typeArguments) return undefined;
  const name = typeName.name;
  const declaration = types.get(name);
  if (!declaration || seen.has(name)) return undefined;
  seen.add(name);
  if (declaration.type === "TSTypeAliasDeclaration")
    return declaration.typeParameters
      ? undefined
      : typeMembers(declaration.typeAnnotation, types, seen);
  if (declaration.typeParameters) return undefined;
  const members: TSSignature[] = [...declaration.body.body];
  for (const heritage of declaration.extends) {
    const parentMembers = referencedMembers(
      heritage.expression,
      heritage.typeArguments,
      types,
      seen,
    );
    if (!parentMembers) return undefined;
    members.push(...parentMembers);
  }
  return members;
}

function readEmits(call: CallExpression, types: TypeTable): string[] | undefined {
  const typeArgument = call.typeArguments?.params.at(0);
  if (typeArgument) {
    const members = typeMembers(typeArgument, types, new Set());
    if (!members) return undefined;
    const events: string[] = [];
    for (const member of members) {
      if (member.type === "TSPropertySignature") {
        const key = plainKey(member);
        if (!key) return undefined;
        events.push(key);
        continue;
      }
      if (member.type !== "TSCallSignatureDeclaration") return undefined;
      const param = member.params.at(0);
      const literals = literalStrings(
        param && "typeAnnotation" in param ? param.typeAnnotation?.typeAnnotation : undefined,
      );
      if (!literals) return undefined;
      events.push(...literals);
    }
    return events;
  }
  const argument = call.arguments.at(0);
  if (!argument) return [];
  if (argument.type === "ArrayExpression")
    return allStringElements(argument)?.map((element) => element.value);
  if (argument.type !== "ObjectExpression") return undefined;
  const events: string[] = [];
  for (const property of argument.properties) {
    const key = plainKey(property);
    if (!key) return undefined;
    events.push(key);
  }
  return events;
}

function literalStrings(type: Node | null | undefined): string[] | undefined {
  if (
    type?.type === "TSLiteralType" &&
    type.literal.type === "Literal" &&
    typeof type.literal.value === "string"
  )
    return [type.literal.value];
  if (type?.type !== "TSUnionType") return undefined;
  const values: string[] = [];
  for (const part of type.types) {
    const literal = literalStrings(part);
    if (!literal) return undefined;
    values.push(...literal);
  }
  return values;
}

function setDefault(prop: ComponentPropFact, value: string | undefined): void {
  prop.default = true;
  prop.omittedValue = "default";
  if (value === undefined) delete prop.defaultValue;
  else prop.defaultValue = value;
}

function hasProperty(node: Node | undefined, name: string): boolean {
  return (
    node?.type === "ObjectExpression" &&
    node.properties.some((property) => plainKey(property) === name)
  );
}
