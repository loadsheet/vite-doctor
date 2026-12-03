import { memberName as coreMemberName, parentOf, type Node } from "../../../core/ast.js";
import type { RuleContext } from "../../../core/index.js";
import type { ScopeVariable } from "../../../core/internal/script-scope.js";
import {
  isFunctionNode,
  resolveVariable,
  scopeNode,
  soleDefinition,
  unwrapAwaited,
  type FunctionNode,
} from "./shared.js";

export function nearestFunction(node: Node): FunctionNode | null {
  for (let current = parentOf(node); current; current = parentOf(current))
    if (isFunctionNode(current)) return current;
  return null;
}

/** Local: a computed template literal key, as in ``a[`b`]``, has no name here; core reads it. */
export function memberName(node: Node): string | undefined {
  return node.type === "MemberExpression" &&
    node.computed &&
    node.property.type === "TemplateLiteral"
    ? undefined
    : coreMemberName(node);
}

/** Whether a variable is never assigned after its declaration. */
export function isNeverReassigned(variable: ScopeVariable): boolean {
  if (variable.defs.length !== 1) return false;
  const writes = variable.references.filter((reference) => reference.isWrite());
  const definition = variable.defs[0];
  const initialized = definition.type === "Variable" && definition.node.init ? 1 : 0;
  return writes.length <= initialized;
}

/**
 * The value of a string or number literal, a template literal without expressions, or an
 * identifier bound by `const` to one of these in the same file.
 */
export function staticValue(
  ctx: RuleContext,
  node: Node | null | undefined,
): string | number | boolean | undefined {
  const expression = unwrapAwaited(node);
  const literal = literalValue(expression);
  if (literal !== undefined || expression?.type !== "Identifier") return literal;
  const variable = resolveVariable(ctx, expression);
  const definition = soleDefinition(variable);
  if (definition?.type !== "Variable" || definition.parent.kind !== "const") return undefined;
  if (definition.node.id.type !== "Identifier") return undefined;
  const init = definition.node.init;
  return init ? literalValue(unwrapAwaited(scopeNode<Node>(init))) : undefined;
}

function literalValue(node: Node | null | undefined): string | number | boolean | undefined {
  if (
    node?.type === "Literal" &&
    (typeof node.value === "string" ||
      typeof node.value === "number" ||
      typeof node.value === "boolean")
  )
    return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}
