import { getNodeVisitorKeys } from "../../../../core/internal/visitor-keys.js";
import { isFunctionNode, walkScriptLocal } from "../shared.js";
import {
  isNode,
  patternNames,
  unwrapExpression,
  TYPE_AND_PARENS,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import type { Binding, BindingKey, Callable, Path, ResolveBinding, Subject } from "./paths.js";

type Identifier = NodeOf<"Identifier">;

const stableConditionsCache = new WeakMap<Node, Set<string>>();

export function stableConditions(node: Node): Set<string> {
  let conditions = stableConditionsCache.get(node);
  if (!conditions) stableConditionsCache.set(node, (conditions = collectStableConditions(node)));
  return conditions;
}

function collectStableConditions(node: Node): Set<string> {
  const uses = new Map<string, number>();
  const unstable = new Set<string>();
  const assignments = new Set<Node>();
  const skipped = unreferencedFunctionNodes(node);
  const nested = new Set<Node>();
  walkScriptLocal(node, (child: Node) => {
    if (isFunctionNode(child)) walkScriptLocal(child, (descendant: Node) => nested.add(descendant));
    if (nested.has(child)) return;
    if (child.type === "ExpressionStatement") assignments.add(child.expression);
    if (child.type === "ForStatement" && child.update) assignments.add(child.update);
  });
  walkScriptLocal(node, (child: Node) => {
    if (skipped.has(child)) return;
    if (child.type === "CallExpression") {
      for (const argument of child.arguments)
        if (argument.type === "Identifier")
          uses.set(argument.name, (uses.get(argument.name) ?? 0) + 1);
    }
    if (
      child.type === "IfStatement" ||
      child.type === "WhileStatement" ||
      child.type === "DoWhileStatement" ||
      (child.type === "ForStatement" && child.test)
    ) {
      const record = (candidate: Node | null): void => {
        const test = unwrapExpression(candidate, TYPE_AND_PARENS);
        if (!test) return;
        if (test.type === "UnaryExpression" && test.operator === "!") record(test.argument);
        else if (test.type === "LogicalExpression" && ["&&", "||"].includes(test.operator)) {
          record(test.left);
          record(test.right);
        } else if (test.type === "Identifier") uses.set(test.name, (uses.get(test.name) ?? 0) + 1);
      };
      record(child.test);
    }
    if (
      child.type === "VariableDeclarator" &&
      child.id.type === "Identifier" &&
      child.init?.type === "Literal" &&
      typeof child.init.value === "boolean"
    ) {
      uses.set(child.id.name, (uses.get(child.id.name) ?? 0) + 1);
      return;
    }
    if (
      (child.type === "VariableDeclarator" && child.id.type !== "Identifier") ||
      child.type === "CatchClause"
    ) {
      walkScriptLocal(child.type === "CatchClause" ? child.param : child.id, (binding: Node) => {
        if (binding.type === "Identifier") unstable.add(binding.name);
      });
    }
    if (child.type === "ForInStatement" || child.type === "ForOfStatement") {
      walkScriptLocal(child.left, (target: Node) => {
        if (target.type === "Identifier") unstable.add(target.name);
      });
    }
    if (child.type === "AssignmentExpression" || child.type === "UpdateExpression") {
      if (
        child.type === "AssignmentExpression" &&
        !nested.has(child) &&
        assignments.has(child) &&
        child.operator === "=" &&
        child.left.type === "Identifier" &&
        child.right.type === "Literal" &&
        typeof child.right.value === "boolean"
      ) {
        uses.set(child.left.name, (uses.get(child.left.name) ?? 0) + 1);
        return;
      }
      walkScriptLocal(
        child.type === "AssignmentExpression" ? child.left : child.argument,
        (target: Node) => {
          if (target.type === "Identifier") unstable.add(target.name);
        },
      );
    }
  });
  return new Set(
    [...uses].filter(([name, count]) => count > 1 && !unstable.has(name)).map(([name]) => name),
  );
}

/** A statement list: a block's or program's body, or the cases of a switch gathered into one. */
type StatementList = { readonly body: readonly Node[] };

export function lexicalTDZ(node: StatementList, path: Path): Set<BindingKey> {
  const uninitialized = new Set(path.uninitialized);
  for (const statement of node.body) {
    const patterns: (Node | null)[] =
      statement.type === "VariableDeclaration" && statement.kind !== "var"
        ? statement.declarations.map((declaration) => declaration.id)
        : statement.type === "ClassDeclaration"
          ? [statement.id]
          : [];
    for (const pattern of patterns)
      for (const name of bindingNames(pattern)) {
        const binding =
          statement.type === "ClassDeclaration"
            ? statement.id
            : path.resolveBinding({ name }, pattern ?? undefined);
        if (binding) uninitialized.add(binding);
      }
  }
  return uninitialized;
}

export function blockBindings(node: StatementList): Set<string> {
  const names = new Set<string>();
  for (const statement of node.body) {
    if (statement.type === "VariableDeclaration" && statement.kind !== "var") {
      for (const declaration of statement.declarations)
        for (const name of bindingNames(declaration.id)) names.add(name);
    } else if (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") {
      if (statement.id) names.add(statement.id.name);
    }
  }
  return names;
}

const stableBindingCache = new WeakMap<Node, Map<string | undefined, boolean>>();

/** The name a binding declares; a class binding and a name that did not resolve have none. */
export function bindingName(binding: BindingKey): string | undefined {
  return binding?.type === "Identifier" ? binding.name : undefined;
}

export function stableBinding(body: Node, name: string | undefined): boolean {
  let byName = stableBindingCache.get(body);
  if (!byName) stableBindingCache.set(body, (byName = new Map()));
  let stable = byName.get(name);
  if (stable === undefined) byName.set(name, (stable = collectStableBinding(body, name)));
  return stable;
}

function collectStableBinding(body: Node, name: string | undefined): boolean {
  let stable = true;
  const skipped = unreferencedFunctionNodes(body);
  const nested = new Set<Node>();
  // A catch clause without a parameter has no name, which equals an unnamed binding.
  const catchesName = (node: NodeOf<"CatchClause">) =>
    (node.param?.type === "Identifier" ? node.param.name : undefined) === name;
  walkScriptLocal(body, (node: Node) => {
    if (skipped.has(node) || nested.has(node)) return;
    if (
      (node !== body &&
        node.type === "BlockStatement" &&
        name !== undefined &&
        blockBindings(node).has(name)) ||
      (isFunctionNode(node) && node.params.some((param) => assignsBinding(param, name))) ||
      (node.type === "CatchClause" && catchesName(node))
    ) {
      walkScriptLocal(node, (child: Node) => nested.add(child));
      return;
    }
    if (
      (node.type === "VariableDeclarator" && assignsBinding(node.id, name)) ||
      (node.type === "AssignmentExpression" && assignsBinding(node.left, name)) ||
      (node.type === "UpdateExpression" &&
        (node.argument.type === "Identifier" ? node.argument.name : undefined) === name) ||
      (node.type === "CatchClause" && catchesName(node))
    )
      stable = false;
  });
  return stable;
}

const functionLocalNamesCache = new WeakMap<FunctionNode, readonly string[]>();

export function functionLocalNames(fn: FunctionNode): readonly string[] {
  let names = functionLocalNamesCache.get(fn);
  if (names) return names;
  const local = new Set<string>();
  const nested = new Set<Node>();
  walkScriptLocal(fn.body, (child: Node) => {
    if (isFunctionNode(child)) walkScriptLocal(child, (descendant: Node) => nested.add(descendant));
    if (nested.has(child) || child.type !== "VariableDeclaration" || child.kind !== "var") return;
    for (const declaration of child.declarations)
      for (const name of bindingNames(declaration.id)) local.add(name);
  });
  for (const param of fn.params) for (const name of bindingNames(param)) local.add(name);
  functionLocalNamesCache.set(fn, (names = [...local]));
  return names;
}

const callReferencesCache = new WeakMap<Node, readonly Identifier[]>();

export function callReferences(node: Node): readonly Identifier[] {
  let references = callReferencesCache.get(node);
  if (references) return references;
  const found: Identifier[] = [];
  walkScriptLocal(node, (child: Node) => {
    if (child.type !== "CallExpression") return;
    for (const reference of [child.callee, ...child.arguments])
      if (reference.type === "Identifier") found.push(reference);
  });
  callReferencesCache.set(node, (references = found));
  return references;
}

export function isLocalCallable(node: Node | null | undefined): node is Callable {
  return isFunctionNode(node) || node?.type === "ClassExpression";
}

type LexicalBindings = {
  names: Map<FunctionNode, Binding>;
  resolve: ResolveBinding;
};

const lexicalBindingsCache = new WeakMap<Node, LexicalBindings>();

export function lexicalBindings(root: Node): LexicalBindings {
  let lexical = lexicalBindingsCache.get(root);
  if (!lexical) lexicalBindingsCache.set(root, (lexical = collectLexicalBindings(root)));
  return lexical;
}

function collectLexicalBindings(root: Node): LexicalBindings {
  type Scope = { parent?: Scope; bindings: Map<string, Binding>; functionScope?: boolean };
  const scopes = new Map<Node, Scope>();
  const names = new Map<FunctionNode, Binding>();
  function bind(pattern: Node | null | undefined, scope: Scope) {
    if (!pattern) return;
    if (pattern.type === "Identifier") {
      if (!scope.bindings.has(pattern.name)) scope.bindings.set(pattern.name, pattern);
    } else if (pattern.type === "AssignmentPattern") bind(pattern.left, scope);
    else if (pattern.type === "RestElement") bind(pattern.argument, scope);
    else if (pattern.type === "ArrayPattern") pattern.elements.forEach((item) => bind(item, scope));
    else if (pattern.type === "ObjectPattern")
      pattern.properties.forEach((item) =>
        bind(item.type === "RestElement" ? item.argument : item.value, scope),
      );
  }
  function collect(node: unknown, outer: Scope) {
    if (!isNode(node)) return;
    if (node.type === "FunctionDeclaration" && node.id) {
      bind(node.id, outer);
      // bind() just registered the name in `outer`.
      names.set(node, outer.bindings.get(node.id.name)!);
    }
    if (node.type === "ClassDeclaration") bind(node.id, outer);
    const scoped =
      isFunctionNode(node) ||
      [
        "BlockStatement",
        "ClassDeclaration",
        "ClassExpression",
        "CatchClause",
        "SwitchStatement",
        "ForStatement",
        "ForInStatement",
        "ForOfStatement",
      ].includes(node.type);
    const scope: Scope = scoped
      ? { parent: outer, bindings: new Map(), functionScope: isFunctionNode(node) }
      : outer;
    scopes.set(node, scope);
    if (isFunctionNode(node)) {
      node.params.forEach((param) => bind(param, scope));
      if (node.type === "FunctionExpression") bind(node.id, scope);
    }
    if (node.type === "CatchClause") bind(node.param, scope);
    if (node.type === "ImportDeclaration")
      for (const specifier of node.specifiers) bind(specifier.local, scope);
    if ((node.type === "ClassDeclaration" || node.type === "ClassExpression") && node.id)
      scope.bindings.set(node.id.name, node);
    if (node.type === "VariableDeclaration") {
      let target = scope;
      if (node.kind === "var")
        while (target.parent && !target.functionScope) target = target.parent;
      for (const declaration of node.declarations) {
        bind(declaration.id, target);
        if (declaration.id.type === "Identifier" && isFunctionNode(declaration.init))
          // bind() just registered the name in `target`.
          names.set(declaration.init, target.bindings.get(declaration.id.name)!);
      }
    }
    for (const key of getNodeVisitorKeys(node)) {
      const value: unknown = Reflect.get(node, key);
      if (Array.isArray(value)) value.forEach((child) => collect(child, scope));
      else
        collect(value, node.type === "SwitchStatement" && key === "discriminant" ? outer : scope);
    }
  }
  collect(root, { bindings: new Map(), functionScope: true });
  return {
    names,
    resolve: (reference, location = isNode(reference) ? reference : undefined) => {
      for (let scope = location && scopes.get(location); scope; scope = scope.parent) {
        const binding = scope.bindings.get(reference.name);
        if (binding) return binding;
      }
    },
  };
}

const declaredFunctionsCache = new WeakMap<LexicalBindings, ReadonlyMap<Binding, FunctionNode>>();

export function declaredFunctions(lexical: LexicalBindings): ReadonlyMap<Binding, FunctionNode> {
  let functions = declaredFunctionsCache.get(lexical);
  if (!functions)
    declaredFunctionsCache.set(lexical, (functions = collectDeclaredFunctions(lexical)));
  return functions;
}

function collectDeclaredFunctions(lexical: LexicalBindings) {
  return new Map(
    [...lexical.names]
      .filter(([fn]) => fn.type === "FunctionDeclaration")
      .map(([fn, binding]) => [binding, fn]),
  );
}

export function isUndefinedArgument(node: Subject, resolve: ResolveBinding): boolean {
  let current: Subject = node;
  while (current.type === "ParenthesizedExpression") current = current.expression;
  if (
    current.type === "UnaryExpression" &&
    current.operator === "void" &&
    current.argument.type === "Literal"
  )
    return true;
  if (current.type !== "Identifier" || current.name !== "undefined") return false;
  return !resolve(current);
}

const unreferencedFunctionNodesCache = new WeakMap<Node, ReadonlySet<Node>>();

function unreferencedFunctionNodes(root: Node): ReadonlySet<Node> {
  let skipped = unreferencedFunctionNodesCache.get(root);
  if (!skipped)
    unreferencedFunctionNodesCache.set(root, (skipped = collectUnreferencedFunctionNodes(root)));
  return skipped;
}

function collectUnreferencedFunctionNodes(root: Node): Set<Node> {
  const { names, resolve } = lexicalBindings(root);
  const skipped = new Set<Node>();
  if (names.size === 0) return skipped;
  const invoked = new Set<Binding>();
  walkScriptLocal(root, (node: Node) => {
    if (node.type !== "CallExpression") return;
    for (const reference of [node.callee, ...node.arguments]) {
      if (reference.type !== "Identifier") continue;
      const binding = resolve(reference);
      if (binding) invoked.add(binding);
    }
  });
  for (const [fn, binding] of names) {
    if (fn !== root && !invoked.has(binding))
      walkScriptLocal(fn, (node: Node) => skipped.add(node));
  }
  return skipped;
}

/**
 * Every name a binding pattern declares. Local: core `patternNames` also reads a constructor's
 * parameter properties (`private x`), which this never did.
 */
export function bindingNames(pattern: Node | null | undefined): string[] {
  return pattern?.type === "TSParameterProperty" ? [] : patternNames(pattern);
}

function assignsBinding(node: Node | null | undefined, name: string | undefined): boolean {
  return name !== undefined && bindingNames(node).includes(name);
}
