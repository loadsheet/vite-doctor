import { type AnyNode } from "../shared.js";
import { expression } from "../local-evidence.js";
import { keyKind } from "./keys.js";
import { delimitedMatch } from "./reads.js";
import { type InheritedKeyState, PROTOTYPE_KEYS, STRING_KEY_METHODS } from "./state.js";

function regexLiteral(state: InheritedKeyState, node: AnyNode, depth = 0): AnyNode {
  const value = expression(node, true);
  if (value?.type === "Literal" && value.regex) return value.regex;
  if (value?.type !== "Identifier" || depth > 2) return;
  const binding = state.evidence.binding(value);
  if (binding?.kind === "const" && !binding.written)
    return regexLiteral(state, binding.init, depth + 1);
}

// The regex a match array comes from: `re.exec(text)` or `text.match(re)`.
function matchedRegex(state: InheritedKeyState, node: AnyNode): AnyNode {
  const value = expression(node, true);
  if (value?.type !== "CallExpression") return;
  const callee = expression(value.callee);
  if (callee?.type !== "MemberExpression" || callee.computed) return;
  if (callee.property?.name === "exec") return regexLiteral(state, callee.object);
  if (callee.property?.name === "match") return regexLiteral(state, value.arguments?.[0]);
}

// A capture group that can only match listed words, such as `(s|m|h)`.
function groupWords(regex: AnyNode, group: number): string[] | undefined {
  const pattern: string = regex.pattern ?? "";
  let count = 0;
  let inClass = false;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === "\\") {
      index++;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      continue;
    }
    if (char === "[") inClass = true;
    if (char !== "(") continue;
    const named = pattern.startsWith("?<", index + 1) && !/^\?<[=!]/.test(pattern.slice(index + 1));
    if (pattern[index + 1] === "?" && !named) continue;
    if (++count !== group) continue;
    const end = pattern.indexOf(")", index);
    let body = pattern.slice(index + 1, end);
    if (named) body = body.slice(body.indexOf(">") + 1);
    if (!/^[\w$-]+(?:\|[\w$-]+)*$/.test(body)) return;
    return body.split("|");
  }
}

function safeWords(regex: AnyNode, group: number, transformed: boolean): boolean {
  if (group === 0)
    return !transformed && !regex.flags?.includes("v") && delimitedMatch(regex.pattern ?? "");
  const words = groupWords(regex, group);
  return !!words?.every((word) => !PROTOTYPE_KEYS.includes(word.toLowerCase()));
}

// A key captured by a regex group that only matches listed words cannot name an inherited key.
export function regexGroupKey(state: InheritedKeyState, node: AnyNode): boolean {
  const original = expression(node, true);
  let value = original;
  while (
    value?.type === "CallExpression" &&
    !value.arguments?.length &&
    value.callee?.type === "MemberExpression" &&
    !value.callee.computed &&
    STRING_KEY_METHODS.has(value.callee.property?.name)
  )
    value = expression(value.callee.object, true);
  if (
    value?.type === "LogicalExpression" &&
    value.operator === "??" &&
    keyKind(state, value.right, undefined, 5) === "safe"
  )
    value = expression(value.left, true);
  if (
    value?.type === "MemberExpression" &&
    value.computed &&
    value.property?.type === "Literal" &&
    typeof value.property.value === "number"
  ) {
    const array = expression(value.object, true);
    const binding = array?.type === "Identifier" ? state.evidence.binding(array) : undefined;
    if (binding?.kind !== "const" || binding.written) return false;
    const regex = matchedRegex(state, binding.init);
    return !!regex && safeWords(regex, value.property.value, value !== original);
  }
  if (value?.type !== "Identifier") return false;
  const binding = state.evidence.binding(value);
  if (!binding || binding.written) return false;
  const pattern = state.evidence.parent(binding.node);
  if (pattern?.type === "ArrayPattern") {
    const declarator = state.evidence.parent(pattern);
    if (declarator?.type !== "VariableDeclarator" || declarator.id !== pattern) return false;
    const regex = matchedRegex(state, declarator.init);
    return !!regex && safeWords(regex, pattern.elements.indexOf(binding.node), value !== original);
  }
  if (binding.kind !== "parameter") return false;
  // `text.replace(/(a|b)/g, (match, group) => ...)` passes the groups after the match.
  const fn = binding.owner;
  const index = fn.params?.indexOf(binding.node) ?? -1;
  const call = state.evidence.parent(fn);
  const callee = call?.type === "CallExpression" ? expression(call.callee) : undefined;
  if (
    index < 0 ||
    call?.type !== "CallExpression" ||
    call.arguments?.[1] !== fn ||
    callee?.type !== "MemberExpression" ||
    !["replace", "replaceAll"].includes(callee.property?.name)
  )
    return false;
  const regex = regexLiteral(state, call.arguments[0]);
  return !!regex && safeWords(regex, index, value !== original);
}
