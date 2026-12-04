import {
  literalValueOf,
  parentOf,
  staticString,
  TYPE_PARENS_CHAIN_AWAIT,
  unwrapExpression,
  type Node,
} from "../../../core/ast.js";
import type { RuleContext } from "../../../core/index.js";
import type { ScopeVariable } from "../../../core/internal/script-scope.js";
import {
  isFunctionNode,
  resolveVariable,
  scopeNode,
  soleDefinition,
  type FunctionNode,
} from "./shared.js";

export function nearestFunction(node: Node): FunctionNode | null {
  for (let current = parentOf(node); current; current = parentOf(current))
    if (isFunctionNode(current)) return current;
  return null;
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
export function staticValue(ctx: RuleContext, node: Node | null | undefined) {
  const expression = unwrapExpression(node, TYPE_PARENS_CHAIN_AWAIT);
  const literal = literalOrTemplate(expression);
  if (literal !== undefined || expression?.type !== "Identifier") return literal;
  const variable = resolveVariable(ctx, expression);
  const definition = soleDefinition(variable);
  if (definition?.type !== "Variable" || definition.parent.kind !== "const") return undefined;
  if (definition.node.id.type !== "Identifier") return undefined;
  const init = definition.node.init;
  return init
    ? literalOrTemplate(unwrapExpression(scopeNode<Node>(init), TYPE_PARENS_CHAIN_AWAIT))
    : undefined;
}

function literalOrTemplate(node: Node | null | undefined) {
  return literalValueOf(node) ?? staticString(node);
}
