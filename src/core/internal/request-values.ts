import {
  parentOf,
  propertyIdentifier,
  staticString,
  TYPE_AND_PARENS,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
  type TypedOr,
} from "../ast.js";
import {
  nearerBinding,
  resolveBinding,
  rootOf,
  shortCircuits,
  staticValue,
  type ProgramBinding,
} from "./request-values-bindings.js";
import { flows, projectionWorkSpender } from "./request-values-flow.js";
import { findStatementBinding, patternNames } from "./script-index.js";

// Request-value flow over a Doctor script AST (nodes carry `__doctorParent`): does an expression
// hold a value that only exists for one request? Rule Packs supply what counts as a source, such as
// Nuxt's `useRoute()` or h3's `getQuery(event)`; the flow follows locals, skips functions that are
// never called, and treats `import()` as the module instance every request shares. The flow is in
// request-values-flow.ts, name resolution in request-values-bindings.ts.

/** The three function node types, as a set of names for callers that test an untyped node. */
export const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

export interface RequestValueSources {
  /** A node that is request data by itself, such as `useRoute()` or `getQuery(event)`. */
  isSource(node: Node): boolean;
  /** The declarator binding `name` at program scope whose initializer the flow follows. */
  programBinding?: ProgramBinding;
  /**
   * Whether `reference`, which resolves to parameter `index` of `fn`, holds request data, such as
   * the `event` an h3 handler receives. Without it, parameters are not resolved.
   */
  parameter?(fn: FunctionNode, index: number, reference: Node): boolean;
  /** How many local initializers the flow follows. Defaults to 2. */
  maxDepth?: number;
  /** Trace the selected value, not evaluation of other fields in a local object initializer. */
  projectObjectMembers?: boolean;
  /** Report that an intervening operation leaves a possible, but unproven, request dependency. */
  onUncertainProjection?(): void;
  /** Whether an operation is proven not to execute in the runtime being traced. */
  isSkippedOperation?(node: Node): boolean;
  /** Opt into tracing the results of promises and lexically resolved async helpers. */
  asyncCallBinding?: (callee: Node) => Node | null | undefined;
  /** An async operation whose effects must run for each request, even with no return value. */
  isRequestEffect?(node: Node): boolean;
}

/** Whether evaluating `value` reads a request source, directly or through local bindings. */
export function holdsRequestValue(
  value: Node | null | undefined,
  sources: RequestValueSources,
): boolean {
  if (!sources.projectObjectMembers) return flows(value, sources, 0);
  return flows(
    value,
    { ...sources, initializerResults: new WeakMap(), spendProjectionWork: projectionWorkSpender() },
    0,
  );
}

/** The imported export, null for a rejected binding, or undefined for an unbound identifier. */
export function requestImportName(
  callee: Node | null | undefined,
  acceptsSource: (source: string) => boolean,
): string | null | undefined {
  const namespace = callee?.type === "MemberExpression";
  const binding = namespace ? unwrapExpression(callee.object, TYPE_AND_PARENS) : callee;
  if (binding?.type !== "Identifier" || !resolvesToModuleBinding(binding, binding.name))
    return null;
  const root = rootOf(binding);
  for (const statement of root.type === "Program" ? root.body : []) {
    if (statement.type !== "ImportDeclaration") continue;
    for (const specifier of statement.specifiers) {
      if (specifier.local.name !== binding.name) continue;
      if (
        statement.importKind === "type" ||
        (specifier.type === "ImportSpecifier" && specifier.importKind === "type")
      )
        return null;
      if (!acceptsSource(statement.source.value)) return null;
      if (namespace && specifier.type === "ImportNamespaceSpecifier")
        return staticMemberName(callee) ?? null;
      if (!namespace && specifier.type === "ImportSpecifier")
        return specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.value;
      return null;
    }
  }
  return namespace || moduleNames(binding).has(binding.name) ? null : undefined;
}

/** The name `a.b`, `a["b"]` and `` a[`b`] `` spell, and `b` for `a.#b`. */
export function staticMemberName(node: Node | null | undefined): string | undefined {
  if (node?.type !== "MemberExpression") return undefined;
  return node.computed ? staticRequestString(node.property) : propertyIdentifier(node);
}

/** The value of a string literal or a template literal without expressions, through wrappers. */
export function staticRequestString(node: Node | null | undefined): string | undefined {
  return staticString(node, TYPE_AND_PARENS);
}

/** Whether `node` refers to the program-scope binding `name` rather than a nearer declaration. */
export function resolvesToModuleBinding(node: Node, name: string): boolean {
  let child = node;
  for (let current = parentOf(node); current; current = parentOf(current)) {
    if (current.type === "Program") return true;
    if (nearerBinding(current, child, name)) return false;
    child = current;
  }
  return false;
}

/** The declaration `node` refers to, as `findStatementBinding` finds it at program scope. */
export function resolveLexicalBinding<T extends Node>(
  node: T,
  programBinding?: ProgramBinding,
): TypedOr<T, Node | null>;
export function resolveLexicalBinding(
  node: Node,
  programBinding: ProgramBinding = findStatementBinding,
): Node | null {
  // A probe that only carries `name` and `__doctorParent` resolves like an identifier does.
  return isNamedNode(node) ? resolveBinding(node, programBinding) : null;
}

/** Whether the right side of `node`, a logical expression, never runs: `0 && x`, `1 || x`. */
export function logicalRightIsSkipped(
  node: NodeOf<"LogicalExpression">,
  programBinding?: ProgramBinding,
): boolean {
  return shortCircuits(node.operator, staticValue(node.left, programBinding, 0));
}

function isNamedNode(node: Node): node is Node & { name: string } {
  return "name" in node && typeof node.name === "string";
}

const moduleNamesByProgram = new WeakMap<Node, Set<string>>();

/** Names that imports and top-level declarations bind in the program that contains `node`. */
export function moduleNames(node: Node): Set<string> {
  const root = rootOf(node);
  let names = moduleNamesByProgram.get(root);
  if (names) return names;
  names = new Set<string>();
  for (const statement of root.type === "Program" ? root.body : []) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (statement.type === "ImportDeclaration")
      for (const specifier of statement.specifiers) names.add(specifier.local.name);
    else if (declaration?.type === "FunctionDeclaration" && declaration.id)
      names.add(declaration.id.name);
    else if (declaration?.type === "VariableDeclaration")
      for (const declarator of declaration.declarations)
        for (const name of patternNames(declarator.id)) names.add(name);
  }
  moduleNamesByProgram.set(root, names);
  return names;
}

/** `a`, `a.b`, `this.a`, `f().b`, or `.b` for a callee the name cannot spell. */
export function calleeName(node: Node | null | undefined): string | null {
  if (node?.type === "Identifier") return node.name;
  if (node?.type !== "MemberExpression" || node.computed) return null;
  const { object, property } = node;
  if (object.type === "CallExpression")
    return `${calleeName(unwrapExpression(object.callee, TYPE_AND_PARENS)) ?? ""}().${property.name}`;
  const receiver =
    object.type === "ThisExpression"
      ? "this"
      : calleeName(unwrapExpression(object, TYPE_AND_PARENS));
  return receiver ? `${receiver}.${property.name}` : `.${property.name}`;
}
