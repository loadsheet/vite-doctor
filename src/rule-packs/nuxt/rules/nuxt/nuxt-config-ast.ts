import type { Expression, ObjectExpression } from "oxc-parser";
import {
  isFunctionNode,
  isNode,
  isNodeOf,
  parentOf,
  patternNames,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
  type TypedOr,
  type WrapperSet,
} from "../../../../core/ast.js";

// Unlike core's TYPE_AND_PARENS, nuxt.config reads do not look through `<T>value`.
const WRAPPER_TYPES: WrapperSet = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "ParenthesizedExpression",
]);
export const ENVIRONMENT_OVERRIDE_KEYS = new Set(["$production", "$development", "$test"]);
export const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "FunctionExpression",
  "ArrowFunctionExpression",
  "FunctionDeclaration",
]);

/** What a top-level name is bound to: a declarator's initializer or a function declaration. */
export type TopLevelBinding = Expression | FunctionNode;

/** `program` is an oxc Program; anything else, such as a missing script, has no bindings. */
export function topLevelBindings(program: unknown): Map<string, TopLevelBinding> {
  const bindings = new Map<string, TopLevelBinding>();
  if (!isNodeOf(program, "Program")) return bindings;
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        if (declarator.id.type === "Identifier" && declarator.init) {
          bindings.set(declarator.id.name, declarator.init);
        }
      }
    } else if (declaration?.type === "FunctionDeclaration" && declaration.id?.name) {
      bindings.set(declaration.id.name, declaration);
    }
  }
  return bindings;
}

/** The object `export default` gives nuxt.config. Untyped `bindings` (`new Map()`) keep `any`. */
export function exportedConfigObject<B>(
  program: unknown,
  bindings: ReadonlyMap<string, B>,
): TypedOr<B, ObjectExpression | null>;
export function exportedConfigObject(
  program: unknown,
  bindings: ReadonlyMap<string, unknown>,
): ObjectExpression | null {
  if (!isNodeOf(program, "Program")) return null;
  let config: Node | null | undefined;
  for (const statement of program.body)
    if (statement.type === "ExportDefaultDeclaration") {
      config = unwrapExpression(statement.declaration, WRAPPER_TYPES);
      break;
    }
  if (config?.type === "Identifier") {
    const bound = boundNode(bindings, config.name);
    if (isDefineNuxtConfig(bound)) config = bound;
  }
  if (isDefineNuxtConfig(config)) {
    config = unwrapExpression(config.arguments.at(0), WRAPPER_TYPES);
  }
  return objectExpression(config, bindings);
}

function isDefineNuxtConfig(node: Node | null | undefined): node is NodeOf<"CallExpression"> {
  return (
    node?.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "defineNuxtConfig"
  );
}

function boundNode(bindings: ReadonlyMap<string, unknown>, name: string) {
  const bound = bindings.get(name);
  return isNode(bound) ? unwrapExpression(bound, WRAPPER_TYPES) : undefined;
}

/** The object `node` spells, directly or through a top-level name. Untyped input keeps `any`. */
export function objectExpression<T>(
  node: T,
  bindings: ReadonlyMap<string, unknown>,
): TypedOr<T, ObjectExpression | null>;
export function objectExpression(
  node: unknown,
  bindings: ReadonlyMap<string, unknown>,
): ObjectExpression | null {
  const value = isNode(node) ? unwrapExpression(node, WRAPPER_TYPES) : undefined;
  if (value?.type === "ObjectExpression") return value;
  if (value?.type === "Identifier") {
    const bound = boundNode(bindings, value.name);
    if (bound?.type === "ObjectExpression") return bound;
  }
  return null;
}

// Visits what runs while nuxt.config loads: nested functions are visited but not entered, because
// their bodies run only when something calls them later.
export function walkWhileLoading(root: unknown, visit: (node: Node) => void) {
  const step = (node: unknown, nested: boolean) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) step(child, true);
      return;
    }
    if (isNode(node)) {
      visit(node);
      if (nested && isFunctionNode(node)) return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== "__doctorParent") step(value, true);
    }
  };
  step(root, false);
}

/** Names a function's parameters and body declare; `fn` is a node whose type is in FUNCTION_TYPES. */
export function declaredNames(fn: Node): Set<string> {
  const names = new Set<string>();
  if (!isFunctionNode(fn)) return names;
  const add = (pattern: Node) => {
    for (const name of patternNames(pattern)) names.add(name);
  };
  for (const param of fn.params) add(param);
  walkWhileLoading(fn.body, (node) => {
    if (node.type === "VariableDeclarator") add(node.id);
    else if (node.type === "FunctionDeclaration" && node.id) names.add(node.id.name);
  });
  return names;
}

export function isCallee(node: Node): boolean {
  const parent = parentOf(node);
  return parent?.type === "CallExpression" && parent.callee === node;
}

export function isNonReference(node: Node): boolean {
  const parent = parentOf(node);
  if (parent?.type === "MemberExpression" && parent.property === node && !parent.computed) {
    return true;
  }
  if (parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand) {
    return true;
  }
  return false;
}

/** A property or member's static key; `{ key, computed }` also works for a member expression. */
export function propertyName(property: Node | { key: Node; computed: boolean }): string | null {
  if (!("key" in property) || !("computed" in property)) return null;
  const { key, computed } = property;
  if (!computed && key.type === "Identifier") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  if (key.type === "TemplateLiteral" && key.expressions.length === 0) {
    return key.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

/** Strips TS wrappers and parentheses. Untyped (`AnyNode`) input keeps `any`. */
export function unwrap<T>(node: T): TypedOr<T, Node | null>;
export function unwrap(node: unknown): Node | null {
  return isNode(node) ? unwrapExpression(node, WRAPPER_TYPES) : null;
}

/**
 * What turns on experimental.buildCache for a production build: the resolved manifest flag when
 * it is current, else a literal `true` in nuxt.config. A computed flag returns null.
 */
export function buildCacheSource(
  resolved: boolean | undefined,
  config: ObjectExpression | null | undefined,
  bindings: ReadonlyMap<string, unknown>,
): "manifest" | "config" | null {
  if (resolved !== undefined) return resolved ? "manifest" : null;
  // c12 shallowly combines the environment blocks, then merges them over the root.
  const production = objectExpression(propertyValue(config, "$production"), bindings);
  const env = objectExpression(propertyValue(config, "$env"), bindings);
  const envProduction = objectExpression(propertyValue(env, "production"), bindings);
  const override =
    propertyValue(envProduction, "experimental") ?? propertyValue(production, "experimental");
  if (override) {
    const experimental = objectExpression(override, bindings);
    if (!experimental) return null;
    const flag = unwrap(propertyValue(experimental, "buildCache"));
    if (flag) return flag.type === "Literal" && flag.value === true ? "config" : null;
  }
  const experimental = objectExpression(propertyValue(config, "experimental"), bindings);
  const flag = unwrap(propertyValue(experimental, "buildCache"));
  return flag?.type === "Literal" && flag.value === true ? "config" : null;
}

/** The value of the first property of object `node` named `name`. Untyped input keeps `any`. */
export function propertyValue<T>(node: T, name: string): TypedOr<T, Expression | null>;
export function propertyValue(node: unknown, name: string): Expression | null {
  if (!isNodeOf(node, "ObjectExpression")) return null;
  for (const property of node.properties) {
    if (property.type === "Property" && propertyName(property) === name) return property.value;
  }
  return null;
}
