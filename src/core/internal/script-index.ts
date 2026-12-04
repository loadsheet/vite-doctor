import {
  isFunctionNode,
  isNode,
  type Node,
  type NodeOf,
  type NodeType,
  patternNames as bindingNames,
  type TypedOr,
} from "../ast.js";
import { walkScriptLocal } from "../rule-authoring.js";

// Execution analysis resolves the same bindings and writes for every candidate node, so each root
// is indexed once and reused. This relies on script ASTs staying immutable after parsing.

const typedNodes = new WeakMap<object, { all: Node[]; byTypes: Map<string, Node[]> }>();

/** Nodes under `root` with one of `types`, in the same order `walkScriptLocal` visits them. */
export function scriptNodesOfType<R, T extends NodeType>(
  root: R,
  ...types: T[]
): TypedOr<R, NodeOf<T>>[];
export function scriptNodesOfType<R>(root: R, ...types: string[]): TypedOr<R, Node>[];
export function scriptNodesOfType(root: unknown, ...types: string[]): Node[] {
  if (!root || typeof root !== "object") return [];
  let index = typedNodes.get(root);
  if (!index) {
    const all: Node[] = [];
    walkScriptLocal(root, (node) => all.push(node));
    index = { all, byTypes: new Map() };
    typedNodes.set(root, index);
  }
  const key = types.join(",");
  let nodes = index.byTypes.get(key);
  if (!nodes) {
    const wanted = new Set(types);
    nodes = index.all.filter((node) => wanted.has(node.type));
    index.byTypes.set(key, nodes);
  }
  return nodes;
}

/**
 * Every name `patternBinds(pattern, name)` accepts, added to `names`. Unlike `patternNames` in
 * core/ast.ts, a constructor parameter property (`private x`) binds no name here.
 */
export function patternNames(node: Node | null | undefined, names: string[] = []): string[] {
  if (node?.type !== "TSParameterProperty") names.push(...bindingNames(node));
  return names;
}

const functionVars = new WeakMap<object, Map<string, NodeOf<"VariableDeclarator">>>();

/** First `var` declarator binding `name` inside a function body, without entering nested functions. */
export function findFunctionVar<T>(
  node: T,
  name: string,
): TypedOr<T, NodeOf<"VariableDeclarator"> | null>;
export function findFunctionVar(node: unknown, name: string): NodeOf<"VariableDeclarator"> | null {
  if (!node || typeof node !== "object") return null;
  let vars = functionVars.get(node);
  if (!vars) {
    vars = new Map();
    collectFunctionVars(node, vars);
    functionVars.set(node, vars);
  }
  return vars.get(name) ?? null;
}

function collectFunctionVars(node: unknown, vars: Map<string, NodeOf<"VariableDeclarator">>) {
  if (!node || typeof node !== "object") return;
  if (isNode(node)) {
    if (isFunctionNode(node) || node.type === "StaticBlock" || node.type === "TSModuleBlock")
      return;
    if (node.type === "VariableDeclaration" && node.kind === "var") {
      for (const item of node.declarations)
        for (const name of patternNames(item.id)) if (!vars.has(name)) vars.set(name, item);
      return;
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "__doctorParent" || key === "parent") continue;
    collectFunctionVars(value, vars);
  }
}

const statementBindings = new WeakMap<object, Map<string, Node>>();

/** First declaration binding `name` among the statements a scope node owns directly. */
export function findStatementBinding<T extends Node>(
  scope: T,
  name: string,
): TypedOr<T, Node | null>;
export function findStatementBinding(scope: Node, name: string): Node | null {
  const statements = scopeStatements(scope);
  if (!statements) return null;
  let bindings = statementBindings.get(scope);
  if (!bindings) {
    bindings = new Map();
    for (const statement of statements) {
      const declaration =
        (statement.type === "ExportNamedDeclaration" ||
          statement.type === "ExportDefaultDeclaration") &&
        statement.declaration
          ? statement.declaration
          : statement;
      const declared: [string, Node][] = [];
      if (declaration.type === "TSModuleDeclaration") {
        if (!declaration.declare && !isErasedNamespaceBody(declaration.body)) {
          let id: Node = declaration.id;
          while (id.type === "TSQualifiedName") id = id.left;
          if (id.type === "Identifier") declared.push([id.name, declaration]);
        }
      } else if (
        declaration.type === "FunctionDeclaration" ||
        declaration.type === "ClassDeclaration" ||
        declaration.type === "TSEnumDeclaration" ||
        declaration.type === "TSImportEqualsDeclaration"
      ) {
        if (declaration.id) declared.push([declaration.id.name, declaration]);
      } else if (declaration.type === "VariableDeclaration") {
        for (const item of declaration.declarations)
          for (const name of patternNames(item.id)) declared.push([name, item]);
      } else if (declaration.type === "ImportDeclaration") {
        for (const item of declaration.specifiers) declared.push([item.local.name, item]);
      }
      for (const [name, binding] of declared) if (!bindings.has(name)) bindings.set(name, binding);
    }
    statementBindings.set(scope, bindings);
  }
  return bindings.get(name) ?? null;
}

function isErasedNamespaceBody(body: Node | null): boolean {
  if (body?.type === "TSModuleDeclaration") return isErasedNamespaceBody(body.body);
  if (body?.type !== "TSModuleBlock") return false;
  return body.body.every((statement) => {
    const member =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;
    if (!member)
      return statement.type === "ExportNamedDeclaration" && statement.exportKind === "type";
    if (member.type === "TSModuleDeclaration") return isErasedNamespaceBody(member.body);
    return member.type === "TSInterfaceDeclaration" || member.type === "TSTypeAliasDeclaration";
  });
}

/** The statements a scope node owns directly, or undefined for a node that is not such a scope. */
function scopeStatements(scope: Node): readonly Node[] | undefined {
  switch (scope.type) {
    case "Program":
    case "BlockStatement":
    case "StaticBlock":
    case "TSModuleBlock":
      return scope.body;
    case "ForStatement":
      return scope.init ? [scope.init] : [];
    case "ForOfStatement":
    case "ForInStatement":
      return [scope.left];
    case "SwitchStatement":
      return scope.cases.flatMap((item) => item.consequent);
    default:
      return undefined;
  }
}

type MemoLevel = Map<unknown, unknown>;

/**
 * Memoizes a pure analysis over one parent map. Keys compare by identity, so callers must pass the
 * same objects for equivalent inputs; fresh synthetic objects only miss the cache.
 */
export function memoizeAnalysis<T>(
  store: WeakMap<object, MemoLevel>,
  parents: object,
  keys: unknown[],
  compute: () => T,
): T {
  let level = store.get(parents);
  if (!level) {
    level = new Map();
    store.set(parents, level);
  }
  for (const key of keys.slice(0, -1)) {
    // Every level above the last holds the next level's map.
    let next = level.get(key) as MemoLevel | undefined;
    if (!next) {
      next = new Map();
      level.set(key, next);
    }
    level = next;
  }
  const last = keys.at(-1);
  // The last level holds what `compute` returned for these keys.
  if (level.has(last)) return level.get(last) as T;
  const value = compute();
  level.set(last, value);
  return value;
}
