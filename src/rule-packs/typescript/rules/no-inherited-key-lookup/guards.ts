import { type AnyNode } from "../shared.js";
import { expression } from "../local-evidence.js";
import { arrayGuard, calleeText } from "./callers.js";
import { findGuards, keyKind } from "./keys.js";
import { localUpdate } from "./reads.js";
import { describe, recordKind } from "./records.js";
import { type InheritedKeyState, type Lookup, PROTOTYPE_NAMES } from "./state.js";

export function stableBinding(state: InheritedKeyState, node: AnyNode) {
  const value = expression(node, true);
  if (value?.type !== "Identifier") return;
  const binding = state.evidence.binding(value);
  if (!binding || binding.written || binding.kind === "ambiguous") return;
  if (
    binding.kind !== "const" &&
    state.evidence.references(binding.node).some((reference) => state.evidence.written(reference))
  )
    return;
  return binding;
}

export function sameStableValue(state: InheritedKeyState, left: AnyNode, right: AnyNode): boolean {
  left = expression(left, true);
  right = expression(right, true);
  if (!left || !right || left.type !== right.type) return false;
  if (left.type === "Identifier") {
    const binding = stableBinding(state, left);
    return !!binding && binding === stableBinding(state, right);
  }
  if (left.type === "Literal") return left.value === right.value;
  return (
    left.type === "MemberExpression" &&
    !left.computed &&
    !right.computed &&
    left.object?.type === "Identifier" &&
    left.property?.name === right.property?.name &&
    !state.evidence.propertyWritten(left.object.name, left.property?.name) &&
    sameStableValue(state, left.object, right.object)
  );
}

export function globalPath(state: InheritedKeyState, node: AnyNode, path: string): boolean {
  if (calleeText(node) !== path) return false;
  let root = expression(node);
  while (root?.type === "MemberExpression") root = expression(root.object);
  return root?.type === "Identifier" && !state.evidence.binding(root);
}

export function ownGuard(
  state: InheritedKeyState,
  node: AnyNode,
): { record: AnyNode; key: AnyNode } | undefined {
  if (node?.type !== "CallExpression" || node.optional) return;
  if (
    globalPath(state, node.callee, "Object.hasOwn") ||
    globalPath(state, node.callee, "Object.prototype.hasOwnProperty.call")
  ) {
    const [record, key] = node.arguments ?? [];
    if (record && key) return { record, key };
  }
}

function safeAllowlist(
  state: InheritedKeyState,
  node: AnyNode,
  method: string,
  use: AnyNode,
): boolean {
  let value = expression(node, true);
  if (value?.type === "Identifier") {
    const binding = stableBinding(state, value);
    if (binding?.kind !== "const") return false;
    if (
      state.evidence
        .references(binding.node)
        .some((reference) => reference !== value && !allowlistMember(state, reference, method))
    )
      return false;
    if (binding.node.start >= use.start) return false;
    value = expression(binding.init, true);
  }
  if (method === "has") {
    if (value?.type !== "NewExpression" || !globalPath(state, value.callee, "Set")) return false;
    value = expression(value.arguments[0], true);
  }
  return (
    value?.type === "ArrayExpression" &&
    value.elements.every(
      (item: AnyNode) =>
        item?.type === "Literal" &&
        (typeof item.value === "number" ||
          (typeof item.value === "string" && !PROTOTYPE_NAMES.includes(item.value))),
    )
  );
}

function allowlistMember(state: InheritedKeyState, reference: AnyNode, method: string): boolean {
  const member = state.evidence.parent(reference);
  const call = state.evidence.parent(member);
  return (
    member?.type === "MemberExpression" &&
    member.object === reference &&
    !member.computed &&
    member.property?.name === method &&
    call?.type === "CallExpression" &&
    call.callee === member
  );
}

function guardMatches(state: InheritedKeyState, test: AnyNode, lookup: Lookup): boolean {
  const guard = ownGuard(state, test);
  if (guard)
    return (
      sameStableValue(state, guard.record, lookup.record) &&
      sameStableValue(state, guard.key, lookup.key)
    );
  if (arrayGuard(state, test) && lookup.kind === "read") {
    const read = expression(test.arguments[0]);
    return (
      read?.type === "MemberExpression" &&
      read.computed &&
      sameStableValue(state, read.object, lookup.record) &&
      sameStableValue(state, read.property, lookup.key)
    );
  }
  const callee = expression(test?.callee);
  if (test?.type !== "CallExpression" || callee?.type !== "MemberExpression" || callee.computed)
    return false;
  const method = callee.property?.name;
  return (
    ["includes", "has"].includes(method) &&
    sameStableValue(state, test.arguments[0], lookup.key) &&
    safeAllowlist(state, callee.object, method, test)
  );
}

function implies(
  node: AnyNode,
  truth: boolean,
  match: (test: AnyNode, truth: boolean) => boolean,
  stableSubject = false,
): boolean {
  const test = expression(node, true);
  if (test?.type === "UnaryExpression" && test.operator === "!")
    return implies(test.argument, !truth, match, stableSubject);
  if (
    test?.type === "LogicalExpression" &&
    (truth ? test.operator === "&&" : test.operator === "||")
  )
    return (
      implies(test.right, truth, match, stableSubject) ||
      ((stableSubject || canCarryGuard(test.right)) &&
        implies(test.left, truth, match, stableSubject))
    );
  return !!test && match(test, truth);
}

export function canCarryGuard(node: AnyNode): boolean {
  const value = expression(node, true);
  if (["Literal", "Identifier"].includes(value?.type)) return true;
  if (value?.type === "UnaryExpression" && ["!", "typeof"].includes(value.operator))
    return canCarryGuard(value.argument);
  return (
    ["BinaryExpression", "LogicalExpression"].includes(value?.type) &&
    ["===", "!==", "&&", "||"].includes(value.operator) &&
    canCarryGuard(value.left) &&
    canCarryGuard(value.right)
  );
}

function exits(node: AnyNode): boolean {
  if (node?.type === "BlockStatement" && node.body.length === 1) return exits(node.body[0]);
  return ["ReturnStatement", "ThrowStatement", "ContinueStatement", "BreakStatement"].includes(
    node?.type,
  );
}

function canCarryGuardPastDeclarator(declaration: AnyNode): boolean {
  return (
    declaration.id.type === "Identifier" &&
    (!declaration.init ||
      ["Literal", "Identifier"].includes(expression(declaration.init, true)?.type))
  );
}

function canCarryGuardPastStatement(statement: AnyNode): boolean {
  return (
    statement.type === "EmptyStatement" ||
    (statement.type === "ExpressionStatement" && localUpdate(statement.expression)) ||
    (statement.type === "VariableDeclaration" &&
      ["const", "let"].includes(statement.kind) &&
      statement.declarations.every(canCarryGuardPastDeclarator))
  );
}

function safePrefix(
  siblings: AnyNode[],
  child: AnyNode,
  safe: (node: AnyNode) => boolean = canCarryGuard,
): boolean {
  const index = siblings.indexOf(child);
  return index >= 0 && siblings.slice(0, index).every(safe);
}

function canCoerceWithoutEffects(node: AnyNode): boolean {
  const value = expression(node, true);
  return value?.type === "Literal" && !value.regex;
}

function canCarryGuardPastProperty(property: AnyNode): boolean {
  return (
    property.type === "Property" &&
    (!property.computed || canCoerceWithoutEffects(property.key)) &&
    (property.method || property.kind !== "init" || canCarryGuard(property.value))
  );
}

function canCarryGuardInto(parent: AnyNode, child: AnyNode): boolean {
  switch (parent.type) {
    case "VariableDeclaration":
      return (
        parent.declarations[0] === child ||
        (["const", "let", "var"].includes(parent.kind) &&
          safePrefix(parent.declarations, child, canCarryGuardPastDeclarator))
      );
    case "VariableDeclarator":
      return parent.init === child;
    case "SequenceExpression":
      return safePrefix(parent.expressions, child);
    case "AwaitExpression":
    case "YieldExpression":
      return parent.argument === child;
    case "ArrayExpression":
      return safePrefix(parent.elements, child, (element) => !element || canCarryGuard(element));
    case "ObjectExpression":
      return safePrefix(parent.properties, child, canCarryGuardPastProperty);
    case "Property":
      return (
        (parent.computed && parent.key === child) ||
        (parent.value === child && (!parent.computed || canCoerceWithoutEffects(parent.key)))
      );
    case "TemplateLiteral":
      return safePrefix(parent.expressions, child, canCoerceWithoutEffects);
    case "LogicalExpression":
    case "BinaryExpression":
      return parent.left === child || (parent.right === child && canCarryGuard(parent.left));
    case "AssignmentExpression":
      return (
        parent.left === child ||
        (parent.right === child && expression(parent.left, true)?.type === "Identifier")
      );
    case "IfStatement":
    case "ConditionalExpression":
      return parent.test === child || canCarryGuard(parent.test);
    case "MemberExpression":
      return parent.object === child || (parent.computed && canCarryGuard(parent.object));
    case "CallExpression":
    case "NewExpression":
      return (
        parent.callee === child ||
        (canCarryGuard(parent.callee) && safePrefix(parent.arguments, child))
      );
    case "ForStatement":
      return parent.init === child;
    case "ForInStatement":
    case "ForOfStatement":
      return parent.right === child;
    case "SwitchStatement":
      return parent.discriminant === child;
    case "TryStatement":
      return parent.block === child;
    case "LabeledStatement":
    case "ReturnStatement":
    case "ThrowStatement":
    case "ExpressionStatement":
    case "ChainExpression":
    case "ParenthesizedExpression":
    case "UnaryExpression":
    case "UpdateExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
    case "TSTypeAssertion":
      return true;
    default:
      return false;
  }
}

export function onPath(
  state: InheritedKeyState,
  node: AnyNode,
  match: (test: AnyNode, truth: boolean) => boolean,
  stableSubject = false,
  matchStatement?: (statement: AnyNode) => boolean,
): boolean {
  const owner = state.evidence.owner(node);
  for (let current = node; current && current !== owner;) {
    const parent = state.evidence.parent(current);
    if (!parent || parent === owner) break;
    if (["IfStatement", "ConditionalExpression"].includes(parent.type)) {
      if (parent.consequent === current && implies(parent.test, true, match, stableSubject))
        return true;
      if (parent.alternate === current && implies(parent.test, false, match, stableSubject))
        return true;
    }
    if (parent.type === "LogicalExpression" && parent.right === current) {
      if (
        ["&&", "||"].includes(parent.operator) &&
        implies(parent.left, parent.operator === "&&", match, stableSubject)
      )
        return true;
    }
    if (["BlockStatement", "Program"].includes(parent.type)) {
      const index = parent.body.indexOf(current);
      if (index < 0) return false;
      for (let offset = index - 1; offset >= 0; offset--) {
        const previous = parent.body[offset];
        if (matchStatement?.(previous)) return true;
        if (canCarryGuardPastStatement(previous)) continue;
        if (
          previous.type === "IfStatement" &&
          !previous.alternate &&
          exits(previous.consequent) &&
          implies(previous.test, false, match, stableSubject)
        )
          return true;
        if (
          matchStatement &&
          previous.type === "IfStatement" &&
          !previous.alternate &&
          exits(previous.consequent) &&
          canCarryGuard(previous.test)
        )
          continue;
        return false;
      }
    } else if (!stableSubject && !canCarryGuardInto(parent, current)) return false;
    current = parent;
  }
  return false;
}

function findDeclaration(
  state: InheritedKeyState,
  key: AnyNode,
  record: AnyNode,
  depth = 0,
): AnyNode {
  if (depth > 8) return;
  const binding = stableBinding(state, key);
  if (
    !binding ||
    !["const", "let"].includes(binding.kind) ||
    binding.node.start >= key.start ||
    binding.owner !== state.evidence.owner(key)
  )
    return;
  const declarator = state.evidence.parent(binding.node);
  const declaration = state.evidence.parent(declarator);
  if (
    declarator?.type !== "VariableDeclarator" ||
    declarator.id !== binding.node ||
    declaration?.type !== "VariableDeclaration"
  )
    return;
  const init = expression(declarator.init, true);
  if (init?.type === "Identifier") return findDeclaration(state, init, record, depth + 1);
  const index = declaration.declarations.indexOf(declarator);
  if (
    findGuards(state, init, record) &&
    declaration.declarations.slice(index + 1).every(canCarryGuardPastDeclarator)
  )
    return declaration;
}

export function hasOwnKeyGuard(state: InheritedKeyState, lookup: Lookup): boolean {
  if (findGuards(state, lookup.key, lookup.record)) return true;
  const declaration = findDeclaration(state, lookup.key, lookup.record);
  return onPath(
    state,
    lookup.node,
    (test, truth) => truth && guardMatches(state, test, lookup),
    false,
    declaration ? (statement) => statement === declaration : undefined,
  );
}

export function testsForInheritedKey(state: InheritedKeyState, lookup: Lookup): boolean {
  if (lookup.kind !== "in") return false;
  const parent = state.evidence.parent(lookup.node);
  return (
    parent?.type === "LogicalExpression" &&
    parent.operator === "&&" &&
    parent.left === lookup.node &&
    implies(
      parent.right,
      true,
      (test, truth) => !truth && !!ownGuard(state, test) && guardMatches(state, test, lookup),
    )
  );
}

export function consider(
  state: InheritedKeyState,
  node: AnyNode,
  kind: "in" | "read",
  record: AnyNode,
  key: AnyNode,
) {
  if (!recordKind(state, record, kind)) return;
  const keyShape = keyKind(state, key, record);
  if (keyShape === "safe") return;
  state.lookups.push({
    node,
    kind,
    record,
    key,
    text: { record: describe(record) ?? "this record", key: describe(key) ?? "the key" },
  });
}
