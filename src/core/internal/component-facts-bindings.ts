// What the bindings of a template element set statically: whether they may hide the element, and
// whether an object binding may set a name.
import type { Expression } from "oxc-parser";

import { staticString, TYPE_AND_PARENS, unwrapExpression } from "../ast.js";
import type { Node } from "../ast.js";
import type { TemplateAttributeNode, TemplateDirectiveNode } from "../primitives.js";
import { camelize } from "./component-facts.js";
import { optionKey } from "./component-facts-options.js";
import { parseScriptResult } from "./script.js";

// `hidden`, `sr-only`, and variants such as `lg:hidden`, with Tailwind's `!` important marker.
const HIDING_CLASS = /^!?(?:[^\s]+:)?(?:hidden|sr-only)!?$/;

/** The expression of a binding, parsed with its type syntax and parentheses removed. */
export function bindingExpression(expression: string | undefined): Expression | undefined {
  const body = parseScriptResult("binding.ts", `(${expression ?? ""})`).ast?.body ?? [];
  const statement = body.length === 1 ? body[0] : undefined;
  return unwrapExpression(
    statement?.type === "ExpressionStatement" ? statement.expression : undefined,
    TYPE_AND_PARENS,
  );
}

/**
 * Whether `test` holds for any key an object binding may set, or the binding is not an object
 * literal Doctor can read: a reference, a computed key, or a spread of one.
 */
export function objectMayBind(
  node: Node | null | undefined,
  test: (key: string, value: Node) => boolean,
): boolean {
  const object = unwrapExpression(node, TYPE_AND_PARENS);
  if (object?.type !== "ObjectExpression") return true;
  return object.properties.some((property) => {
    if (property.type === "SpreadElement") return objectMayBind(property.argument, test);
    const key = optionKey(property);
    return key === undefined || test(key, unwrapExpression(property.value, TYPE_AND_PARENS));
  });
}

/** The key Vue compiles a static `:name` binding into on the component VNode. */
export function bindingVnodeKey(name: string, modifiers: readonly string[]): string {
  const camel = modifiers.includes("camel") ? camelize(name) : name;
  const prop = modifiers.includes("prop") ? `.${camel}` : camel;
  return modifiers.includes("attr") ? `^${prop}` : prop;
}

/** Whether a static attribute may hide the element: `hidden`, `popover`, a style or a class. */
export function attributeMayHide(attribute: TemplateAttributeNode): boolean {
  const name = attribute.name.toLowerCase();
  if (name === "hidden" || name === "popover") return true;
  if (name === "style") return Boolean(attribute.value?.content.trim());
  return name === "class" && hidingClass(attribute.value?.content ?? "");
}

/** Whether a `v-bind` may hide the element: a hiding attribute, or an object that may set one. */
export function bindDirectiveMayHide(directive: TemplateDirectiveNode): boolean {
  if (directive.name !== "bind") return false;
  if (!directive.arg)
    return objectMayBind(bindingExpression(directive.exp?.content), bindingMayHide);
  if (!directive.arg.isStatic) return true;
  const key = bindingVnodeKey(
    directive.arg.content,
    directive.modifiers.map((modifier) => modifier.content),
  );
  return visibilityBinding(key) && bindingMayHide(key, bindingExpression(directive.exp?.content));
}

function hidingClass(value: string): boolean {
  return value.split(/\s+/).some((token) => HIDING_CLASS.test(token));
}

function knownFalsy(node: Node | undefined): node is Extract<Node, { type: "Literal" }> {
  // Only a regex literal has `regex`, and it is never falsy.
  return node?.type === "Literal" && !("regex" in node) && !node.value;
}

function visibilityKey(key: string): string {
  return key.replace(/^[.^]+/, "").toLowerCase();
}

function visibilityBinding(key: string): boolean {
  return ["class", "hidden", "popover", "style"].includes(visibilityKey(key));
}

function bindingMayHide(key: string, value: Node | undefined): boolean {
  const name = visibilityKey(key);
  if (name === "hidden" && (key === "hidden" || key === ".hidden"))
    return !knownFalsy(value) || value.value === "";
  if (name === "hidden" || name === "popover" || name === "style")
    return value?.type !== "Literal" || value.value !== null;
  if (name !== "class") return false;
  if (key !== "class") return true;
  const classes = unwrapExpression(value, TYPE_AND_PARENS);
  if (classes?.type === "ArrayExpression")
    return classes.elements.some((item) => item !== null && bindingMayHide("class", item));
  if (classes?.type === "ObjectExpression")
    return objectMayBind(classes, (name, item) => hidingClass(name) && !knownFalsy(item));
  const literal = staticString(classes);
  return literal === undefined ? !knownFalsy(classes) : hidingClass(literal);
}
