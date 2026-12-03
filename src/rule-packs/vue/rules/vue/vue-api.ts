import type { Expression, Program } from "oxc-parser";
import type { RuleContext } from "../../../../core/index.js";
import {
  fileScriptScope,
  perFile,
  type ScopeReference,
  type ScopeVariable,
  type ScriptScope,
} from "../../../../core/internal/script-scope.js";
import {
  declaredVariables,
  isFunctionNode,
  isNode,
  scopeNode,
  scopeProgram,
  TYPE_WRAPPERS,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
  type NodeType,
  type WrapperSet,
} from "../../../../core/ast.js";

const VUE_API_SOURCES = /^(?:vue|vue-demi|@vue\/(?:runtime-core|runtime-dom|reactivity)|#imports)$/;
/** Scope analysis produces no parentheses, so the wrappers left are TypeScript syntax. */
const TS_WRAPPERS: WrapperSet = new Set([...TYPE_WRAPPERS, "TSInstantiationExpression"]);

type Definition = ScopeVariable["defs"][number];
/** A node of the scope AST as scope-manager types it (TS-ESTree). The objects are oxc nodes. */
export type ScopeTreeNode = ScopeReference["identifier"] | Definition["node"] | Definition["name"];
/** A node of the scope AST: scope analysis parses with ranges, so every node carries one. */
export type ScopeAstNode<T extends Node = Node> = T & { range: [number, number] };

/** The file's script scope with parent links, so Rules can walk up from scope references. */
export interface IndexedScript extends ScriptScope {
  ast: Program;
  parent(node: Node | ScopeTreeNode | undefined): ScopeAstNode | undefined;
  /** The nearest enclosing function, or `undefined` at module (and `<script setup>`) level. */
  owner(node: Node | ScopeTreeNode | undefined): ScopeAstNode<FunctionNode> | undefined;
  nodes<T extends NodeType>(type: T): ScopeAstNode<NodeOf<T>>[];
  /** The outermost scope node of `type` starting at `offset`, which maps a visitor node onto this AST. */
  nodeAt<T extends NodeType>(type: T, offset: number): ScopeAstNode<NodeOf<T>> | undefined;
}

/** `node`, typed as the scope AST node it is. */
export function scopeAstNode(node: Node | ScopeTreeNode): ScopeAstNode {
  // Boundary: scope-manager types its nodes as TS-ESTree, and the oxc types leave `range`
  // optional; the scope AST is oxc parsed with ranges.
  return node as ScopeAstNode;
}

export function indexedScript(ctx: RuleContext): IndexedScript | null {
  return perFile(ctx, "vue-indexed-script", () => {
    const scope = fileScriptScope(ctx);
    return scope ? indexScriptScope(scope) : null;
  });
}

export function indexScriptScope(scope: ScriptScope): IndexedScript {
  const parents = new Map<object, ScopeAstNode | undefined>();
  const owners = new Map<object, ScopeAstNode<FunctionNode> | undefined>();
  const byType = new Map<NodeType, ScopeAstNode[]>();
  const visit = (
    node: ScopeAstNode,
    parent: ScopeAstNode | undefined,
    owner: ScopeAstNode<FunctionNode> | undefined,
  ) => {
    parents.set(node, parent);
    owners.set(node, owner);
    let list = byType.get(node.type);
    if (!list) byType.set(node.type, (list = []));
    list.push(node);
    const childOwner = isFunctionNode(node) ? node : owner;
    for (const key of scope.visitorKeys[node.type] ?? []) {
      const value: unknown = Reflect.get(node, key);
      if (Array.isArray(value)) {
        for (const child of value) if (isNode(child)) visit(scopeAstNode(child), node, childOwner);
      } else if (isNode(value)) visit(scopeAstNode(value), node, childOwner);
    }
  };
  const ast = scopeProgram(scope);
  visit(scopeAstNode(ast), undefined, undefined);
  const byStart = new Map<NodeType, Map<number, ScopeAstNode>>();
  const nodesOf = <T extends NodeType>(type: T) =>
    // Boundary: `byType` files each node under its own `type`, so a list holds only `NodeOf<T>`.
    (byType.get(type) ?? []) as ScopeAstNode<NodeOf<T>>[];
  return {
    ast,
    scopeManager: scope.scopeManager,
    visitorKeys: scope.visitorKeys,
    get references() {
      return scope.references;
    },
    parent: (node) => (node ? parents.get(node) : undefined),
    owner: (node) => (node ? owners.get(node) : undefined),
    nodes: nodesOf,
    nodeAt<T extends NodeType>(type: T, offset: number) {
      let starts = byStart.get(type);
      if (!starts) {
        byStart.set(type, (starts = new Map()));
        // Pre-order keeps the outer node when several start together, as in `a()()`.
        for (const node of nodesOf(type)) {
          const start = node.range[0];
          if (!starts.has(start)) starts.set(start, node);
        }
      }
      // Boundary: `starts` was filled from `nodesOf(type)` above.
      return starts.get(offset) as ScopeAstNode<NodeOf<T>> | undefined;
    },
  };
}

export function unwrapTs<T extends Node | null | undefined>(node: T): T | Expression {
  return unwrapExpression(node, TS_WRAPPERS);
}

function isTsWrapper(node: ScopeAstNode | undefined): node is ScopeAstNode {
  const types: ReadonlySet<string> = TS_WRAPPERS;
  return node !== undefined && types.has(node.type);
}

/** The parent of `node`, skipping TypeScript wrappers such as `as` and `satisfies`. */
export function valueParent(
  script: IndexedScript,
  node: Node | ScopeTreeNode,
): [ScopeAstNode | undefined, ScopeAstNode];
export function valueParent(
  script: IndexedScript,
  node: Node | ScopeTreeNode | undefined,
): [ScopeAstNode | undefined, ScopeAstNode | undefined];
export function valueParent(
  script: IndexedScript,
  node: Node | ScopeTreeNode | undefined,
): [ScopeAstNode | undefined, ScopeAstNode | undefined] {
  let child = node && scopeAstNode(node);
  let parent = script.parent(node);
  while (isTsWrapper(parent)) {
    child = parent;
    parent = script.parent(parent);
  }
  return [parent, child];
}

/**
 * The name an import or export specifier, or a non-computed key, spells. Kept apart from core
 * `propertyKey`: it gives no name for a template literal.
 */
export function propertyName(node: Node | null | undefined): string | undefined {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

/**
 * `b` for `a.b`, `a["b"]` and `a.#b`. Kept apart from core `memberName`, which names no private
 * field and names `` a[`b`] ``.
 */
export function memberName(node: Node | null | undefined): string | undefined {
  if (node?.type !== "MemberExpression") return undefined;
  if (!node.computed) return node.property.name;
  return node.property.type === "Literal" && typeof node.property.value === "string"
    ? node.property.value
    : undefined;
}

/**
 * The Vue API `callee` calls when it is one of `names`: an import from Vue, a member of a Vue
 * namespace import, or an unbound name such as a Nuxt or unplugin-auto-import auto-import.
 */
export function vueApiCall(
  script: ScriptScope,
  node: Node,
  names: ReadonlySet<string>,
): string | undefined {
  const callee = unwrapTs(node);
  if (callee.type === "Identifier") {
    const variable = script.references.get(callee)?.resolved;
    if (!variable) return names.has(callee.name) ? callee.name : undefined;
    const imported = vueImportName(variable);
    return imported && names.has(imported) ? imported : undefined;
  }
  if (callee.type !== "MemberExpression") return undefined;
  const name = memberName(callee);
  if (!name || !names.has(name) || callee.object.type !== "Identifier") return undefined;
  const variable = script.references.get(callee.object)?.resolved;
  return variable && vueImportName(variable) === "*" ? name : undefined;
}

function vueImportName(variable: ScopeVariable): string | undefined {
  for (const definition of variable.defs) {
    if (definition.type !== "ImportBinding") continue;
    const declaration = scopeNode(definition.parent);
    if (
      declaration.type !== "ImportDeclaration" ||
      declaration.importKind === "type" ||
      !VUE_API_SOURCES.test(declaration.source.value)
    )
      return undefined;
    const specifier = scopeNode(definition.node);
    if (specifier.type === "ImportNamespaceSpecifier") return "*";
    if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") return undefined;
    return propertyName(specifier.imported);
  }
  return undefined;
}

/** The variable a `const name = <init>` declarator binds, when it is a plain identifier. */
export function constBinding(
  script: IndexedScript,
  declarator: NodeOf<"VariableDeclarator">,
): ScopeVariable | undefined {
  const { id } = declarator;
  const declaration = script.parent(declarator);
  if (
    id.type !== "Identifier" ||
    declaration?.type !== "VariableDeclaration" ||
    declaration.kind !== "const"
  )
    return undefined;
  return declaredVariables(script, declarator).find((variable) =>
    variable.identifiers.some((identifier) => scopeNode(identifier) === id),
  );
}
