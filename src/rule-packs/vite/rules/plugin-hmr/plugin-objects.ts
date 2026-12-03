import { type AnyNode, isViteConfigFile } from "../shared.js";
import { resourceBindings } from "./scope.js";

type PluginSource = "path" | "import" | "typed";

export function pluginSource(path: string, program: AnyNode): PluginSource | null {
  if (isViteConfigFile(path)) return "path";
  if (isFixturePath(path) || /\.d\.[cm]?ts$/.test(path)) return null;
  const importsVite = (program?.body ?? []).some(
    (statement: AnyNode) =>
      statement.type === "ImportDeclaration" && statement.source?.value === "vite",
  );
  return importsVite ? "import" : "typed";
}

export // Modules that import Vite also hold plain objects with hook-shaped methods, so an object only
// counts as a plugin there when its hooks are functions and it is named or used as a plugin.
function isPluginObject(node: AnyNode, origin: PluginSource, program: AnyNode): boolean {
  if (node?.type !== "ObjectExpression") return false;
  const properties = node.properties ?? [];
  if (!properties.some(isPluginHookProperty)) return false;
  if (origin === "path") return true;
  // A plugin-typed position is enough evidence even when a hook comes from another module.
  if (isPluginPosition(node, program)) return true;
  return (
    origin === "import" &&
    properties.some(
      (property: AnyNode) => isPluginHookProperty(property) && isHook(property.value, program),
    ) &&
    properties.some((property: AnyNode) => (property.key?.name ?? property.key?.value) === "name")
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

function isPluginHookProperty(property: AnyNode): boolean {
  return PLUGIN_HOOKS.has(property.key?.name ?? property.key?.value);
}

function isPluginPosition(node: AnyNode, program: AnyNode): boolean {
  const isPluginType = (type: AnyNode) => isVitePluginType(type, program);
  let current = node;
  let parent = node.__doctorParent;
  while (parent) {
    if (["TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion"].includes(parent.type))
      return isPluginType(parent.typeAnnotation);
    if (parent.type === "VariableDeclarator")
      return parent.init === current && isPluginType(parent.id?.typeAnnotation);
    if (parent.type === "ReturnStatement")
      return isPluginType(enclosingFunction(parent)?.returnType);
    if (parent.type === "ArrowFunctionExpression")
      return parent.body === current && isPluginType(parent.returnType);
    if (parent.type === "Property" || parent.type === "ObjectProperty") {
      if (
        current.type !== "ArrayExpression" ||
        parent.value !== current ||
        (parent.key?.name ?? parent.key?.value) !== "plugins"
      )
        return false;
      const configObject = parent.__doctorParent;
      return (
        configObject?.type === "ObjectExpression" && isViteConfigPosition(configObject, program)
      );
    }
    const passesValue =
      ["ArrayExpression", "ParenthesizedExpression", "TSNonNullExpression"].includes(parent.type) ||
      (parent.type === "ConditionalExpression" && parent.test !== current) ||
      parent.type === "LogicalExpression";
    if (!passesValue) return false;
    current = parent;
    parent = parent.__doctorParent;
  }
  return false;
}

function isViteConfigPosition(node: AnyNode, program: AnyNode): boolean {
  let current = node;
  let parent = node.__doctorParent;
  while (parent) {
    if (parent.type === "TSAsExpression" || parent.type === "TSSatisfiesExpression")
      return isViteConfigType(parent.typeAnnotation, program);
    if (parent.type === "TSTypeAssertion") return isViteConfigType(parent.typeAnnotation, program);
    if (parent.type === "VariableDeclarator")
      return parent.init === current && isViteConfigType(parent.id?.typeAnnotation, program);
    if (parent.type === "ReturnStatement")
      return isViteConfigType(enclosingFunction(parent)?.returnType, program);
    if (parent.type === "ArrowFunctionExpression")
      return parent.body === current && isViteConfigType(parent.returnType, program);
    if (parent.type === "CallExpression") {
      const callee = parent.callee;
      if (
        callee?.type === "Identifier" &&
        callee.name === "defineConfig" &&
        isImportedFromVite(callee, "defineConfig", program)
      )
        return true;
      if (
        callee?.type === "MemberExpression" &&
        !callee.computed &&
        callee.property?.name === "defineConfig" &&
        callee.object?.type === "Identifier" &&
        isImportedFromVite(callee.object, "*", program)
      )
        return true;
    }
    const passesValue =
      ["ParenthesizedExpression", "TSNonNullExpression"].includes(parent.type) ||
      (parent.type === "ConditionalExpression" && parent.test !== current) ||
      parent.type === "LogicalExpression";
    if (!passesValue) return false;
    current = parent;
    parent = parent.__doctorParent;
  }
  return false;
}

function isViteConfigType(node: AnyNode, program: AnyNode, seen = new Set<AnyNode>()): boolean {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (node.type === "TSTypeAnnotation") return isViteConfigType(node.typeAnnotation, program, seen);
  if (node.type === "TSImportType")
    return node.source?.value === "vite" && node.qualifier?.name === "UserConfig";
  if (node.type !== "TSTypeReference") return false;
  const reference = node.typeName;
  const qualified = reference?.type === "TSQualifiedName";
  if (qualified) {
    const namespace = typeBindings(program).get(reference.left?.name);
    return (
      namespace?.type === "ImportBinding" &&
      namespace.source === "vite" &&
      namespace.imported === "*" &&
      reference.right?.name === "UserConfig"
    );
  }
  const name = reference?.name;
  const binding = typeBindings(program).get(name);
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

function isImportedFromVite(identifier: AnyNode, imported: string, program: AnyNode): boolean {
  if (identifier?.type !== "Identifier") return false;
  const binding = resourceBindings(program)(identifier);
  if (!binding) return false;
  let parent = binding.__doctorParent;
  while (parent && parent.type !== "ImportDeclaration") parent = parent.__doctorParent;
  if (parent?.type !== "ImportDeclaration" || parent.source?.value !== "vite") return false;
  const specifier = binding.__doctorParent;
  const actual =
    specifier?.type === "ImportNamespaceSpecifier"
      ? "*"
      : specifier?.type === "ImportDefaultSpecifier"
        ? "default"
        : (specifier?.imported?.name ?? specifier?.imported?.value);
  return actual === imported;
}

function enclosingFunction(node: AnyNode): AnyNode {
  let current = node.__doctorParent;
  while (current && !FUNCTION_TYPES.has(current.type)) current = current.__doctorParent;
  return current;
}

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const PLUGIN_TYPE_SOURCES = /^(?:vite|rollup|rolldown)$/;

const PLUGIN_TYPE_NAMES = new Set(["Plugin", "PluginOption"]);

const typeBindingCache = new WeakMap<object, Map<string, AnyNode>>();

// Plugin types come from Vite or Rollup, directly, through an alias such as
// `type EnvPlugin = Plugin & { api: Api }`, or through an interface that extends one.
function isVitePluginType(node: AnyNode, program: AnyNode, seen = new Set<AnyNode>()): boolean {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  const recurse = (child: AnyNode) => isVitePluginType(child, program, seen);
  if (node.type === "TSTypeAnnotation") return recurse(node.typeAnnotation);
  if (node.type === "TSArrayType") return recurse(node.elementType);
  if (node.type === "TSUnionType" || node.type === "TSIntersectionType")
    return (node.types ?? []).some(recurse);
  if (node.type === "TSImportType")
    return (
      PLUGIN_TYPE_SOURCES.test(node.source?.value ?? node.argument?.literal?.value ?? "") &&
      PLUGIN_TYPE_NAMES.has(node.qualifier?.name)
    );
  const reference =
    node.type === "TSTypeReference"
      ? node.typeName
      : node.type === "TSInterfaceHeritage"
        ? node.expression
        : undefined;
  if (!reference) return false;
  if (["Promise", "Array", "ReadonlyArray"].includes(reference.name))
    return (node.typeArguments?.params ?? node.typeParameters?.params ?? []).some(recurse);
  const qualified = reference.type === "TSQualifiedName" || reference.type === "MemberExpression";
  const local = qualified ? (reference.left ?? reference.object) : reference;
  const binding = typeBindings(program).get(local?.name);
  if (binding?.type === "ImportBinding")
    return (
      PLUGIN_TYPE_SOURCES.test(binding.source) &&
      PLUGIN_TYPE_NAMES.has(
        qualified && binding.imported === "*"
          ? (reference.right ?? reference.property)?.name
          : binding.imported,
      )
    );
  if (qualified || !binding) return false;
  if (binding.type === "TSTypeAliasDeclaration") return recurse(binding.typeAnnotation);
  return (binding.extends ?? []).some(recurse);
}

function typeBindings(program: AnyNode): Map<string, AnyNode> {
  let bindings = typeBindingCache.get(program);
  if (bindings) return bindings;
  bindings = new Map();
  for (const statement of program?.body ?? []) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers ?? [])
        bindings.set(specifier.local?.name, {
          type: "ImportBinding",
          source: statement.source?.value,
          imported:
            specifier.type === "ImportNamespaceSpecifier"
              ? "*"
              : specifier.type === "ImportDefaultSpecifier"
                ? "default"
                : (specifier.imported?.name ?? specifier.imported?.value),
        });
      continue;
    }
    const declaration = statement.declaration ?? statement;
    if (["TSTypeAliasDeclaration", "TSInterfaceDeclaration"].includes(declaration?.type))
      bindings.set(declaration.id?.name, declaration);
  }
  typeBindingCache.set(program, bindings);
  return bindings;
}

export // `{ name, ...(load ? { load() {} } : {}) }` builds one plugin from hook fragments.
function isSpreadFragment(node: AnyNode): boolean {
  let current = node;
  let parent = node.__doctorParent;
  while (
    ["ConditionalExpression", "LogicalExpression", "ParenthesizedExpression"].includes(
      parent?.type,
    ) &&
    parent.test !== current
  ) {
    current = parent;
    parent = parent.__doctorParent;
  }
  return parent?.type === "SpreadElement";
}

export function isHook(node: AnyNode, program?: AnyNode): boolean {
  if (hookFunction(node, program)) return true;
  const value = unwrapTypeScript(node);
  return (
    value?.type === "ObjectExpression" &&
    (value.properties ?? []).some(
      (property: AnyNode) =>
        (property.key?.name ?? property.key?.value) === "handler" &&
        isHook(property.value, program),
    )
  );
}

export function hookFunction(node: AnyNode, program?: AnyNode): AnyNode {
  const value = unwrapTypeScript(node);
  if (FUNCTION_TYPES.has(value?.type)) return value;
  if (value?.type === "Identifier") return localFunction(value, program);
  return undefined;
}

function unwrapTypeScript(node: AnyNode): AnyNode {
  let current = node;
  while (
    [
      "TSAsExpression",
      "TSSatisfiesExpression",
      "TSNonNullExpression",
      "TSTypeAssertion",
      "ParenthesizedExpression",
    ].includes(current?.type)
  )
    current = current.expression;
  return current;
}

const bindingResolvers = new WeakMap<object, (node: AnyNode) => AnyNode>();

// Shorthand hooks such as `{ name, transform }` count when the binding is a local function.
function localFunction(identifier: AnyNode, program: AnyNode): AnyNode {
  if (!program) return undefined;
  let resolve = bindingResolvers.get(program);
  if (!resolve) bindingResolvers.set(program, (resolve = resourceBindings(program)));
  const binding = resolve(identifier);
  const parent = binding?.__doctorParent;
  if (parent?.type === "FunctionDeclaration" && parent.id === binding) return parent;
  if (
    parent?.type === "VariableDeclarator" &&
    parent.id === binding &&
    parent.__doctorParent?.kind === "const"
  ) {
    const init = unwrapTypeScript(parent.init);
    if (FUNCTION_TYPES.has(init?.type)) return init;
  }
  return undefined;
}

export function isTransformProperty(node: AnyNode): boolean {
  return (
    (node?.type === "Property" || node?.type === "ObjectProperty") &&
    (node.key?.name ?? node.key?.value) === "transform"
  );
}

export function isServerSidePath(path: string): boolean {
  return /(?:^|\/)(?:src\/node|server|node|packages\/vite\/src\/node)\//.test(path);
}

export function isFixturePath(path: string): boolean {
  return /(?:^|\/)(?:playground|fixtures?|test|tests|__tests__)\//.test(path);
}

export function stripCommentsAndStrings(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n\r]*/g, "")
    .replace(/(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g, "");
}
