import type { Node, NodeOf } from "../../../../core/ast.js";
import { expression } from "../local-evidence.js";
import { arrayGuard, calleeText } from "./callers.js";
import { findGuards, keyKind } from "./keys.js";
import { localUpdate } from "./reads.js";
import { describe, recordKind } from "./records.js";
import { type InheritedKeyState, type Lookup, PROTOTYPE_NAMES } from "./state.js";

type MaybeNode = Node | null | undefined;

export function stableBinding(state: InheritedKeyState, node: MaybeNode) {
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

export function sameStableValue(
  state: InheritedKeyState,
  left: MaybeNode,
  right: MaybeNode,
): boolean {
  left = expression(left, true);
  right = expression(right, true);
  if (!left || !right || left.type !== right.type) return false;
  if (left.type === "Identifier") {
    const binding = stableBinding(state, left);
    return !!binding && binding === stableBinding(state, right);
  }
  if (left.type === "Literal") return right.type === "Literal" && left.value === right.value;
  return (
    left.type === "MemberExpression" &&
    right.type === "MemberExpression" &&
    !left.computed &&
    !right.computed &&
    left.object.type === "Identifier" &&
    left.property.name === right.property.name &&
    !state.evidence.propertyWritten(left.object.name, left.property.name) &&
    sameStableValue(state, left.object, right.object)
  );
}

export function globalPath(state: InheritedKeyState, node: MaybeNode, path: string): boolean {
  if (calleeText(node) !== path) return false;
  let root = expression(node);
  while (root?.type === "MemberExpression") root = expression(root.object);
  return root?.type === "Identifier" && !state.evidence.binding(root);
}

export function ownGuard(
  state: InheritedKeyState,
  node: MaybeNode,
): { record: Node; key: Node } | undefined {
  if (node?.type !== "CallExpression" || node.optional) return;
  if (
    globalPath(state, node.callee, "Object.hasOwn") ||
    globalPath(state, node.callee, "Object.prototype.hasOwnProperty.call")
  ) {
    const [record, key] = node.arguments;
    if (node.arguments.length >= 2) return { record, key };
  }
}

function safeAllowlist(
  state: InheritedKeyState,
  node: MaybeNode,
  method: string,
  use: Node,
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
      (item) =>
        item?.type === "Literal" &&
        (typeof item.value === "number" ||
          (typeof item.value === "string" && !PROTOTYPE_NAMES.includes(item.value))),
    )
  );
}

function allowlistMember(state: InheritedKeyState, reference: Node, method: string): boolean {
  const member = state.evidence.parent(reference);
  const call = member && state.evidence.parent(member);
  return (
    member?.type === "MemberExpression" &&
    member.object === reference &&
    !member.computed &&
    member.property.name === method &&
    call?.type === "CallExpression" &&
    call.callee === member
  );
}

function guardMatches(state: InheritedKeyState, test: MaybeNode, lookup: Lookup): boolean {
  const guard = ownGuard(state, test);
  if (guard)
    return (
      sameStableValue(state, guard.record, lookup.record) &&
      sameStableValue(state, guard.key, lookup.key)
    );
  if (test?.type === "CallExpression" && arrayGuard(state, test) && lookup.kind === "read") {
    const read = expression(test.arguments.at(0));
    return (
      read?.type === "MemberExpression" &&
      read.computed &&
      sameStableValue(state, read.object, lookup.record) &&
      sameStableValue(state, read.property, lookup.key)
    );
  }
  if (test?.type !== "CallExpression") return false;
  const callee = expression(test.callee);
  if (callee.type !== "MemberExpression" || callee.computed) return false;
  const method = callee.property.name;
  return (
    ["includes", "has"].includes(method) &&
    sameStableValue(state, test.arguments[0], lookup.key) &&
    safeAllowlist(state, callee.object, method, test)
  );
}

function implies(
  node: MaybeNode,
  truth: boolean,
  match: (test: Node, truth: boolean) => boolean,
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

export function canCarryGuard(node: MaybeNode): boolean {
  const value = expression(node, true);
  if (value?.type === "Literal" || value?.type === "Identifier") return true;
  if (value?.type === "UnaryExpression" && ["!", "typeof"].includes(value.operator))
    return canCarryGuard(value.argument);
  return (
    (value?.type === "BinaryExpression" || value?.type === "LogicalExpression") &&
    ["===", "!==", "&&", "||"].includes(value.operator) &&
    canCarryGuard(value.left) &&
    canCarryGuard(value.right)
  );
}

function exits(node: MaybeNode): boolean {
  if (node?.type === "BlockStatement" && node.body.length === 1) return exits(node.body[0]);
  return (
    node?.type === "ReturnStatement" ||
    node?.type === "ThrowStatement" ||
    node?.type === "ContinueStatement" ||
    node?.type === "BreakStatement"
  );
}

function primitiveKey(state: InheritedKeyState, node: Node): boolean {
  let value = expression(node, true);
  while (value.type === "Identifier") {
    const binding = state.evidence.binding(value);
    if (binding?.kind !== "const" || binding.written || binding.node.start >= value.start)
      return false;
    const init = expression(binding.init, true);
    if (!init || init.start >= value.start) return false;
    if (init.type === "TemplateLiteral") return true;
    value = init;
  }
  return canCoerceWithoutEffects(value);
}

function effectFreeHasOwn(state: InheritedKeyState, node: Node) {
  if (
    node.type !== "CallExpression" ||
    node.optional ||
    node.arguments.length !== 2 ||
    !globalPath(state, node.callee, "Object.hasOwn")
  )
    return;
  const [record, key] = node.arguments;
  if (canCarryGuard(record) && primitiveKey(state, key)) return { record, key };
}

function readsOwnDataProperty(
  state: InheritedKeyState,
  guard: { record: Node; key: Node },
  node: Node,
): boolean {
  const read = expression(node, true);
  if (
    read.type !== "MemberExpression" ||
    !read.computed ||
    !sameStableValue(state, guard.record, read.object) ||
    !sameStableValue(state, guard.key, read.property)
  )
    return false;
  const record = stableBinding(state, guard.record);
  const init = expression(record?.init, true);
  return (
    record?.kind === "const" &&
    record.owner.type !== "Program" &&
    record.node.start < guard.record.start &&
    init?.type === "ObjectExpression" &&
    init.properties.every(
      (property) =>
        property.type === "SpreadElement" || (property.kind === "init" && !property.computed),
    ) &&
    state.evidence
      .references(record.node)
      .every(
        (reference) =>
          reference === expression(guard.record, true) ||
          reference === expression(read.object, true),
      )
  );
}

function canCarryGuardThroughInitializer(state: InheritedKeyState, init: Node): boolean {
  const value = expression(init, true);
  if (value.type !== "ConditionalExpression")
    return (
      value.type === "Literal" || value.type === "Identifier" || !!effectFreeHasOwn(state, value)
    );
  const guard = effectFreeHasOwn(state, expression(value.test, true));
  return (
    guard !== undefined &&
    (readsOwnDataProperty(state, guard, value.consequent) || canCarryGuard(value.consequent)) &&
    canCarryGuard(value.alternate)
  );
}

function canCarryGuardPastDeclarator(
  state: InheritedKeyState,
  declaration: NodeOf<"VariableDeclarator">,
): boolean {
  return (
    declaration.id.type === "Identifier" &&
    (!declaration.init || canCarryGuardThroughInitializer(state, declaration.init))
  );
}

function canCarryGuardPastStatement(state: InheritedKeyState, statement: Node): boolean {
  return (
    statement.type === "EmptyStatement" ||
    (statement.type === "ExpressionStatement" && localUpdate(statement.expression)) ||
    (statement.type === "VariableDeclaration" &&
      ["const", "let"].includes(statement.kind) &&
      statement.declarations.every((declaration) =>
        canCarryGuardPastDeclarator(state, declaration),
      ))
  );
}

function safePrefix<T extends Node | null>(
  siblings: T[],
  child: Node,
  safe: (node: T) => boolean = canCarryGuard,
): boolean {
  const index = siblings.findIndex((sibling) => sibling === child);
  return index >= 0 && siblings.slice(0, index).every(safe);
}

function canCoerceWithoutEffects(node: MaybeNode): boolean {
  const value = expression(node, true);
  return value?.type === "Literal" && !("regex" in value);
}

function canCarryGuardPastProperty(property: Node): boolean {
  return (
    property.type === "Property" &&
    (!property.computed || canCoerceWithoutEffects(property.key)) &&
    (property.method || property.kind !== "init" || canCarryGuard(property.value))
  );
}

function canCarryGuardInto(state: InheritedKeyState, parent: Node, child: Node): boolean {
  switch (parent.type) {
    case "VariableDeclaration":
      return (
        parent.declarations[0] === child ||
        (["const", "let", "var"].includes(parent.kind) &&
          safePrefix(parent.declarations, child, (declaration) =>
            canCarryGuardPastDeclarator(state, declaration),
          ))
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
        (parent.right === child && expression(parent.left, true).type === "Identifier")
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
  node: Node,
  match: (test: Node, truth: boolean) => boolean,
  stableSubject = false,
  matchStatement?: (statement: Node) => boolean,
): boolean {
  const owner = state.evidence.owner(node);
  for (let current = node; current !== owner;) {
    const parent = state.evidence.parent(current);
    if (!parent || parent === owner) break;
    if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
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
    if (parent.type === "BlockStatement" || parent.type === "Program") {
      const body: readonly Node[] = parent.body;
      const index = body.indexOf(current);
      if (index < 0) return false;
      for (let offset = index - 1; offset >= 0; offset--) {
        const previous = body[offset];
        if (matchStatement?.(previous)) return true;
        if (canCarryGuardPastStatement(state, previous)) continue;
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
    } else if (!stableSubject && !canCarryGuardInto(state, parent, current)) return false;
    current = parent;
  }
  return false;
}

function findDeclaration(
  state: InheritedKeyState,
  key: Node,
  record: Node,
  depth = 0,
): NodeOf<"VariableDeclaration"> | undefined {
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
  const declaration = declarator && state.evidence.parent(declarator);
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
    declaration.declarations
      .slice(index + 1)
      .every((declaration) => canCarryGuardPastDeclarator(state, declaration))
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
  node: Node,
  kind: "in" | "read",
  record: Node,
  key: Node,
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
