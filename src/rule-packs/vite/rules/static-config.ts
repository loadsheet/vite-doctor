import type { Program } from "oxc-parser";
import type { ScriptScope } from "../../../core/internal/script-scope.js";
import { memberPath, propertyName, staticString } from "./shared.js";
import { scopeNode, unwrapExpression, TYPE_PARENS_CHAIN, type Node } from "../../../core/ast.js";

export const VITE_MODULES = new Set(["vite", "vite-plus", "vitest/config"]);

export function importBinding(scope: ScriptScope, node: Node) {
  const definition = scope.references.get(node)?.resolved?.defs[0];
  if (definition?.type !== "ImportBinding" || definition.parent.type !== "ImportDeclaration")
    return;
  const specifier = scopeNode(definition.node);
  const declaration = definition.parent;
  const named = specifier.type === "ImportSpecifier" ? specifier : undefined;
  return {
    type: specifier.type,
    source: String(declaration.source.value),
    imported: named ? propertyName(named.imported) : null,
    typeOnly: declaration.importKind === "type" || named?.importKind === "type",
  };
}

export function resolveConst(
  scope: ScriptScope,
  input: Node | null | undefined,
  allowAdditionalReads = false,
): Node | null | undefined {
  const seen = new Set<Node>();
  let node: Node | null | undefined = unwrapExpression(input, TYPE_PARENS_CHAIN);
  while (node?.type === "Identifier") {
    if (seen.has(node)) return null;
    seen.add(node);
    const identifier = node;
    const variable = scope.references.get(node)?.resolved;
    if (variable?.defs.length !== 1) break;
    const definition = variable.defs[0];
    if (
      definition.type !== "Variable" ||
      definition.parent.kind !== "const" ||
      definition.node.id.type !== "Identifier" ||
      variable.references.some(
        (reference) =>
          !reference.init &&
          scopeNode(reference.identifier) !== identifier &&
          (!allowAdditionalReads || reference.isWrite()),
      )
    )
      break;
    node = unwrapExpression(scopeNode(definition.node.init), TYPE_PARENS_CHAIN);
  }
  return node;
}

/**
 * The static key of an object property. Kept local: unlike core `propertyName` it names numeric
 * keys (`{ 1: x }`) and returns `null` for spreads.
 */
export function propertyKey(property: Node | null | undefined): string | null {
  return property?.type === "Property"
    ? property.computed
      ? staticString(property.key)
      : propertyName(property.key)
    : null;
}

export function objectProperties(
  scope: ScriptScope,
  input: Node | null | undefined,
): Map<string, Node> | null {
  const node = resolveConst(scope, input);
  if (node?.type !== "ObjectExpression") return null;
  const properties = new Map<string, Node>();
  for (const property of node.properties) {
    const key = propertyKey(property);
    if (
      key === null ||
      key === "__proto__" ||
      property.type !== "Property" ||
      property.kind !== "init"
    )
      return null;
    properties.set(key, property.value);
  }
  return properties;
}

export function simpleReturn(body: Node | null | undefined): Node | null | undefined {
  if (body?.type !== "BlockStatement") return body;
  const last = body.body.at(-1);
  if (
    last?.type === "ReturnStatement" &&
    body.body.slice(0, -1).every((statement) => statement.type === "VariableDeclaration")
  )
    return last.argument;
}

export function staticConfig(
  scope: ScriptScope,
  kind: "vite" | "vitest" | "nuxt" = "vite",
): Map<string, Node> | null {
  let exported: Node | undefined;
  // `ScriptScope.ast` is untyped; it is the oxc Program the scope was built from.
  const program: Program = scope.ast;
  for (const statement of program.body) {
    if (statement.type === "ExportDefaultDeclaration") exported = statement.declaration;
    else if (statement.type === "TSExportAssignment") exported = statement.expression;
    else if (
      statement.type === "ExpressionStatement" &&
      statement.expression.type === "AssignmentExpression" &&
      statement.expression.operator === "=" &&
      memberPath(statement.expression.left) === "module.exports"
    ) {
      if (exported) return null;
      exported = statement.expression.right;
    } else if (statement.type === "ExportNamedDeclaration" && !statement.source) {
      const specifier = statement.specifiers.find(
        (item) => propertyName(item.exported) === "default",
      );
      if (specifier) exported = specifier.local;
    } else if (
      ![
        "ImportDeclaration",
        "VariableDeclaration",
        "FunctionDeclaration",
        "TSTypeAliasDeclaration",
        "TSInterfaceDeclaration",
        "EmptyStatement",
      ].includes(statement.type)
    )
      return null;
  }
  let node = resolveConst(scope, exported);
  if (node?.type === "CallExpression") {
    const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN);
    const binding = importBinding(
      scope,
      callee.type === "MemberExpression" ? callee.object : callee,
    );
    if (kind === "nuxt") {
      const implicit =
        callee.type === "Identifier" &&
        callee.name === "defineNuxtConfig" &&
        !scope.references.get(callee)?.resolved;
      const imported =
        binding &&
        !binding.typeOnly &&
        binding.imported === "defineNuxtConfig" &&
        (binding.source === "nuxt/config" || binding.source === "@nuxt/kit");
      return implicit || imported ? objectProperties(scope, node.arguments[0]) : null;
    }
    if (!binding || binding.typeOnly || !VITE_MODULES.has(binding.source)) return null;
    const wrapper =
      callee.type === "MemberExpression"
        ? binding.type === "ImportNamespaceSpecifier"
          ? callee.computed
            ? staticString(callee.property)
            : propertyName(callee.property)
          : null
        : binding.imported;
    if (
      wrapper !== "defineConfig" &&
      !(kind === "vitest" && wrapper === "defineProject" && binding.source !== "vite")
    )
      return null;
    node = resolveConst(scope, node.arguments[0]);
  }
  if (
    node?.type === "ArrowFunctionExpression" ||
    node?.type === "FunctionExpression" ||
    node?.type === "FunctionDeclaration"
  )
    node = simpleReturn(node.body);
  return objectProperties(scope, node);
}

export function clientDefineObjects(scope: ScriptScope, config: Map<string, Node>): Node[] | null {
  const define = config.get("define");
  const defines = define ? [define] : [];
  if (!config.has("environments")) return defines;
  const environments = objectProperties(scope, config.get("environments"));
  if (!environments) return null;
  if (!environments.has("client")) return defines;
  const client = objectProperties(scope, environments.get("client"));
  if (!client) return null;
  const clientDefine = client.get("define");
  if (clientDefine) defines.push(clientDefine);
  return defines;
}
