import type { AnyNode } from "../../../../../core/rule-authoring.js";
import { type ScopeVariable } from "../../../../../core/internal/script-scope.js";
import { memberName, propertyName, unwrapTs, type IndexedScript } from "../vue-api.js";
import type { Unit } from "./state.js";
import { FIXED_FETCH_OPTIONS, FUNCTION_TYPES } from "./tables.js";

/** Names a `<script setup>` declares as props, by type literal, runtime object, or array. */
export function declaredProps(script: IndexedScript): Set<string> {
  const names = new Set<string>();
  for (const call of script.nodes("CallExpression")) {
    const callee = unwrap(call.callee);
    if (callee?.type !== "Identifier") continue;
    if (callee.name === "defineModel") {
      const first = unwrap(call.arguments[0]);
      names.add(
        first?.type === "Literal" && typeof first.value === "string" ? first.value : "modelValue",
      );
      continue;
    }
    if (callee.name !== "defineProps") continue;
    const type = call.typeArguments?.params?.[0];
    for (const member of type?.type === "TSTypeLiteral" ? type.members : [])
      if (member.type === "TSPropertySignature" && propertyName(member.key))
        names.add(propertyName(member.key)!);
    const runtime = unwrap(call.arguments[0]);
    if (runtime?.type === "ObjectExpression")
      for (const property of runtime.properties)
        if (property.type === "Property" && propertyName(property.key))
          names.add(propertyName(property.key)!);
    if (runtime?.type === "ArrayExpression")
      for (const element of runtime.elements)
        if (element?.type === "Literal" && typeof element.value === "string")
          names.add(element.value);
  }
  return names;
}

export function isDefineProps(node: AnyNode): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  if (callee?.type !== "Identifier") return false;
  if (callee.name === "withDefaults") return isDefineProps(unwrap(node.arguments[0]));
  return callee.name === "defineProps";
}

export function importBinding(definition: AnyNode): { source: string; imported: string } {
  const specifier = definition.node;
  // `import x = require("...")` has no import declaration source.
  const source: string = definition.parent?.source?.value ?? "";
  if (specifier.type === "ImportDefaultSpecifier") return { source, imported: "default" };
  if (specifier.type === "ImportNamespaceSpecifier") return { source, imported: "*" };
  return { source, imported: propertyName(specifier.imported) ?? specifier.local.name };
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

export function memberKey(node: AnyNode): string {
  const name = memberName(node);
  if (name !== undefined) return name;
  if (node.computed && node.property.type === "Literal") return String(node.property.value);
  return "*";
}

export function contains(outer: AnyNode, inner: AnyNode): boolean {
  const [start, end] = outer.range ?? [outer.start, outer.end];
  const [innerStart, innerEnd] = inner.range ?? [inner.start, inner.end];
  return start <= innerStart && innerEnd <= end;
}

/**
 * A hand-written HTML escape: `s.replace(/</g, "&lt;")` or `s.replace(/[&<>"]/g, (c) => ({ ... })[c])`.
 * It replaces every `<` with text that holds none, so its result opens no element, whatever `s` held.
 */
export function escapesMarkup(args: AnyNode[]): boolean {
  const pattern = unwrap(args[0])?.regex as { pattern: string; flags: string } | undefined;
  if (!pattern || !pattern.flags.includes("g") || pattern.flags.includes("y")) return false;
  // Only `<` itself or a plain character class with it, so every `<` is matched on its own.
  if (
    pattern.pattern !== "<" &&
    (pattern.flags.includes("v") || !/^\[[^\]^\\]*<[^\]\\]*\]$/.test(pattern.pattern))
  )
    return false;
  const markupFree = (node: AnyNode) => {
    node = unwrap(node);
    return node?.type === "Literal" && typeof node.value === "string" && !/[<$]/.test(node.value);
  };
  const replacement = unwrap(args[1]);
  if (markupFree(replacement)) return true;
  if (!FUNCTION_TYPES.has(replacement?.type) || replacement.body?.type === "BlockStatement")
    return false;
  // `(c) => ({ "<": "&lt;", ... })[c]`: a lookup in a table of markup-free strings.
  const lookup = unwrap(replacement.body);
  const table = unwrap(lookup?.object);
  return (
    lookup?.type === "MemberExpression" &&
    lookup.computed &&
    lookup.property?.type === "Identifier" &&
    replacement.params[0]?.type === "Identifier" &&
    lookup.property.name === replacement.params[0].name &&
    table?.type === "ObjectExpression" &&
    table.properties.every(
      (property: AnyNode) =>
        property.type === "Property" && property.kind === "init" && markupFree(property.value),
    )
  );
}

export function unwrap(node: AnyNode): AnyNode {
  node = unwrapTs(node);
  while (node?.type === "ParenthesizedExpression" || node?.type === "ChainExpression") {
    node = unwrapTs(node.expression);
  }
  return node;
}

export function literalString(node: AnyNode): string | undefined {
  node = unwrap(node);
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

export function isAppPath(path: string | undefined): path is string {
  return path?.startsWith("/") === true && !path.startsWith("//") && !/[?\\\t\n\r]/.test(path);
}

function dataPropertyName(property: AnyNode): string | undefined {
  if (property.type !== "Property" || property.computed || property.kind !== "init")
    return undefined;
  return propertyName(property.key);
}

export function hasFixedFetchOptions(options: AnyNode): boolean {
  if (options?.type !== "ObjectExpression") return false;
  return options.properties.every((property: AnyNode) => {
    const name = dataPropertyName(property);
    if (name === "baseURL") {
      const base = literalString(property.value);
      return base === "" || isAppPath(base);
    }
    return name !== undefined && FIXED_FETCH_OPTIONS.has(name) && isLiteralData(property.value);
  });
}

function isLiteralData(node: AnyNode): boolean {
  node = unwrap(node);
  if (node?.type === "Literal")
    return node.value === null || ["string", "number", "boolean"].includes(typeof node.value);
  if (node?.type === "ArrayExpression")
    return node.elements.every((element: AnyNode) => element != null && isLiteralData(element));
  if (node?.type === "ObjectExpression")
    return node.properties.every((property: AnyNode) => {
      const name = dataPropertyName(property);
      return name !== undefined && name !== "__proto__" && isLiteralData(property.value);
    });
  return literalString(node) !== undefined;
}

/** Remove the collection selection before projecting a property of an element. */
export function collectionElementPath(path: string[]): string[] {
  return path[0] === "*" || /^(0|[1-9]\d*)$/.test(path[0] ?? "") ? path.slice(1) : path;
}
