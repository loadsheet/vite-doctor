import { camelize } from "../../../../../core/internal/component-facts.js";
import { PARENS, staticString, type Node, type WrapperSet } from "../../../../../core/ast.js";

/**
 * The wrappers Doctor reads through to a value: `as`, `satisfies`, `!` and parentheses. Unlike
 * core `TYPE_AND_PARENS`, it does not cross a `<T>x` type assertion.
 */
export const VALUE_WRAPPERS: WrapperSet = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  ...PARENS,
]);

/** The string a literal or an expression-free template literal spells, through `VALUE_WRAPPERS`. */
export function stringValue(node: Node | null | undefined): string | undefined {
  return staticString(node, VALUE_WRAPPERS);
}

export function capitalize(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function hyphenate(name: string): string {
  return name.replace(/\B([A-Z])/g, "-$1").toLowerCase();
}

/**
 * The DOM event a parent's listener for `name` binds when it falls through: Vue's `emit` looks up
 * `on` + capitalize(camelize(name)), and runtime-dom hyphenates what follows `on`.
 */
export function fallthroughEvent(name: string): string | undefined {
  if (!name || name.includes(":")) return undefined;
  return hyphenate(capitalize(camelize(name)));
}

/** Vue matches a listener to a declared event by the camelized name with its first letter lowered. */
export function emitKey(name: string): string {
  const camel = camelize(name);
  return camel.charAt(0).toLowerCase() + camel.slice(1);
}
