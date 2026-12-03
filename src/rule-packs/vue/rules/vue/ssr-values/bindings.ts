import type { ModuleExportName } from "oxc-parser";
import {
  isFunctionNode,
  patternNames,
  propertyIdentifier,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import { type ScriptModule } from "./index.js";
import { parentOrImported, unwrap, walk } from "./syntax.js";

type Declarator = NodeOf<"VariableDeclarator">;

type Binding =
  | { kind: "function"; node: FunctionNode }
  | { kind: "variable"; node: Declarator; declarationKind: string }
  | { kind: "param"; node: FunctionNode["params"][number]; fn: FunctionNode; index: number }
  | { kind: "import"; node?: undefined; source: string; name: string }
  | { kind: "other"; node?: undefined };

/**
 * The declaration `name` refers to at `node`. Files Doctor analyzes carry parent links, so their
 * scopes are walked outward; imported modules are only resolved at their top level.
 */
export function resolveName(node: Node, name: string, module: ScriptModule): Binding | undefined {
  if (!parentOrImported(node)) return topLevelBinding(module.program, name);
  for (let scope = parentOrImported(node); scope; scope = parentOrImported(scope)) {
    if (isFunctionNode(scope)) {
      if (scope.id?.name === name && scope.type !== "FunctionDeclaration")
        return { kind: "function", node: scope };
      for (const [index, param] of scope.params.entries())
        if (bindsName(param, name)) return { kind: "param", node: param, fn: scope, index };
    }
    if (scope.type === "CatchClause" && bindsName(scope.param, name)) return { kind: "other" };
    if (
      ((scope.type === "ForOfStatement" || scope.type === "ForInStatement") &&
        bindsName(scope.left, name)) ||
      (scope.type === "ForStatement" && bindsName(scope.init, name))
    )
      return { kind: "other" };
    if (
      scope.type === "Program" ||
      scope.type === "BlockStatement" ||
      scope.type === "StaticBlock"
    ) {
      const binding = statementsBinding(scope.body, name);
      if (binding) return binding;
    }
  }
  return undefined;
}

export function topLevelBinding(program: NodeOf<"Program">, name: string): Binding | undefined {
  return statementsBinding(program.body, name);
}

function statementsBinding(statements: readonly Node[], name: string): Binding | undefined {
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
      for (const declarator of statement.declarations) {
        if (bindsName(declarator.id, name))
          return { kind: "variable", node: declarator, declarationKind: statement.kind };
      }
    }
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers) {
        if (specifier.local.name !== name) continue;
        if (
          statement.importKind === "type" ||
          (specifier.type === "ImportSpecifier" && specifier.importKind === "type")
        )
          return { kind: "other" };
        return specifier.type === "ImportSpecifier"
          ? { kind: "import", source: statement.source.value, name: moduleName(specifier.imported) }
          : specifier.type === "ImportNamespaceSpecifier"
            ? { kind: "import", source: statement.source.value, name: "*" }
            : { kind: "other" };
      }
    }
    if (statement.type === "TSEnumDeclaration" && statement.id.name === name)
      return { kind: "other" };
  }
  return undefined;
}

function bindsName(pattern: Node | null | undefined, name: string): boolean {
  if (pattern?.type === "VariableDeclaration")
    return pattern.declarations.some((item) => bindsName(item.id, name));
  return patternNames(pattern).includes(name);
}

/** The name an import or export specifier spells: `a` and `"a"` give `a`. */
export function moduleName(name: ModuleExportName): string {
  return name.type === "Identifier" ? name.name : name.value;
}

/** The default values a parameter declares, including defaults inside its destructuring. */
export function defaultValues(param: Node | undefined): Node[] {
  const values: Node[] = [];
  walk(param, (child) => {
    if (child.type === "AssignmentPattern") values.push(child.right);
    return !isFunctionNode(child);
  });
  return values;
}

/** Right-hand sides assigned to a `let` or `var` binding in the function that declares it. */
export function reassignments(
  declarator: Declarator,
  reference: NodeOf<"Identifier">,
  module: ScriptModule,
): Node[] {
  const declaration = parentOrImported(declarator);
  if (declaration?.type === "VariableDeclaration" && declaration.kind === "const") return [];
  let scope = declaration;
  while (scope && !isFunctionNode(scope) && scope.type !== "Program")
    scope = parentOrImported(scope);
  const values: Node[] = [];
  walk(isFunctionNode(scope) ? scope.body : scope, (child) => {
    if (isFunctionNode(child)) return false;
    if (child.type === "AssignmentExpression") {
      const left = unwrap(child.left);
      if (
        left.type === "Identifier" &&
        left.name === reference.name &&
        child.end < reference.start &&
        resolveName(left, reference.name, module)?.node === declarator
      )
        values.push(child.right);
    }
    return true;
  });
  return values;
}

const STATE_APIS = new Set(["ref", "shallowRef", "reactive", "shallowReactive", "computed"]);

export function isStateCall(node: Node | null | undefined, module: ScriptModule): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  const name =
    callee.type === "Identifier"
      ? callee.name
      : callee.type === "MemberExpression" && callee.object.type === "Identifier"
        ? callee.object.name
        : undefined;
  if (!name) return false;
  const binding = resolveName(callee, name, module);
  if (!binding) return callee.type === "Identifier" && STATE_APIS.has(name);
  if (
    binding.kind !== "import" ||
    !/^(vue|vue-demi|@vue\/(runtime-core|runtime-dom|reactivity)|#imports)$/.test(binding.source)
  )
    return false;
  const api =
    binding.name === "*"
      ? callee.type === "MemberExpression"
        ? propertyIdentifier(callee)
        : undefined
      : binding.name;
  return api !== undefined && STATE_APIS.has(api);
}

// Unlike core's propertyKey, a number key counts and a template literal does not.
function staticKey(node: Node | null | undefined, computed: boolean): string | null {
  if (!computed && node?.type === "Identifier") return node.name;
  return node?.type === "Literal" && ["string", "number"].includes(typeof node.value)
    ? String(node.value)
    : null;
}

export function memberKey(node: NodeOf<"MemberExpression">): string | null {
  return staticKey(node.property, node.computed);
}

export function objectProperty(
  object: NodeOf<"ObjectExpression">,
  key: string | null | undefined,
): Node | undefined {
  if (key == null) return undefined;
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties.at(index);
    if (property?.type !== "Property") return undefined;
    const name = staticKey(property.key, property.computed);
    if (name === null) return undefined;
    if (name === key) return property.kind === "init" ? property.value : undefined;
  }
  return undefined;
}
