import type { CallExpression, ModuleExportName } from "oxc-parser";
import type { ScopeVariable, ScriptScope } from "../../../../../core/internal/script-scope.js";
import {
  isFunctionNode,
  scopeNode,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type Node,
} from "../../../../../core/ast.js";
import { isUseName } from "./apis.js";

/** The variable each identifier offset resolves to, `null` for a global. */
export type Bindings = Map<number, ScopeVariable | null>;

export interface ApiIdentity {
  name: string;
  source?: string;
  /** The name the source module exports, when it differs from `name` (default imports). */
  exportName?: string;
  /** The local function definition of a use* call. */
  fn?: Node;
}

export function offset(node: Node): number {
  return node.range?.[0] ?? node.start;
}

export function scopeBindings(scope: ScriptScope): Bindings {
  const bindings: Bindings = new Map();
  for (const { references } of scope.scopeManager.scopes)
    for (const reference of references)
      bindings.set(offset(scopeNode(reference.identifier)), reference.resolved);
  return bindings;
}

export function moduleExportName(node: ModuleExportName): string {
  return node.type === "Identifier" ? node.name : node.value;
}

export function localFunction(identifier: Node, bindings: Bindings): Node | undefined {
  const variable = bindings.get(offset(identifier));
  for (const definition of variable?.defs ?? []) {
    if (definition.type === "FunctionName") return scopeNode(definition.node);
    const init =
      definition.type === "Variable"
        ? unwrapExpression(scopeNode(definition.node.init), TYPE_PARENS_CHAIN)
        : undefined;
    if (isFunctionNode(init)) return init;
  }
  return undefined;
}

export function callIdentity(call: CallExpression, bindings: Bindings): ApiIdentity | null {
  const callee = unwrapExpression(call.callee, TYPE_PARENS_CHAIN);
  const member = callee.type === "MemberExpression";
  const identifier = member ? unwrapExpression(callee.object, TYPE_PARENS_CHAIN) : callee;
  if (identifier.type !== "Identifier") return null;
  const variable = bindings.get(offset(identifier));
  if (!variable) return member ? null : { name: identifier.name };
  for (const definition of variable.defs) {
    if (definition.type !== "ImportBinding" || definition.parent.type !== "ImportDeclaration")
      continue;
    const specifier = definition.node;
    if (specifier.type === "ImportNamespaceSpecifier") {
      if (!member) return null;
      const name = callee.computed
        ? callee.property.type === "Literal"
          ? callee.property.value
          : undefined
        : callee.property.name;
      return typeof name === "string" ? { name, source: definition.parent.source.value } : null;
    }
    if (member) return null;
    const name =
      specifier.type === "ImportSpecifier"
        ? specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.value
        : identifier.name;
    return {
      name,
      source: definition.parent.source.value,
      ...(specifier.type === "ImportDefaultSpecifier" && { exportName: "default" }),
    };
  }
  // Locally declared composables still carry the use convention; parameters and
  // local lookalikes of Vue's built-in APIs do not identify a framework API.
  if (member || !isUseName(identifier.name)) return null;
  const fn = localFunction(identifier, bindings);
  return fn ? { name: identifier.name, fn } : null;
}
