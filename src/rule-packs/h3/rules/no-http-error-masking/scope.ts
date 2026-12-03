import { getNodeVisitorKeys } from "../../../../core/internal/visitor-keys.js";
import { walkScriptLocal, type AnyNode } from "../shared.js";
import { unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";
import type { Path } from "./paths.js";

const stableConditionsCache = new WeakMap<AnyNode, Set<string>>();

export function stableConditions(node: AnyNode): Set<string> {
  let conditions = stableConditionsCache.get(node);
  if (!conditions) stableConditionsCache.set(node, (conditions = collectStableConditions(node)));
  return conditions;
}

function collectStableConditions(node: AnyNode): Set<string> {
  const uses = new Map<string, number>();
  const unstable = new Set<string>();
  const assignments = new Set<AnyNode>();
  const skipped = unreferencedFunctionNodes(node);
  const nested = new Set<AnyNode>();
  walkScriptLocal(node, (child) => {
    if (
      ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(child.type)
    )
      walkScriptLocal(child, (descendant) => nested.add(descendant));
    if (nested.has(child)) return;
    if (child.type === "ExpressionStatement") assignments.add(child.expression);
    if (child.type === "ForStatement" && child.update) assignments.add(child.update);
  });
  walkScriptLocal(node, (child) => {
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
      const record = (test: AnyNode): void => {
        test = unwrapExpression(test, TYPE_AND_PARENS);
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
      walkScriptLocal(child.id ?? child.param, (binding) => {
        if (binding.type === "Identifier") unstable.add(binding.name);
      });
    }
    if (child.type === "ForInStatement" || child.type === "ForOfStatement") {
      walkScriptLocal(child.left, (target) => {
        if (target.type === "Identifier") unstable.add(target.name);
      });
    }
    if (child.type === "AssignmentExpression" || child.type === "UpdateExpression") {
      if (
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
      walkScriptLocal(child.left ?? child.argument, (target) => {
        if (target.type === "Identifier") unstable.add(target.name);
      });
    }
  });
  return new Set(
    [...uses].filter(([name, count]) => count > 1 && !unstable.has(name)).map(([name]) => name),
  );
}

export function lexicalTDZ(node: AnyNode, path: Path): Set<AnyNode> {
  const uninitialized = new Set(path.uninitialized);
  for (const statement of node.body) {
    const patterns =
      statement.type === "VariableDeclaration" && statement.kind !== "var"
        ? statement.declarations.map((declaration: AnyNode) => declaration.id)
        : statement.type === "ClassDeclaration"
          ? [statement.id]
          : [];
    for (const pattern of patterns)
      for (const name of bindingNames(pattern)) {
        const binding =
          statement.type === "ClassDeclaration"
            ? statement.id
            : path.resolveBinding({ name } as AnyNode, pattern);
        if (binding) uninitialized.add(binding);
      }
  }
  return uninitialized;
}

export function blockBindings(node: AnyNode): Set<string> {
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

const stableBindingCache = new WeakMap<AnyNode, Map<string, boolean>>();

export function stableBinding(body: AnyNode, name: string): boolean {
  let byName = stableBindingCache.get(body);
  if (!byName) stableBindingCache.set(body, (byName = new Map()));
  let stable = byName.get(name);
  if (stable === undefined) byName.set(name, (stable = collectStableBinding(body, name)));
  return stable;
}

function collectStableBinding(body: AnyNode, name: string): boolean {
  let stable = true;
  const skipped = unreferencedFunctionNodes(body);
  const nested = new Set<AnyNode>();
  walkScriptLocal(body, (node) => {
    if (skipped.has(node) || nested.has(node)) return;
    if (
      (node !== body && node.type === "BlockStatement" && blockBindings(node).has(name)) ||
      (isFunction(node) && node.params.some((param: AnyNode) => assignsBinding(param, name))) ||
      (node.type === "CatchClause" && node.param?.name === name)
    ) {
      walkScriptLocal(node, (child) => nested.add(child));
      return;
    }
    if (
      (node.type === "VariableDeclarator" && assignsBinding(node.id, name)) ||
      (node.type === "AssignmentExpression" && assignsBinding(node.left, name)) ||
      (node.type === "UpdateExpression" && node.argument?.name === name) ||
      (node.type === "CatchClause" && node.param?.name === name)
    )
      stable = false;
  });
  return stable;
}

const functionLocalNamesCache = new WeakMap<AnyNode, readonly string[]>();

export function functionLocalNames(fn: AnyNode): readonly string[] {
  let names = functionLocalNamesCache.get(fn);
  if (names) return names;
  const local = new Set<string>();
  const nested = new Set<AnyNode>();
  walkScriptLocal(fn.body, (child) => {
    if (isFunction(child)) walkScriptLocal(child, (descendant) => nested.add(descendant));
    if (nested.has(child) || child.type !== "VariableDeclaration" || child.kind !== "var") return;
    for (const declaration of child.declarations)
      for (const name of bindingNames(declaration.id)) local.add(name);
  });
  for (const param of fn.params) for (const name of bindingNames(param)) local.add(name);
  functionLocalNamesCache.set(fn, (names = [...local]));
  return names;
}

const callReferencesCache = new WeakMap<AnyNode, readonly AnyNode[]>();

export function callReferences(node: AnyNode): readonly AnyNode[] {
  let references = callReferencesCache.get(node);
  if (references) return references;
  const found: AnyNode[] = [];
  walkScriptLocal(node, (child) => {
    if (child.type !== "CallExpression") return;
    for (const reference of [child.callee, ...child.arguments])
      if (reference.type === "Identifier") found.push(reference);
  });
  callReferencesCache.set(node, (references = found));
  return references;
}

export function isFunction(node: AnyNode): boolean {
  return ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
    node?.type,
  );
}

export function isLocalCallable(node: AnyNode): boolean {
  return isFunction(node) || node?.type === "ClassExpression";
}

type LexicalBindings = {
  names: Map<AnyNode, AnyNode>;
  resolve: (reference: AnyNode, location?: AnyNode) => AnyNode;
};

const lexicalBindingsCache = new WeakMap<AnyNode, LexicalBindings>();

export function lexicalBindings(root: AnyNode): LexicalBindings {
  let lexical = lexicalBindingsCache.get(root);
  if (!lexical) lexicalBindingsCache.set(root, (lexical = collectLexicalBindings(root)));
  return lexical;
}

function collectLexicalBindings(root: AnyNode): LexicalBindings {
  type Scope = { parent?: Scope; bindings: Map<string, AnyNode>; functionScope?: boolean };
  const scopes = new Map<AnyNode, Scope>();
  const names = new Map<AnyNode, AnyNode>();
  function bind(pattern: AnyNode, scope: Scope) {
    if (!pattern) return;
    if (pattern.type === "Identifier") {
      if (!scope.bindings.has(pattern.name)) scope.bindings.set(pattern.name, pattern);
    } else if (pattern.type === "AssignmentPattern") bind(pattern.left, scope);
    else if (pattern.type === "RestElement") bind(pattern.argument, scope);
    else if (pattern.type === "ArrayPattern")
      pattern.elements.forEach((item: AnyNode) => bind(item, scope));
    else if (pattern.type === "ObjectPattern")
      pattern.properties.forEach((item: AnyNode) => bind(item.value ?? item.argument, scope));
  }
  function collect(node: AnyNode, outer: Scope) {
    if (!node?.type) return;
    if (node.type === "FunctionDeclaration" && node.id) {
      bind(node.id, outer);
      names.set(node, outer.bindings.get(node.id.name)!);
    }
    if (node.type === "ClassDeclaration") bind(node.id, outer);
    const scoped =
      isFunction(node) ||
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
      ? { parent: outer, bindings: new Map(), functionScope: isFunction(node) }
      : outer;
    scopes.set(node, scope);
    if (isFunction(node)) {
      node.params.forEach((param: AnyNode) => bind(param, scope));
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
        if (declaration.id.type === "Identifier" && isFunction(declaration.init))
          names.set(declaration.init, target.bindings.get(declaration.id.name)!);
      }
    }
    for (const key of getNodeVisitorKeys(node)) {
      const value = node[key];
      if (Array.isArray(value)) value.forEach((child) => collect(child, scope));
      else
        collect(value, node.type === "SwitchStatement" && key === "discriminant" ? outer : scope);
    }
  }
  collect(root, { bindings: new Map(), functionScope: true });
  return {
    names,
    resolve: (reference: AnyNode, location = reference) => {
      for (let scope = scopes.get(location); scope; scope = scope.parent) {
        const binding = scope.bindings.get(reference.name);
        if (binding) return binding;
      }
    },
  };
}

const declaredFunctionsCache = new WeakMap<LexicalBindings, ReadonlyMap<AnyNode, AnyNode>>();

export function declaredFunctions(lexical: LexicalBindings): ReadonlyMap<AnyNode, AnyNode> {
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

export function isUndefinedArgument(node: AnyNode, resolve: Path["resolveBinding"]): boolean {
  while (node.type === "ParenthesizedExpression") node = node.expression;
  if (
    node.type === "UnaryExpression" &&
    node.operator === "void" &&
    node.argument.type === "Literal"
  )
    return true;
  if (node.type !== "Identifier" || node.name !== "undefined") return false;
  return !resolve(node);
}

const unreferencedFunctionNodesCache = new WeakMap<AnyNode, ReadonlySet<AnyNode>>();

function unreferencedFunctionNodes(root: AnyNode): ReadonlySet<AnyNode> {
  let skipped = unreferencedFunctionNodesCache.get(root);
  if (!skipped)
    unreferencedFunctionNodesCache.set(root, (skipped = collectUnreferencedFunctionNodes(root)));
  return skipped;
}

function collectUnreferencedFunctionNodes(root: AnyNode): Set<AnyNode> {
  const { names, resolve } = lexicalBindings(root);
  const skipped = new Set<AnyNode>();
  if (names.size === 0) return skipped;
  const invoked = new Set<AnyNode>();
  walkScriptLocal(root, (node) => {
    if (node.type !== "CallExpression") return;
    for (const reference of [node.callee, ...node.arguments]) {
      if (reference.type !== "Identifier") continue;
      const binding = resolve(reference);
      if (binding) invoked.add(binding);
    }
  });
  for (const [fn, binding] of names) {
    if (fn !== root && !invoked.has(binding)) walkScriptLocal(fn, (node) => skipped.add(node));
  }
  return skipped;
}

export function bindingNames(pattern: AnyNode): string[] {
  if (!pattern) return [];
  if (pattern.type === "Identifier") return [pattern.name];
  if (pattern.type === "AssignmentPattern") return bindingNames(pattern.left);
  if (pattern.type === "RestElement") return bindingNames(pattern.argument);
  if (pattern.type === "ArrayPattern") return pattern.elements.flatMap(bindingNames);
  if (pattern.type === "ObjectPattern")
    return pattern.properties.flatMap((item: AnyNode) => bindingNames(item.value ?? item.argument));
  return [];
}

function assignsBinding(node: AnyNode, name: string): boolean {
  if (!node) return false;
  if (node.type === "Identifier") return node.name === name;
  if (node.type === "AssignmentPattern") return assignsBinding(node.left, name);
  if (node.type === "RestElement") return assignsBinding(node.argument, name);
  if (node.type === "ArrayPattern")
    return node.elements.some((element: AnyNode) => assignsBinding(element, name));
  if (node.type === "ObjectPattern")
    return node.properties.some((property: AnyNode) =>
      assignsBinding(property.type === "RestElement" ? property.argument : property.value, name),
    );
  return false;
}
