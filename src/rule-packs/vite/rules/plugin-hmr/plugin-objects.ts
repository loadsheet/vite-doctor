import {
  type FunctionNode,
  type Node,
  type NodeOf,
  TYPE_AND_PARENS,
  coercedPropertyKey,
  importedName,
  isNodeOf,
  parentOf,
  propertyName,
  unwrapExpression,
} from "../../../../core/ast.js";
import { constIdentifierBinding } from "../../../../core/internal/request-values-bindings.js";
import { isFixturePath, isViteConfigFile } from "../shared.js";
import { isFunctionNode, resourceBindings } from "./scope.js";

type PluginSource = "path" | "import" | "typed";
type Program = NodeOf<"Program">;

/** A name bound by an import, kept beside the type declarations a module declares. */
type ImportBinding = { type: "ImportBinding"; source: string; imported: string };
type TypeBinding = ImportBinding | NodeOf<"TSTypeAliasDeclaration" | "TSInterfaceDeclaration">;

export function pluginSource(path: string, program: Program): PluginSource | null {
  if (isViteConfigFile(path)) return "path";
  if (isFixturePath(path) || /\.d\.[cm]?ts$/.test(path)) return null;
  const importsVite = program.body.some(
    (statement) => statement.type === "ImportDeclaration" && statement.source.value === "vite",
  );
  return importsVite ? "import" : "typed";
}

/**
 * The name a property's key spells: written (`name`, `'name'`, `[('name')]`), or a computed
 * identifier bound by a `const` that holds one (`const key = 'name'; ({ [key]: … })`).
 */
function keyName(member: NodeOf<"Property">): string | undefined {
  if (!member.computed) return propertyName(member);
  const key = unwrapExpression(member.key, TYPE_AND_PARENS);
  const binding = constIdentifierBinding(key);
  return coercedPropertyKey(binding ? binding.init : key, true, TYPE_AND_PARENS);
}

/** Whether an object member is a property whose key is named `name`. */
export function isPropertyNamed(member: Node, name: string): boolean {
  return member.type === "Property" && keyName(member) === name;
}

/** Whether an object member's computed key has no static name, so it may hold any name. */
export function hasUnknownKey(member: Node): boolean {
  return member.type === "Property" && member.computed && keyName(member) === undefined;
}

// Modules that import Vite also hold plain objects with hook-shaped methods, so an object only
// counts as a plugin there when its hooks are functions and it is named or used as a plugin.
export function isPluginObject(
  node: Node | undefined,
  origin: PluginSource,
  program: Program,
): boolean {
  if (node?.type !== "ObjectExpression") return false;
  if (!node.properties.some(isPluginHookProperty)) return false;
  if (origin === "path") return true;
  // A plugin-typed position is enough evidence even when a hook comes from another module.
  if (isPluginPosition(node, program)) return true;
  return (
    origin === "import" &&
    node.properties.some(
      (property) =>
        isPluginHookProperty(property) &&
        property.type === "Property" &&
        isHook(property.value, program),
    ) &&
    node.properties.some((property) => isPropertyNamed(property, "name"))
  );
}

const PLUGIN_HOOKS = new Set([
  "config",
  "resolveId",
  "load",
  "transform",
  "generateBundle",
  "writeBundle",
]);

function isPluginHookProperty(property: Node): boolean {
  return property.type === "Property" && PLUGIN_HOOKS.has(keyName(property) ?? "");
}

/** Whether a value flows on to the next node up: through `(x)`, `x!`, `a && x` and `c ? x : y`. */
function passesValue(parent: Node, current: Node): boolean {
  return (
    parent.type === "ParenthesizedExpression" ||
    parent.type === "LogicalExpression" ||
    (parent.type === "ConditionalExpression" && parent.test !== current)
  );
}

function isPluginPosition(node: Node, program: Program): boolean {
  let current = node;
  for (let parent = parentOf(current); parent; parent = parentOf(current)) {
    if (
      parent.type === "TSAsExpression" ||
      parent.type === "TSSatisfiesExpression" ||
      parent.type === "TSTypeAssertion"
    )
      return isVitePluginType(parent.typeAnnotation, program);
    if (parent.type === "VariableDeclarator")
      return parent.init === current && isVitePluginType(parent.id.typeAnnotation, program);
    if (parent.type === "ReturnStatement")
      return isVitePluginType(returnTypeAround(parent), program);
    if (parent.type === "ArrowFunctionExpression")
      return parent.body === current && isVitePluginType(parent.returnType, program);
    if (parent.type === "Property") {
      if (current.type !== "ArrayExpression" || parent.value !== current) return false;
      if (propertyName(parent) !== "plugins") return false;
      const configObject = parentOf(parent);
      return (
        configObject?.type === "ObjectExpression" && isViteConfigPosition(configObject, program)
      );
    }
    if (
      parent.type !== "ArrayExpression" &&
      parent.type !== "TSNonNullExpression" &&
      !passesValue(parent, current)
    )
      return false;
    current = parent;
  }
  return false;
}

function isViteConfigPosition(node: Node, program: Program): boolean {
  let current = node;
  for (let parent = parentOf(current); parent; parent = parentOf(current)) {
    if (
      parent.type === "TSAsExpression" ||
      parent.type === "TSSatisfiesExpression" ||
      parent.type === "TSTypeAssertion"
    )
      return isViteConfigType(parent.typeAnnotation, program);
    if (parent.type === "VariableDeclarator")
      return parent.init === current && isViteConfigType(parent.id.typeAnnotation, program);
    if (parent.type === "ReturnStatement")
      return isViteConfigType(returnTypeAround(parent), program);
    if (parent.type === "ArrowFunctionExpression")
      return parent.body === current && isViteConfigType(parent.returnType, program);
    if (parent.type === "CallExpression") {
      const callee = parent.callee;
      if (
        callee.type === "Identifier" &&
        callee.name === "defineConfig" &&
        isImportedFromVite(callee, "defineConfig", program)
      )
        return true;
      if (
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.property.type === "Identifier" &&
        callee.property.name === "defineConfig" &&
        callee.object.type === "Identifier" &&
        isImportedFromVite(callee.object, "*", program)
      )
        return true;
    }
    if (parent.type !== "TSNonNullExpression" && !passesValue(parent, current)) return false;
    current = parent;
  }
  return false;
}

function isViteConfigType(
  node: Node | null | undefined,
  program: Program,
  seen = new Set<Node>(),
): boolean {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (node.type === "TSTypeAnnotation") return isViteConfigType(node.typeAnnotation, program, seen);
  if (node.type === "TSImportType")
    return node.source.value === "vite" && isUserConfigName(node.qualifier);
  if (node.type !== "TSTypeReference") return false;
  const reference = node.typeName;
  if (reference.type === "TSQualifiedName") {
    const namespace =
      reference.left.type === "Identifier"
        ? typeBindings(program).get(reference.left.name)
        : undefined;
    return (
      namespace?.type === "ImportBinding" &&
      namespace.source === "vite" &&
      namespace.imported === "*" &&
      reference.right.name === "UserConfig"
    );
  }
  if (reference.type !== "Identifier") return false;
  const binding = typeBindings(program).get(reference.name);
  if (
    binding?.type === "ImportBinding" &&
    binding.source === "vite" &&
    binding.imported === "UserConfig"
  )
    return true;
  return (
    binding?.type === "TSTypeAliasDeclaration" &&
    isViteConfigType(binding.typeAnnotation, program, seen)
  );
}

function isUserConfigName(qualifier: Node | null): boolean {
  return qualifier?.type === "Identifier" && qualifier.name === "UserConfig";
}

function isImportedFromVite(
  identifier: NodeOf<"Identifier">,
  imported: string,
  program: Program,
): boolean {
  const binding = resourceBindings(program)(identifier);
  if (!binding) return false;
  let declaration = parentOf(binding);
  while (declaration && declaration.type !== "ImportDeclaration")
    declaration = parentOf(declaration);
  if (declaration?.source.value !== "vite") return false;
  const specifier = parentOf(binding);
  return specifier !== undefined && importedNameOrStar(specifier) === imported;
}

/** The name an import specifier takes from its module: `*` for a namespace, else core `importedName`. */
function importedNameOrStar(specifier: Node): string | undefined {
  if (specifier.type === "ImportNamespaceSpecifier") return "*";
  return specifier.type === "ImportDefaultSpecifier" || specifier.type === "ImportSpecifier"
    ? importedName(specifier)
    : undefined;
}

/** The declared return type of the function a `return` statement belongs to. */
function returnTypeAround(node: NodeOf<"ReturnStatement">) {
  let current = parentOf(node);
  while (current && !isFunctionNode(current)) current = parentOf(current);
  return current?.returnType;
}

const PLUGIN_TYPE_SOURCES = /^(?:vite|rollup|rolldown)$/;

const PLUGIN_TYPE_NAMES = new Set(["Plugin", "PluginOption"]);

const typeBindingCache = new WeakMap<Program, Map<string, TypeBinding>>();

// Plugin types come from Vite or Rollup, directly, through an alias such as
// `type EnvPlugin = Plugin & { api: Api }`, or through an interface that extends one.
function isVitePluginType(
  node: Node | null | undefined,
  program: Program,
  seen = new Set<Node>(),
): boolean {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  const recurse = (child: Node) => isVitePluginType(child, program, seen);
  if (node.type === "TSTypeAnnotation") return recurse(node.typeAnnotation);
  if (node.type === "TSArrayType") return recurse(node.elementType);
  if (node.type === "TSUnionType" || node.type === "TSIntersectionType")
    return node.types.some(recurse);
  if (node.type === "TSImportType")
    return (
      PLUGIN_TYPE_SOURCES.test(node.source.value) &&
      node.qualifier?.type === "Identifier" &&
      PLUGIN_TYPE_NAMES.has(node.qualifier.name)
    );
  if (node.type !== "TSTypeReference" && node.type !== "TSInterfaceHeritage") return false;
  const reference = node.type === "TSTypeReference" ? node.typeName : node.expression;
  if (
    reference.type === "Identifier" &&
    ["Promise", "Array", "ReadonlyArray"].includes(reference.name)
  )
    return (node.typeArguments?.params ?? []).some(recurse);
  const qualifier =
    reference.type === "TSQualifiedName"
      ? { local: reference.left, member: reference.right }
      : reference.type === "MemberExpression"
        ? { local: reference.object, member: reference.property }
        : undefined;
  const local = qualifier?.local ?? reference;
  const binding = local.type === "Identifier" ? typeBindings(program).get(local.name) : undefined;
  if (binding?.type === "ImportBinding") {
    const name =
      qualifier && binding.imported === "*"
        ? qualifier.member.type === "Identifier"
          ? qualifier.member.name
          : undefined
        : binding.imported;
    return (
      PLUGIN_TYPE_SOURCES.test(binding.source) && name !== undefined && PLUGIN_TYPE_NAMES.has(name)
    );
  }
  if (qualifier || !binding) return false;
  if (binding.type === "TSTypeAliasDeclaration") return recurse(binding.typeAnnotation);
  return binding.extends.some(recurse);
}

function typeBindings(program: Program): Map<string, TypeBinding> {
  let bindings = typeBindingCache.get(program);
  if (bindings) return bindings;
  bindings = new Map();
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers)
        bindings.set(specifier.local.name, {
          type: "ImportBinding",
          source: statement.source.value,
          imported: importedNameOrStar(specifier) ?? "",
        });
      continue;
    }
    const declaration =
      "declaration" in statement && statement.declaration ? statement.declaration : statement;
    if (
      declaration.type === "TSTypeAliasDeclaration" ||
      declaration.type === "TSInterfaceDeclaration"
    )
      bindings.set(declaration.id.name, declaration);
  }
  typeBindingCache.set(program, bindings);
  return bindings;
}

// `{ name, ...(load ? { load() {} } : {}) }` builds one plugin from hook fragments.
export function isSpreadFragment(node: Node): boolean {
  let current = node;
  let parent = parentOf(current);
  while (parent && passesValue(parent, current)) {
    current = parent;
    parent = parentOf(current);
  }
  return parent?.type === "SpreadElement";
}

export function isHook(node: Node | null | undefined, program: Program): boolean {
  if (hookFunction(node, program)) return true;
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  return (
    value?.type === "ObjectExpression" &&
    value.properties.some(
      (property) =>
        property.type === "Property" &&
        isPropertyNamed(property, "handler") &&
        isHook(property.value, program),
    )
  );
}

export function hookFunction(
  node: Node | null | undefined,
  program: Program,
): FunctionNode | undefined {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  if (isFunctionNode(value)) return value;
  if (value?.type === "Identifier") return localFunction(value, program);
  return undefined;
}

const bindingResolvers = new WeakMap<Program, ReturnType<typeof resourceBindings>>();

// Shorthand hooks such as `{ name, transform }` count when the binding is a local function.
function localFunction(
  identifier: NodeOf<"Identifier">,
  program: Program,
): FunctionNode | undefined {
  let resolve = bindingResolvers.get(program);
  if (!resolve) bindingResolvers.set(program, (resolve = resourceBindings(program)));
  const binding = resolve(identifier);
  const parent = parentOf(binding);
  if (isFunctionNode(parent) && parent.type === "FunctionDeclaration" && parent.id === binding)
    return parent;
  if (parent?.type === "VariableDeclarator" && parent.id === binding) {
    const declaration = parentOf(parent);
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const")
      return undefined;
    const init = unwrapExpression(parent.init, TYPE_AND_PARENS);
    if (isFunctionNode(init)) return init;
  }
  return undefined;
}

export function isTransformProperty(node: NodeOf<"Property">): boolean {
  if (parentOf(node)?.type !== "ObjectPattern") return keyName(node) === "transform";
  // A destructuring pattern reads a value and declares no hook, so only a written-out key names
  // `transform` there, as before core key reading: not `` [`transform`] `` or a const-bound `[key]`.
  return node.key.type !== "TemplateLiteral" && propertyName(node) === "transform";
}

export function stripCommentsAndStrings(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n\r]*/g, "")
    .replace(/(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g, "");
}

/** The program node of a file's script AST, when it has one. */
export function scriptProgram(ast: unknown): Program | undefined {
  return isNodeOf(ast, "Program") ? ast : undefined;
}
