import type {
  ArrowFunctionExpression,
  Function as FunctionNode,
  ObjectProperty,
  Program,
} from "oxc-parser";
import type { RuleContext } from "../../../core/index.js";
import type { ScopeVariable, ScriptScope } from "../../../core/internal/script-scope.js";
import { report } from "./shared.js";
import {
  isNode,
  memberName as staticMemberName,
  propertyKey,
  scopeNode,
  unwrapExpression,
  TYPE_PARENS_CHAIN,
  type Node,
} from "../../../core/ast.js";

type HandlerFunction = FunctionNode | ArrowFunctionExpression;

const HANDLER_FACTORIES = [
  "defineEventHandler",
  "eventHandler",
  "defineHandler",
  "defineCachedEventHandler",
  "cachedEventHandler",
  "defineCachedHandler",
];
const HANDLER_MODULES = new Set([
  "h3",
  "nitro/h3",
  "nitro",
  "nitro/app",
  "nitro/cache",
  "nitropack/runtime",
  "#imports",
  "#internal/nitro",
]);
const STORAGE_MODULES = new Set([
  "nitropack/runtime",
  "#imports",
  "#internal/nitro",
  "nitro/storage",
  "nitro/kv",
]);

export function isFunction(node: Node | null | undefined): node is HandlerFunction {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

/** The scope's TS-ESTree program, which oxc parsed, so it has the oxc node types. */
function scopeProgram(scope: ScriptScope): Program {
  // Boundary: ScriptScope types `ast` as any.
  const program: Program = scope.ast;
  return program;
}

/**
 * Whether the identifier names `name`: a global or auto-import of that name, or an import of
 * `name` from one of `modules`. Local bindings and imports from elsewhere are not it.
 */
export function resolvesToImport(
  scope: ScriptScope,
  identifier: Node | null | undefined,
  name: string,
  modules: ReadonlySet<string>,
): boolean {
  if (identifier?.type !== "Identifier") return false;
  const reference = scope.references.get(identifier);
  if (!reference) return false;
  const variable = reference.resolved;
  if (!variable) return identifier.name === name;
  return variable.defs.some((definition) => {
    if (
      definition.type !== "ImportBinding" ||
      definition.parent.type !== "ImportDeclaration" ||
      definition.parent.importKind === "type" ||
      !modules.has(String(definition.parent.source.value))
    )
      return false;
    const binding = definition.node;
    if (binding.type !== "ImportSpecifier" || binding.importKind === "type") return false;
    const imported =
      binding.imported.type === "Identifier"
        ? binding.imported.name
        : String(binding.imported.value);
    return imported === name;
  });
}

/** The variable an identifier reads, or undefined for globals and unresolved names. */
export function resolvedVariable(
  scope: ScriptScope,
  identifier: Node | null | undefined,
): ScopeVariable | undefined {
  return scope.references.get(identifier)?.resolved ?? undefined;
}

/**
 * Like core `memberName`, but a computed key names a member only when it is a literal: `a[`b`]`
 * has no name here.
 */
export function memberName(member: Node | null | undefined): string | undefined {
  if (member?.type !== "MemberExpression") return undefined;
  if (member.computed && member.property.type !== "Literal") return undefined;
  return staticMemberName(member);
}

export function isStorageCall(scope: ScriptScope, node: Node | null | undefined) {
  const call = unwrapExpression(node, TYPE_PARENS_CHAIN);
  if (call?.type !== "CallExpression") return false;
  const callee = unwrapExpression(call.callee, TYPE_PARENS_CHAIN);
  return (
    resolvesToImport(scope, callee, "useStorage", STORAGE_MODULES) ||
    resolvesToImport(scope, callee, "useKV", STORAGE_MODULES)
  );
}

export function constInitializer(
  scope: ScriptScope,
  identifier: Node | null | undefined,
): Node | undefined {
  if (identifier?.type !== "Identifier") return undefined;
  const defs = resolvedVariable(scope, identifier)?.defs;
  const definition = defs?.length === 1 ? defs[0] : undefined;
  if (
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.id.type === "Identifier"
  )
    return scopeNode(definition.node.init);
  return undefined;
}

function isHandlerProperty(property: Node): property is ObjectProperty {
  return (
    property.type === "Property" &&
    !property.computed &&
    propertyKey(property.key, false) === "handler"
  );
}

export function nitroHandlerFunction(
  scope: ScriptScope,
  expression: Node | null | undefined,
): HandlerFunction | undefined {
  const seen = new Set<Node>();
  const resolveHandler = (value: Node | null | undefined): HandlerFunction | undefined => {
    const node = unwrapExpression(value, TYPE_PARENS_CHAIN);
    if (!node || seen.has(node)) return undefined;
    seen.add(node);
    if (isFunction(node)) return node;
    if (node.type === "Identifier") {
      const defs = resolvedVariable(scope, node)?.defs;
      if (defs?.length !== 1) return undefined;
      const definition = defs[0];
      if (definition.type === "FunctionName") {
        // A function name is defined by a function declaration or expression, or `declare function`.
        const fn = scopeNode(definition.node);
        return fn.type === "TSDeclareFunction" || isFunction(fn) ? fn : undefined;
      }
      return resolveHandler(constInitializer(scope, node));
    }
    if (node.type !== "CallExpression") return undefined;
    const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN);
    if (!HANDLER_FACTORIES.some((name) => resolvesToImport(scope, callee, name, HANDLER_MODULES)))
      return undefined;
    const argument = unwrapExpression(node.arguments.at(0), TYPE_PARENS_CHAIN);
    if (argument?.type === "ObjectExpression")
      return resolveHandler(argument.properties.findLast(isHandlerProperty)?.value);
    return resolveHandler(argument);
  };
  return resolveHandler(expression);
}

/**
 * Follow a registered file's default export to its function or factory callback.
 */
export function nitroHandlerFunctions(scope: ScriptScope): HandlerFunction[] {
  for (const statement of scopeProgram(scope).body) {
    const exported =
      statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement.type === "ExportNamedDeclaration" && !statement.source
          ? statement.specifiers.find(
              (specifier) => propertyKey(specifier.exported, false) === "default",
            )?.local
          : undefined;
    if (exported) {
      const handler = nitroHandlerFunction(scope, exported);
      return handler ? [handler] : [];
    }
  }
  return [];
}

/**
 * Calls `visit` on each child node of `node`, in the scope's visitor-key order. Local instead of
 * core `walk`: the scope AST is walked with scope-manager's visitor keys, not oxc's.
 */
function visitChildren(scope: ScriptScope, node: Node, visit: (child: Node, parent: Node) => void) {
  for (const key of scope.visitorKeys[node.type] ?? []) {
    const value: unknown = Reflect.get(node, key);
    const children: unknown[] = Array.isArray(value) ? value : [value];
    for (const child of children) if (isNode(child)) visit(child, node);
  }
}

/** Visits every node under `node` in source order. */
export function walk(
  scope: ScriptScope,
  node: Node | null | undefined,
  visit: (node: Node) => void,
) {
  if (!node) return;
  visit(node);
  visitChildren(scope, node, (child) => walk(scope, child, visit));
}

/**
 * Visits the nodes of a handler that run when the handler runs: its body without the bodies of
 * the functions it declares. `parent` is the node that holds each visited node.
 */
export function walkOwnBody(
  scope: ScriptScope,
  fn: HandlerFunction,
  visit: (node: Node, parent: Node) => void,
) {
  const visitNode = (node: Node, parent: Node) => {
    visit(node, parent);
    if (!isFunction(node)) visitChildren(scope, node, visitNode);
  };
  if (fn.body) visitNode(fn.body, fn);
}

export function reportNode(
  ctx: RuleContext,
  node: Node,
  ruleId: string,
  severity: "error" | "warn",
  category: string,
  why: string,
  fix: string,
) {
  report(ctx, node, ruleId, severity, category, why, fix);
}
