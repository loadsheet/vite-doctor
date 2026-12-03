import type { Node } from "../../../../core/ast.js";
import { expression } from "../local-evidence.js";
import { helperAcceptsSafely, safeCheck, safeReferences } from "./callers.js";
import { canCarryGuard } from "./guards.js";
import { FUNCTION_MEMBERS, type InheritedKeyState } from "./state.js";

// `i++` or `count = 0` between a guard and the lookup moves only a local variable.
export function localUpdate(node: Node | null | undefined): boolean {
  const value = expression(node, true);
  return (
    (value?.type === "UpdateExpression" && value.argument.type === "Identifier") ||
    (value?.type === "AssignmentExpression" &&
      value.left.type === "Identifier" &&
      canCarryGuard(value.right))
  );
}

// The whole match of `/&[a-z]+;|&#\d+;/`: every alternative needs a character, here `&` or
// `;`, that no Object.prototype key contains.
export function delimitedMatch(pattern: string): boolean {
  const alternatives: string[] = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === "\\") index++;
    else if (inClass) inClass = char !== "]";
    else if (char === "[") inClass = true;
    else if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (char === "|" && depth === 0) {
      alternatives.push(pattern.slice(start, index));
      start = index + 1;
    }
  }
  alternatives.push(pattern.slice(start));
  return alternatives.every(needsDelimiter);
}

function needsDelimiter(alternative: string): boolean {
  for (let index = 0; index < alternative.length;) {
    const char = alternative[index];
    let end = index + 1;
    let delimiter = false;
    if (char === "\\") {
      const next = alternative[index + 1] ?? "";
      if (!/^[dDsSwWbnrtfvB]$/.test(next) && !/^[^\w\u0080-\uFFFF]$/.test(next)) return false;
      delimiter = /[dsWnrt]/.test(next) || !/[\w$]/.test(next);
      end = index + 2;
    } else if (char === "[") {
      end = index + 1;
      while (end < alternative.length && alternative[end] !== "]")
        end += alternative[end] === "\\" ? 2 : 1;
      const body = alternative.slice(index + 1, end);
      delimiter = /^(?:\\[dsW]|\\[^\w$\u0080-\uFFFF]|[^A-Za-z_\\^\u0080-\uFFFF-])+$/.test(body);
      end++;
    } else if (char === "(") return false;
    else delimiter = /^[^A-Za-z_^$.\u0080-\uFFFF]$/.test(char);
    const quantifier = /^(?:[?*+]|\{\d*,?\d*\})\??/.exec(alternative.slice(end))?.[0] ?? "";
    if (delimiter && !/^(?:[?*]|\{0)/.test(quantifier)) return true;
    index = end + quantifier.length;
  }
  return false;
}

export function lookupRead(state: InheritedKeyState, node: Node): boolean {
  let current = node;
  let parent = state.evidence.parent(current);
  while (
    parent &&
    [
      "ChainExpression",
      "ParenthesizedExpression",
      "TSNonNullExpression",
      "TSAsExpression",
      "TSTypeAssertion",
      "TSSatisfiesExpression",
    ].includes(parent.type)
  ) {
    current = parent;
    parent = state.evidence.parent(current);
  }
  if (safeCheck(state, current) || helperAcceptsSafely(state, parent, current)) return false;
  if (
    parent?.type === "MemberExpression" &&
    parent.object === current &&
    parent.optional &&
    !parent.computed &&
    !FUNCTION_MEMBERS.has(parent.property.name) &&
    !isCallee(state.evidence.parent(parent), parent)
  )
    return false;
  let holder = current;
  let declarator = parent;
  while (declarator?.type === "ConditionalExpression" && declarator.test !== holder) {
    holder = declarator;
    declarator = state.evidence.parent(holder);
  }
  if (
    declarator?.type === "VariableDeclarator" &&
    declarator.init === holder &&
    declarator.id.type === "Identifier" &&
    safeReferences(state, declarator.id)
  )
    return false;
  if (parent?.type === "AssignmentExpression" && parent.left === current && parent.operator === "=")
    return false;
  if (
    parent?.type === "SpreadElement" &&
    state.evidence.parent(parent)?.type === "ObjectExpression"
  )
    return false;
  if (parent?.type === "BinaryExpression" && ["===", "!=="].includes(parent.operator)) {
    const other = expression(parent.left === current ? parent.right : parent.left, true);
    if (other.type === "Literal" && other.value !== null && !("regex" in other)) return false;
  }
  if (parent?.type === "UnaryExpression" && parent.operator === "delete") return false;
  if (
    (parent?.type === "ForInStatement" || parent?.type === "ForOfStatement") &&
    parent.left === current
  )
    return false;
  return true;
}

function isCallee(call: Node | undefined, node: Node): boolean {
  return (
    (call?.type === "CallExpression" || call?.type === "NewExpression") && call.callee === node
  );
}
