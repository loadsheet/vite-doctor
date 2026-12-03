import type { AnyNode } from "../../../../../core/rule-authoring.js";
import { type ScriptModule } from "./index.js";
import { FUNCTION_TYPES, parentOrImported, unwrap, walk } from "./syntax.js";

type Binding =
  | { kind: "function"; node: AnyNode }
  | { kind: "variable"; node: AnyNode; declarationKind: string }
  | { kind: "param"; node: AnyNode; fn: AnyNode; index: number }
  | { kind: "import"; node?: undefined; source: string; name: string }
  | { kind: "other"; node?: undefined };

/**
 * The declaration `name` refers to at `node`. Files Doctor analyzes carry parent links, so their
 * scopes are walked outward; imported modules are only resolved at their top level.
 */
export function resolveName(
  node: AnyNode,
  name: string,
  module: ScriptModule,
): Binding | undefined {
  if (!parentOrImported(node)) return topLevelBinding(module.program, name);
  for (let scope = parentOrImported(node); scope; scope = parentOrImported(scope)) {
    if (FUNCTION_TYPES.has(scope.type)) {
      if (scope.id?.name === name && scope.type !== "FunctionDeclaration")
        return { kind: "function", node: scope };
      const index = (scope.params ?? []).findIndex((param: AnyNode) => bindsName(param, name));
      if (index !== -1) return { kind: "param", node: scope.params[index], fn: scope, index };
    }
    if (scope.type === "CatchClause" && bindsName(scope.param, name)) return { kind: "other" };
    if (
      (scope.type === "ForOfStatement" ||
        scope.type === "ForInStatement" ||
        scope.type === "ForStatement") &&
      bindsName(scope.left ?? scope.init, name)
    )
      return { kind: "other" };
    const body =
      scope.type === "Program" || scope.type === "BlockStatement" || scope.type === "StaticBlock"
        ? scope.body
        : undefined;
    if (body) {
      const binding = statementsBinding(body, name);
      if (binding) return binding;
    }
  }
  return undefined;
}

export function topLevelBinding(program: AnyNode, name: string): Binding | undefined {
  return statementsBinding(program?.body ?? [], name);
}

function statementsBinding(statements: AnyNode[], name: string): Binding | undefined {
  for (const raw of statements) {
    const statement =
      raw.type === "ExportNamedDeclaration" || raw.type === "ExportDefaultDeclaration"
        ? (raw.declaration ?? raw)
        : raw;
    if (
      (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") &&
      statement.id?.name === name
    )
      return statement.type === "FunctionDeclaration"
        ? { kind: "function", node: statement }
        : { kind: "other" };
    if (statement.type === "VariableDeclaration") {
      for (const declarator of statement.declarations ?? []) {
        if (bindsName(declarator.id, name))
          return { kind: "variable", node: declarator, declarationKind: statement.kind };
      }
    }
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers ?? []) {
        if (specifier.local?.name !== name) continue;
        if (statement.importKind === "type" || specifier.importKind === "type")
          return { kind: "other" };
        return specifier.type === "ImportSpecifier"
          ? {
              kind: "import",
              source: statement.source.value,
              name: specifier.imported?.name ?? specifier.imported?.value,
            }
          : specifier.type === "ImportNamespaceSpecifier"
            ? { kind: "import", source: statement.source.value, name: "*" }
            : { kind: "other" };
      }
    }
    if (statement.type === "TSEnumDeclaration" && statement.id?.name === name)
      return { kind: "other" };
  }
  return undefined;
}

function bindsName(pattern: AnyNode, name: string): boolean {
  if (!pattern) return false;
  if (pattern.type === "VariableDeclaration")
    return (pattern.declarations ?? []).some((item: AnyNode) => bindsName(item.id, name));
  if (pattern.type === "Identifier") return pattern.name === name;
  if (pattern.type === "AssignmentPattern") return bindsName(pattern.left, name);
  if (pattern.type === "RestElement") return bindsName(pattern.argument, name);
  if (pattern.type === "TSParameterProperty") return bindsName(pattern.parameter, name);
  if (pattern.type === "ObjectPattern")
    return (pattern.properties ?? []).some((property: AnyNode) =>
      bindsName(property.value ?? property.argument, name),
    );
  if (pattern.type === "ArrayPattern")
    return (pattern.elements ?? []).some((element: AnyNode) => bindsName(element, name));
  return false;
}

export function exportedName(specifier: AnyNode): string | undefined {
  return specifier.exported?.name ?? specifier.exported?.value;
}

/** The default values a parameter declares, including defaults inside its destructuring. */
export function defaultValues(param: AnyNode): AnyNode[] {
  const values: AnyNode[] = [];
  walk(param, (child) => {
    if (child.type === "AssignmentPattern" && child.right) values.push(child.right);
    return !FUNCTION_TYPES.has(child.type);
  });
  return values;
}

/** Right-hand sides assigned to a `let` or `var` binding in the function that declares it. */
export function reassignments(
  declarator: AnyNode,
  reference: AnyNode,
  module: ScriptModule,
): AnyNode[] {
  if (parentOrImported(declarator)?.kind === "const") return [];
  let scope = parentOrImported(declarator);
  while (scope && !FUNCTION_TYPES.has(scope.type) && scope.type !== "Program")
    scope = parentOrImported(scope);
  const values: AnyNode[] = [];
  walk(FUNCTION_TYPES.has(scope?.type) ? scope.body : scope, (child) => {
    if (FUNCTION_TYPES.has(child.type)) return false;
    if (
      child.type === "AssignmentExpression" &&
      unwrap(child.left)?.type === "Identifier" &&
      unwrap(child.left).name === reference.name &&
      child.end < reference.start &&
      resolveName(unwrap(child.left), reference.name, module)?.node === declarator
    )
      values.push(child.right);
    return true;
  });
  return values;
}

const STATE_APIS = new Set(["ref", "shallowRef", "reactive", "shallowReactive", "computed"]);

export function isStateCall(node: AnyNode, module: ScriptModule): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  const name = callee?.type === "Identifier" ? callee.name : callee?.object?.name;
  if (!name) return false;
  const binding = resolveName(callee, name, module);
  if (!binding) return callee.type === "Identifier" && STATE_APIS.has(name);
  if (
    binding.kind !== "import" ||
    !/^(vue|vue-demi|@vue\/(runtime-core|runtime-dom|reactivity)|#imports)$/.test(binding.source)
  )
    return false;
  return STATE_APIS.has(binding.name === "*" ? callee.property?.name : binding.name);
}

function staticKey(node: AnyNode, computed: boolean): string | null {
  if (!computed && node?.type === "Identifier") return node.name;
  return node?.type === "Literal" && ["string", "number"].includes(typeof node.value)
    ? String(node.value)
    : null;
}

export function memberKey(node: AnyNode): string | null {
  return staticKey(node.property, node.computed);
}

export function objectProperty(object: AnyNode, key: string | null | undefined): AnyNode {
  if (key == null) return undefined;
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index];
    if (property.type !== "Property") return undefined;
    const name = staticKey(property.key, property.computed);
    if (name === null) return undefined;
    if (name === key) return property.kind === "init" ? property.value : undefined;
  }
}
