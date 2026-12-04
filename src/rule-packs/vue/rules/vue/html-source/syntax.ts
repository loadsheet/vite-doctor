import type { ImportBindingDefinition, VariableDefinition } from "@typescript-eslint/scope-manager";
import type { Argument } from "oxc-parser";
import { type ScopeVariable } from "../../../../../core/internal/script-scope.js";
import {
  isFunctionNode,
  scopeNode,
  staticString,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type Node,
  type NodeOf,
  type WrapperSet,
} from "../../../../../core/ast.js";
import { memberName, propertyName, type IndexedScript } from "../vue-api.js";
import type { Unit } from "./state.js";
import { FIXED_FETCH_OPTIONS } from "./tables.js";

/**
 * Type syntax, parentheses and optional chains. Kept apart from core `TYPE_PARENS_CHAIN`: it also
 * crosses `f<T>` instantiations, as `unwrapTs` does.
 */
const WRAPPERS: WrapperSet = new Set([...TYPE_PARENS_CHAIN, "TSInstantiationExpression"]);

export function unwrapValue<T extends Node | null | undefined>(node: T) {
  return unwrapExpression(node, WRAPPERS);
}

/** The text of a string literal, or of a template literal without expressions. */
export function literalString(node: Node | null | undefined): string | undefined {
  return staticString(node, WRAPPERS);
}

/** Names a `<script setup>` declares as props, by type literal, runtime object, or array. */
export function declaredProps(script: IndexedScript): Set<string> {
  const names = new Set<string>();
  for (const call of script.nodes("CallExpression")) {
    const callee = unwrapValue(call.callee);
    if (callee.type !== "Identifier") continue;
    if (callee.name === "defineModel") {
      names.add(literalStringValue(unwrapValue(call.arguments.at(0))) ?? "modelValue");
      continue;
    }
    if (callee.name !== "defineProps") continue;
    const type = call.typeArguments?.params.at(0);
    for (const member of type?.type === "TSTypeLiteral" ? type.members : []) {
      const name = member.type === "TSPropertySignature" ? propertyName(member.key) : undefined;
      if (name) names.add(name);
    }
    const runtime = unwrapValue(call.arguments.at(0));
    if (runtime?.type === "ObjectExpression")
      for (const property of runtime.properties) {
        const name = property.type === "Property" ? propertyName(property.key) : undefined;
        if (name) names.add(name);
      }
    if (runtime?.type === "ArrayExpression")
      for (const element of runtime.elements) {
        const name = literalStringValue(element);
        if (name !== undefined) names.add(name);
      }
  }
  return names;
}

/** The value of a string `Literal`; unlike `literalString`, no template literal or wrapper. */
function literalStringValue(node: Node | null | undefined): string | undefined {
  return node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
}

export function isDefineProps(node: Node | null | undefined): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = unwrapValue(node.callee);
  if (callee.type !== "Identifier") return false;
  if (callee.name === "withDefaults") return isDefineProps(unwrapValue(node.arguments.at(0)));
  return callee.name === "defineProps";
}

export interface ImportedName {
  source: string;
  imported: string;
}

export function importBinding(definition: ImportBindingDefinition): ImportedName {
  const specifier = scopeNode(definition.node);
  const declaration = scopeNode(definition.parent);
  // `import x = require("...")` has no import declaration source.
  const source = declaration.type === "ImportDeclaration" ? declaration.source.value : "";
  switch (specifier.type) {
    case "ImportDefaultSpecifier":
      return { source, imported: "default" };
    case "ImportNamespaceSpecifier":
      return { source, imported: "*" };
    case "ImportSpecifier":
      return { source, imported: propertyName(specifier.imported) ?? specifier.local.name };
    default:
      return { source, imported: definition.name.name };
  }
}

/** The declarator a `Variable` definition names. */
export function declaratorOf(definition: VariableDefinition): NodeOf<"VariableDeclarator"> {
  // Boundary: scope-manager types the declarator as TS-ESTree; it is the oxc node it analyzed.
  return scopeNode(definition.node) as NodeOf<"VariableDeclarator">;
}

/** The import a variable's first definition binds, if it is an import. */
export function importOfVariable(variable: ScopeVariable | null | undefined) {
  const definition = variable?.defs.at(0);
  return definition?.type === "ImportBinding" ? importBinding(definition) : undefined;
}

export function moduleVariable(unit: Unit, name: string): ScopeVariable | undefined {
  const module = unit.script.scopeManager.scopes.find((scope) => scope.type === "module");
  return module?.set.get(name);
}

export function isModuleLevel(variable: ScopeVariable): boolean {
  return variable.scope.type === "module";
}

export function isLocalSpecifier(source: string): boolean {
  return /^(?:\.|\/|[~@]{1,2}\/)/.test(source);
}

export function memberKey(node: NodeOf<"MemberExpression">): string {
  const name = memberName(node);
  if (name !== undefined) return name;
  if (node.computed && node.property.type === "Literal") return String(node.property.value);
  return "*";
}

export function contains(outer: Node, inner: Node): boolean {
  const [start, end] = outer.range ?? [outer.start, outer.end];
  const [innerStart, innerEnd] = inner.range ?? [inner.start, inner.end];
  return start <= innerStart && innerEnd <= end;
}

/**
 * A hand-written HTML escape: `s.replace(/</g, "&lt;")` or `s.replace(/[&<>"]/g, (c) => ({ ... })[c])`.
 * It replaces every `<` with text that holds none, so its result opens no element, whatever `s` held.
 */
export function escapesMarkup(args: Argument[]): boolean {
  const search = unwrapValue(args.at(0));
  const pattern = search?.type === "Literal" && "regex" in search ? search.regex : undefined;
  if (!pattern || !pattern.flags.includes("g") || pattern.flags.includes("y")) return false;
  // Only `<` itself or a plain character class with it, so every `<` is matched on its own.
  if (
    pattern.pattern !== "<" &&
    (pattern.flags.includes("v") || !/^\[[^\]^\\]*<[^\]\\]*\]$/.test(pattern.pattern))
  )
    return false;
  const markupFree = (node: Node | null | undefined) => {
    const value = literalStringValue(unwrapValue(node));
    return value !== undefined && !/[<$]/.test(value);
  };
  const replacement = unwrapValue(args.at(1));
  if (markupFree(replacement)) return true;
  if (!isFunctionNode(replacement) || replacement.body?.type === "BlockStatement") return false;
  // `(c) => ({ "<": "&lt;", ... })[c]`: a lookup in a table of markup-free strings.
  const lookup = unwrapValue(replacement.body);
  if (lookup?.type !== "MemberExpression") return false;
  const table = unwrapValue(lookup.object);
  const param = replacement.params.at(0);
  return (
    lookup.computed &&
    lookup.property.type === "Identifier" &&
    param?.type === "Identifier" &&
    lookup.property.name === param.name &&
    table.type === "ObjectExpression" &&
    table.properties.every(
      (property) =>
        property.type === "Property" && property.kind === "init" && markupFree(property.value),
    )
  );
}

export function isAppPath(path: string | undefined): path is string {
  return path?.startsWith("/") === true && !path.startsWith("//") && !/[?\\\t\n\r]/.test(path);
}

function dataPropertyName(
  property: NodeOf<"ObjectExpression">["properties"][number],
): string | undefined {
  if (property.type !== "Property" || property.computed || property.kind !== "init")
    return undefined;
  return propertyName(property.key);
}

export function hasFixedFetchOptions(options: Node | null | undefined): boolean {
  if (options?.type !== "ObjectExpression") return false;
  return options.properties.every((property) => {
    const name = dataPropertyName(property);
    if (property.type !== "Property") return false;
    if (name === "baseURL") {
      const base = literalString(property.value);
      return base === "" || isAppPath(base);
    }
    return name !== undefined && FIXED_FETCH_OPTIONS.has(name) && isLiteralData(property.value);
  });
}

function isLiteralData(input: Node | null): boolean {
  const node = unwrapValue(input);
  if (node?.type === "Literal")
    return node.value === null || ["string", "number", "boolean"].includes(typeof node.value);
  if (node?.type === "ArrayExpression")
    return node.elements.every((element) => element !== null && isLiteralData(element));
  if (node?.type === "ObjectExpression")
    return node.properties.every((property) => {
      const name = dataPropertyName(property);
      return (
        property.type === "Property" &&
        name !== undefined &&
        name !== "__proto__" &&
        isLiteralData(property.value)
      );
    });
  return literalString(node) !== undefined;
}

/** Remove the collection selection before projecting a property of an element. */
export function collectionElementPath(path: string[]): string[] {
  const first = path.at(0);
  return first === "*" || /^(0|[1-9]\d*)$/.test(first ?? "") ? path.slice(1) : path;
}
