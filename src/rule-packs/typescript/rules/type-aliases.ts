import type { TSType } from "oxc-parser";
import { importedName, isNode, type Node, type NodeOf } from "../../../core/ast.js";
import { getNodeVisitorKeys } from "../../../core/internal/visitor-keys.js";
import { type Namespace, typeParameters } from "./shared.js";

type Declaration = Node | Namespace;
type Scope = { parent?: Scope; bindings: Map<string, Declaration[]> };
type Substitution = { node: TSType; substitutions: Map<Declaration, Substitution> };

type ResolverState = {
  scopes: WeakMap<object, Scope>;
  aliases: NodeOf<"TSTypeAliasDeclaration">[];
  importSources: WeakMap<object, string>;
  namespaces: WeakMap<Scope, Map<string, Scope>>;
};

export function createTypeAliasResolver(program: Node) {
  const state: ResolverState = {
    scopes: new WeakMap(),
    aliases: [],
    importSources: new WeakMap(),
    namespaces: new WeakMap(),
  };
  collect(state, program, { bindings: new Map() });
  return {
    aliases: state.aliases,
    resolvesToKeyword: (node: TSType | null | undefined, keyword: string) =>
      resolvesToKeyword(state, node, keyword),
    rootBinding: (node: Node, name: string, namespace: boolean) =>
      rootBinding(state, node, name, namespace),
  };
}

function bind(scope: Scope, name: string, node: Declaration) {
  const bindings = scope.bindings.get(name) ?? [];
  bindings.push(node);
  scope.bindings.set(name, bindings);
}

function collectNamespace(
  state: ResolverState,
  node: Namespace,
  outer: Scope,
  exports?: Scope,
): boolean {
  if (node.id.type === "TSQualifiedName") {
    collectNamespace(
      state,
      { ...node, id: node.id.left, body: { ...node, id: node.id.right } },
      outer,
      exports,
    );
    return true;
  }
  if (node.id.type !== "Identifier") return false;
  bind(exports ?? outer, node.id.name, node);
  if (!node.body) return false;
  const owner = exports ?? outer;
  let members = state.namespaces.get(owner);
  if (!members) state.namespaces.set(owner, (members = new Map()));
  let shared = members.get(node.id.name);
  if (!shared) {
    shared = { parent: owner, bindings: new Map() };
    members.set(node.id.name, shared);
  }
  const local: Scope = { parent: shared, bindings: new Map() };
  state.scopes.set(node, outer);
  state.scopes.set(node.body, local);
  if (node.body.type === "TSModuleDeclaration") {
    collectNamespace(state, node.body, local, shared);
    return true;
  }
  for (const statement of node.body.body) {
    if (statement.type === "ExportNamedDeclaration" && statement.declaration) {
      state.scopes.set(statement, local);
      collect(state, statement.declaration, local, shared);
    } else {
      collect(state, statement, local);
    }
  }
  return true;
}

function collect(state: ResolverState, node: Node, outer: Scope, exports?: Scope) {
  if (node.type === "ImportDeclaration") {
    for (const specifier of node.specifiers) state.importSources.set(specifier, node.source.value);
  }
  if (node.type === "TSModuleDeclaration" && collectNamespace(state, node, outer, exports)) return;
  if (
    (node.type === "TSTypeAliasDeclaration" ||
      node.type === "TSInterfaceDeclaration" ||
      node.type === "TSEnumDeclaration" ||
      node.type === "ClassDeclaration" ||
      node.type === "TSImportEqualsDeclaration") &&
    node.id?.name
  ) {
    bind(exports ?? outer, node.id.name, node);
    if (node.type === "TSTypeAliasDeclaration") state.aliases.push(node);
  }
  if (
    node.type === "ImportSpecifier" ||
    node.type === "ImportDefaultSpecifier" ||
    node.type === "ImportNamespaceSpecifier"
  )
    bind(outer, node.local.name, node);
  const parameters = typeParameters(node);
  const ownsScope =
    parameters.length ||
    [
      "BlockStatement",
      "TSModuleBlock",
      "StaticBlock",
      "SwitchStatement",
      "ClassExpression",
    ].includes(node.type);
  const scope = ownsScope ? { parent: outer, bindings: new Map<string, Declaration[]>() } : outer;
  if (node.type === "ClassExpression" && node.id?.name) bind(scope, node.id.name, node);
  for (const parameter of parameters) bind(scope, parameter.name.name, parameter);
  state.scopes.set(node, scope);
  for (const key of getNodeVisitorKeys(node)) {
    const value: unknown = Reflect.get(node, key);
    for (const child of Array.isArray(value) ? value : [value]) {
      if (isNode(child)) collect(state, child, scope);
    }
  }
}

function binding(state: ResolverState, node: NodeOf<"TSTypeReference">): Declaration | null {
  const parts: string[] = [];
  let name = node.typeName;
  while (name.type === "TSQualifiedName") {
    parts.unshift(name.right.name);
    name = name.left;
  }
  if (name.type !== "Identifier") return null;
  if (parts.length) {
    let owner = state.scopes.get(node);
    while (owner && !owner.bindings.has(name.name)) owner = owner.parent;
    for (const part of [name.name, ...parts.slice(0, -1)]) {
      const declarations = owner?.bindings.get(part);
      if (
        !owner ||
        !declarations?.length ||
        declarations.some(
          (declaration) =>
            ![
              "TSModuleDeclaration",
              "ClassDeclaration",
              "TSInterfaceDeclaration",
              "TSEnumDeclaration",
            ].includes(declaration.type),
        )
      )
        return null;
      const classes = declarations.filter((declaration) => declaration.type === "ClassDeclaration");
      const hasEnums = declarations.some((declaration) => declaration.type === "TSEnumDeclaration");
      const hasInterfaces = declarations.some(
        (declaration) => declaration.type === "TSInterfaceDeclaration",
      );
      if (classes.length > 1 || (hasEnums && (classes.length > 0 || hasInterfaces))) return null;
      owner = state.namespaces.get(owner)?.get(part);
    }
    const found = owner?.bindings
      .get(parts[parts.length - 1])
      ?.filter((declaration) => declaration.type !== "TSModuleDeclaration");
    return found?.length === 1 ? found[0] : null;
  }
  for (let scope = state.scopes.get(node); scope; scope = scope.parent) {
    // Namespaces occupy the namespace/value spaces, not the bare type space.
    const found = scope.bindings
      .get(name.name)
      ?.filter((declaration) => declaration.type !== "TSModuleDeclaration");
    if (found?.length) return found.length === 1 ? found[0] : null;
  }
  return null;
}

function resolvesToKeyword(
  state: ResolverState,
  node: TSType | null | undefined,
  keyword: string,
): boolean {
  let remaining = 256;
  function resolve(
    current: TSType | null | undefined,
    substitutions: Map<Declaration, Substitution>,
  ): boolean {
    if (!current || --remaining < 0) return false;
    if (current.type === keyword) return true;
    if (current.type === "TSParenthesizedType")
      return resolve(current.typeAnnotation, substitutions);
    if (current.type === "TSUnionType")
      return current.types.some((part) => resolve(part, substitutions));
    if (current.type !== "TSTypeReference") return false;
    const target = binding(state, current);
    if (!target) return false;
    const replacement = substitutions.get(target);
    if (replacement) return resolve(replacement.node, replacement.substitutions);
    if (target.type !== "TSTypeAliasDeclaration") return false;
    const parameters = target.typeParameters?.params ?? [];
    const arguments_ = current.typeArguments?.params ?? [];
    if (arguments_.length > parameters.length) return false;
    const next = new Map<Declaration, Substitution>();
    for (const [index, parameter] of parameters.entries()) {
      const argument = arguments_.at(index) ?? parameter.default;
      if (!argument) return false;
      next.set(parameter, {
        node: argument,
        substitutions: arguments_[index] ? substitutions : new Map(next),
      });
    }
    return resolve(target.typeAnnotation, next);
  }
  return resolve(node, new Map());
}

function rootBinding(
  state: ResolverState,
  node: Node,
  name: string,
  namespace: boolean,
): Declaration | null {
  for (let scope = state.scopes.get(node); scope; scope = scope.parent) {
    const found = scope.bindings
      .get(name)
      ?.filter((declaration) => namespace || declaration.type !== "TSModuleDeclaration");
    if (found?.length) {
      const first = found[0];
      // The SFC parser combines script and script-setup imports. Vue deduplicates
      // imports with the same source and imported name across those blocks.
      const source = state.importSources.get(first);
      const imported = first.type === "ImportSpecifier" ? importedName(first) : undefined;
      return found.every(
        (declaration) =>
          declaration === first ||
          (source !== undefined &&
            state.importSources.get(declaration) === source &&
            declaration.type === first.type &&
            (declaration.type !== "ImportSpecifier" || importedName(declaration) === imported)),
      )
        ? first
        : null;
    }
  }
  return null;
}
