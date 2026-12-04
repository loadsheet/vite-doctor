import type { SFCDescriptor } from "@vue/compiler-sfc";
import type {
  ArrayExpression,
  CallExpression,
  ExportDefaultDeclarationKind,
  Expression,
  ObjectExpression,
  ParamPattern,
  Program,
  TSFunctionType,
  TSType,
} from "oxc-parser";
import { camelize } from "../../../../../core/internal/component-facts.js";
import {
  patternNames,
  propertyName,
  unwrapExpression,
  type Node,
} from "../../../../../core/ast.js";
import { literalStrings, localTypes, typeMembers } from "../macro-types.js";
import { capitalize } from "../../../../../core/internal/component-facts-template.js";
import { emitKey, stringValue, VALUE_WRAPPERS } from "./names.js";

type Statement = Program["body"][number];
type LocalTypes = NonNullable<ReturnType<typeof localTypes>>;
type OptionSource = "defineEmits" | "options";

export type EmitsForm =
  | { style: "array"; source: OptionSource; array?: ArrayExpression }
  | { style: "object"; source: OptionSource }
  | { style: "properties"; target: string }
  | { style: "call-signatures"; target: string; param: string }
  | { style: "function"; type: TSFunctionType; eventType: TSType }
  | { style: "models" };

type EmitsDeclaration = { kind: "unknown" } | { kind: "known"; names: string[]; form?: EmitsForm };

interface OptionFacts {
  emits?: EmitsDeclaration;
  /** Prop names in camelCase, `null` when Doctor cannot read them. */
  props?: Set<string> | null;
  inheritAttrs?: boolean | null;
  opaque: boolean;
}

export interface ComponentDeclarations {
  /** Effective emits, after Vue replaces the normal script's option with setup-generated ones. */
  emits: EmitsDeclaration;
  props: Set<string>;
  hasScriptSetup: boolean;
  hasOptionsObject: boolean;
  /** Whether a script binding named `$emit` shadows the component emitter in the template. */
  shadowsEmit: boolean;
}

interface SetupFacts {
  emits?: EmitsDeclaration;
  props?: Set<string> | null;
  models: string[];
  options: OptionFacts;
}

/**
 * Vue's effective component declarations. With both script blocks, the compiler spreads the normal
 * script's options first and then writes setup-generated `props`, `emits` and `defineOptions()`
 * over them, so a setup declaration replaces the normal script's option instead of merging with it.
 */
export function readDeclarations(
  program: Program | null | undefined,
  descriptor: SFCDescriptor | undefined,
  source: string,
): ComponentDeclarations | undefined {
  const scriptBlock = descriptor?.script;
  const setupBlock = descriptor?.scriptSetup;
  if (scriptBlock?.src || setupBlock?.src) return undefined;
  if (!program && (scriptBlock?.content.trim() || setupBlock?.content.trim())) return undefined;
  const inSetup = (statement: Statement) =>
    !!setupBlock &&
    statement.start >= setupBlock.loc.start.offset &&
    statement.end <= setupBlock.loc.end.offset;
  const statements = program?.body ?? [];
  const setupStatements = statements.filter(inSetup);
  const normalStatements = statements.filter((statement) => !inSetup(statement));
  const types = localTypes(statements);
  if (!types) return undefined;

  const normal: OptionFacts = { opaque: false };
  let hasOptionsObject = false;
  for (const statement of normalStatements) {
    if (statement.type !== "ExportDefaultDeclaration") continue;
    const options = optionsObject(statement.declaration);
    if (!options) return undefined;
    hasOptionsObject = true;
    readOptions(options, normal);
  }

  const setup = setupBlock ? readSetup(setupStatements, types, source) : undefined;
  if (setup === null) return undefined;
  const options = setup?.options;
  if (normal.opaque || options?.opaque) return undefined;
  const inheritAttrs =
    options?.inheritAttrs !== undefined ? options.inheritAttrs : (normal.inheritAttrs ?? true);
  if (inheritAttrs !== true) return undefined;

  let emits: EmitsDeclaration = normal.emits ?? { kind: "known", names: [] };
  if (setup && (setup.emits || setup.models.length > 0)) {
    const declared = setup.emits ?? { kind: "known", names: [], form: { style: "models" } };
    if (declared.kind === "unknown") return undefined;
    emits = {
      kind: "known",
      names: [...declared.names, ...setup.models.map((model) => `update:${model}`)],
      form: declared.form,
    };
  }
  if (emits.kind === "unknown") return undefined;

  let props = normal.props === undefined ? new Set<string>() : normal.props;
  if (setup && (setup.props !== undefined || setup.models.length > 0))
    props = setup.props === undefined ? new Set() : setup.props;
  if (!props) return undefined;

  return {
    emits,
    props,
    hasScriptSetup: Boolean(setupBlock),
    hasOptionsObject,
    shadowsEmit: Boolean(setupBlock) && topLevelBindings(statements).has("$emit"),
  };
}

export function isDeclared(name: string, declarations: ComponentDeclarations): boolean {
  const emitted = emitKey(name);
  const emits = declarations.emits;
  if (emits.kind === "known" && emits.names.some((declared) => emitKey(declared) === emitted))
    return true;
  return declarations.props.has(`on${capitalize(camelize(name))}`);
}

/** Reads the setup macros, or `null` when they cannot be read. */
function readSetup(statements: Statement[], types: LocalTypes, source: string): SetupFacts | null {
  const facts: SetupFacts = { models: [], options: { opaque: false } };
  for (const statement of statements) {
    for (const call of macroCalls(statement)) {
      const name = call.callee.type === "Identifier" ? call.callee.name : undefined;
      const typeArgument = call.typeArguments?.params.at(0);
      const argument = call.arguments.at(0);
      if (name === "defineEmits") {
        // Vue rejects a second defineEmits() call.
        if (facts.emits) return null;
        facts.emits = typeArgument
          ? typeEmits(typeArgument, types, source)
          : runtimeEmits(argument, "defineEmits");
      } else if (name === "defineProps") {
        if (facts.props !== undefined) return null;
        facts.props = typeArgument
          ? typeProps(typeArgument, types)
          : argument
            ? (runtimeProps(argument) ?? null)
            : new Set<string>();
      } else if (name === "defineModel") {
        const first = unwrapExpression(argument, VALUE_WRAPPERS);
        const model =
          first === undefined || first.type === "ObjectExpression"
            ? "modelValue"
            : stringValue(first);
        if (model === undefined) return null;
        facts.models.push(model);
      } else if (name === "defineOptions") {
        const options = unwrapExpression(argument, VALUE_WRAPPERS);
        if (options?.type !== "ObjectExpression") return null;
        readOptions(options, facts.options);
      }
    }
  }
  return facts;
}

function optionsObject(declaration: ExportDefaultDeclarationKind): ObjectExpression | null {
  const node = unwrapExpression(declaration, VALUE_WRAPPERS);
  if (node.type === "ObjectExpression") return node;
  if (
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "defineComponent"
  ) {
    const options = unwrapExpression(node.arguments.at(0), VALUE_WRAPPERS);
    return options?.type === "ObjectExpression" ? options : null;
  }
  return null;
}

function readOptions(options: ObjectExpression, facts: OptionFacts): void {
  for (const property of options.properties) {
    const key = propertyName(property);
    // `propertyName` names no spread element.
    if (!key || property.type !== "Property") {
      facts.opaque = true;
      continue;
    }
    const value = unwrapExpression(property.value, VALUE_WRAPPERS);
    if (key === "mixins" || key === "extends") facts.opaque = true;
    if (key === "inheritAttrs") facts.inheritAttrs = booleanValue(value) ?? null;
    if (key === "emits") facts.emits = runtimeEmits(value, "options");
    if (key === "props") facts.props = runtimeProps(value) ?? null;
  }
}

/** The macro calls a statement makes: `defineX()`, also inside `withDefaults()`. */
function macroCalls(statement: Statement): CallExpression[] {
  const roots: Array<Expression | null> = [];
  if (statement.type === "ExpressionStatement") roots.push(statement.expression);
  if (statement.type === "VariableDeclaration")
    for (const declarator of statement.declarations) roots.push(declarator.init);
  const calls: CallExpression[] = [];
  for (const root of roots) {
    const node = unwrapExpression(root, VALUE_WRAPPERS);
    if (node?.type !== "CallExpression" || node.callee.type !== "Identifier") continue;
    if (node.callee.name === "withDefaults") {
      const inner = unwrapExpression(node.arguments.at(0), VALUE_WRAPPERS);
      if (inner?.type === "CallExpression") calls.push(inner);
      continue;
    }
    calls.push(node);
  }
  return calls;
}

function runtimeEmits(input: Node | null | undefined, source: OptionSource): EmitsDeclaration {
  const node = unwrapExpression(input, VALUE_WRAPPERS);
  if (!node) return { kind: "known", names: [], form: { style: "array", source } };
  if (node.type === "ArrayExpression") {
    const names: string[] = [];
    for (const element of node.elements) {
      const name = stringValue(element);
      if (name === undefined) return { kind: "unknown" };
      names.push(name);
    }
    return { kind: "known", names, form: { style: "array", source, array: node } };
  }
  if (node.type !== "ObjectExpression") return { kind: "unknown" };
  const names: string[] = [];
  for (const property of node.properties) {
    const key = propertyName(property);
    if (!key) return { kind: "unknown" };
    names.push(key);
  }
  return { kind: "known", names, form: { style: "object", source } };
}

function runtimeProps(input: Node | null | undefined): Set<string> | undefined {
  const node = unwrapExpression(input, VALUE_WRAPPERS);
  const names = new Set<string>();
  if (node?.type === "ArrayExpression") {
    for (const element of node.elements) {
      const name = stringValue(element);
      if (name === undefined) return undefined;
      names.add(camelize(name));
    }
    return names;
  }
  if (node?.type !== "ObjectExpression") return undefined;
  for (const property of node.properties) {
    const key = propertyName(property);
    if (!key) return undefined;
    names.add(camelize(key));
  }
  return names;
}

/** The type a parameter annotates, as in `(e: 'click')`. */
function annotatedParamType(param: ParamPattern | undefined): TSType | undefined {
  if (!param || param.type === "TSParameterProperty") return undefined;
  return param.typeAnnotation?.typeAnnotation;
}

function typeEmits(type: TSType, types: LocalTypes, source: string): EmitsDeclaration {
  if (type.type === "TSFunctionType") {
    const eventType = annotatedParamType(type.params.at(0));
    const literals = literalStrings(eventType);
    if (!literals || !eventType) return { kind: "unknown" };
    return { kind: "known", names: literals, form: { style: "function", type, eventType } };
  }
  const members: Node[] | undefined = typeMembers(type, types, new Set());
  if (!members) return { kind: "unknown" };
  const names: string[] = [];
  let calls = 0;
  let param = "e";
  for (const member of members) {
    if (member.type === "TSPropertySignature" || member.type === "TSMethodSignature") {
      const key = propertyName(member);
      if (!key) return { kind: "unknown" };
      names.push(key);
      continue;
    }
    if (member.type !== "TSCallSignatureDeclaration") return { kind: "unknown" };
    const first = member.params.at(0);
    const literals = literalStrings(annotatedParamType(first));
    if (!literals) return { kind: "unknown" };
    if (calls === 0 && first?.type === "Identifier")
      param = source.slice(first.start, first.start + first.name.length);
    calls++;
    names.push(...literals);
  }
  // Vue rejects a defineEmits() type that mixes call signatures and properties.
  if (calls > 0 && calls < members.length) return { kind: "unknown" };
  const target = typeTarget(type, types);
  return {
    kind: "known",
    names,
    form: calls > 0 ? { style: "call-signatures", target, param } : { style: "properties", target },
  };
}

function typeTarget(type: TSType, types: LocalTypes): string {
  if (type.type === "TSTypeLiteral") return "the defineEmits type literal";
  if (type.type === "TSTypeReference" && type.typeName.type === "Identifier") {
    const declaration: Node | undefined = types.get(type.typeName.name)?.at(0);
    const keyword = declaration?.type === "TSInterfaceDeclaration" ? "interface" : "type";
    return `\`${keyword} ${type.typeName.name}\``;
  }
  return "one of the object types in the defineEmits type";
}

function typeProps(type: TSType, types: LocalTypes): Set<string> | null {
  const members: Node[] | undefined = typeMembers(type, types, new Set());
  if (!members) return null;
  const names = new Set<string>();
  for (const member of members) {
    if (member.type !== "TSPropertySignature" && member.type !== "TSMethodSignature") return null;
    const key = propertyName(member);
    if (!key) return null;
    names.add(camelize(key));
  }
  return names;
}

/** Names the script blocks declare at the top level, which the template can see. */
function topLevelBindings(statements: Statement[]): Set<string> {
  const names = new Set<string>();
  const add = (pattern: Node | null | undefined) => {
    for (const name of patternNames(pattern)) names.add(name);
  };
  for (const statement of statements) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (!declaration) continue;
    if (declaration.type === "ImportDeclaration")
      for (const specifier of declaration.specifiers) add(specifier.local);
    else if (declaration.type === "VariableDeclaration")
      for (const declarator of declaration.declarations) add(declarator.id);
    else if ("id" in declaration) add(declaration.id);
  }
  return names;
}

function booleanValue(node: Node | null | undefined): boolean | undefined {
  return node?.type === "Literal" && typeof node.value === "boolean" ? node.value : undefined;
}
