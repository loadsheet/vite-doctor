import { isNode, type FunctionNode, type Node, type NodeOf } from "../../../../../core/ast.js";
import type { ScopeReference, ScriptScope } from "../../../../../core/internal/script-scope.js";

// Modules whose `defineConfig` and `mergeConfig` wrap a Vite config; Vite+ re-exports Vite's.
export const VITE_CONFIG_MODULES = ["vite", "vite-plus", "vitest/config"];

export type Range = [number, number];
export type SerializationHook = { range: Range; prefix: string; getter?: boolean };
export type MemberReturn = { range: Range; getter: boolean; prefix: string };
/** Call arguments by the start of the parameter they bind, for the function being executed. */
export type ArgumentBindings = Map<number, Node>;
export type ArrayMutation = {
  position: number;
  member?: NodeOf<"MemberExpression">;
  mutation?: Node;
  argumentsByBinding?: ArgumentBindings;
};
export type ObjectMutation = { position: number; key: string; value: Node };

export type AliasState = {
  source: string;
  parsed: ScriptScope;
  references: Map<number, ScopeReference>;
  initializers: Map<number, Range[]>;
  serializationHooks: Map<number, SerializationHook>;
  namespaces: Set<number>;
  bindingKeys: Map<number, string>;
  configHelpers: Set<number>;
  mergeHelpers: Set<number>;
  shadowedPromises: Set<number>;
  localCalls: Set<number>;
  memberReturns: Map<number, MemberReturn>;
  arrayMutations: Map<Node, ArrayMutation[]>;
  objectMutations: Map<Node, ObjectMutation[]>;
  syntheticObjects: Range[];
  executionRanges: Map<number, Range>;
  executedFunctions: Map<Node, Set<string>>;
  activeBindings: ArgumentBindings | undefined;
  nodesByRange: Map<string, Node>;
  members: NodeOf<"MemberExpression">[];
  calls: NodeOf<"CallExpression">[];
  getters: Set<Node>;
};

/** What `readAliasInitializers` returns: the traced aliases and the source they refer to. */
export type AliasResult = Pick<
  AliasState,
  | "initializers"
  | "bindingKeys"
  | "serializationHooks"
  | "memberReturns"
  | "configHelpers"
  | "mergeHelpers"
  | "shadowedPromises"
  | "localCalls"
  | "source"
>;

export function isViteConfigModule(value: unknown): boolean {
  return typeof value === "string" && VITE_CONFIG_MODULES.includes(value);
}

export function isFunctionNode(node: Node | null | undefined): node is FunctionNode {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

export function aliasRangeKey(start: number, end: number): string {
  return `${start}:${end}`;
}

export function aliasNodeAt(state: AliasState, range: Range): Node | undefined {
  return state.nodesByRange.get(aliasRangeKey(range[0], range[1]));
}

/** The child nodes of `node` in the scope manager's visitor-key order. */
export function aliasChildren(state: AliasState, node: Node): Node[] {
  const children: Node[] = [];
  for (const key of state.parsed.visitorKeys[node.type] ?? []) {
    const child: unknown = Reflect.get(node, key);
    if (Array.isArray(child)) {
      for (const item of child) if (isNode(item)) children.push(item);
    } else if (isNode(child)) children.push(child);
  }
  return children;
}

/** A call argument that is absent, `undefined` or `void ...`, so a parameter default applies. */
export function aliasIsMissing(state: AliasState, node: Node | null | undefined): boolean {
  return (
    !node ||
    (node.type === "Identifier" &&
      node.name === "undefined" &&
      !state.references.get(node.start)?.resolved) ||
    (node.type === "UnaryExpression" && node.operator === "void")
  );
}

/** The static name of `a.b` and `a["b"]`; a computed non-literal key has none. */
export function aliasMemberKey(member: NodeOf<"MemberExpression">): string | undefined {
  const { property } = member;
  if (member.computed) return property.type === "Literal" ? String(property.value) : undefined;
  return property.type === "Identifier" || property.type === "PrivateIdentifier"
    ? property.name
    : undefined;
}

/**
 * The text that turns a method's source into a function expression. Method ranges omit the
 * function keyword, so the range starts at its `(`.
 */
export function aliasFunctionPrefix(state: AliasState, value: FunctionNode): string {
  return value.type === "FunctionExpression" && state.source[value.start] === "("
    ? `${value.async ? "async " : ""}function${value.generator ? "*" : ""}`
    : "";
}

/** Copies the entries that start inside `range` to the same spot `offset` further on. */
export function aliasCopyEntries(state: AliasState, range: Range, offset: number) {
  copyEntries(state.bindingKeys, range, offset);
  copyEntries(state.initializers, range, offset);
  copyEntries(state.memberReturns, range, offset);
  copyEntries(state.serializationHooks, range, offset);
}

function copyEntries<T>(map: Map<number, T>, range: Range, offset: number) {
  for (const [key, entry] of map)
    if (key >= range[0] && key < range[1]) map.set(key + offset, entry);
}
