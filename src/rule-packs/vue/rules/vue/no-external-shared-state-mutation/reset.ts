import type { ScopeVariable, ScriptScope } from "../../../../../core/internal/script-scope.js";
import {
  assignmentOf,
  memberName,
  ownPropertyName,
  type LocalStateWrite,
} from "../../../../../core/internal/shared-state-writes.js";
import { parentIndex } from "../../../../../core/internal/shared-state-sources.js";
import {
  isNode,
  scopeNode,
  TYPE_WRAPPERS,
  unwrapExpression,
  type Node,
} from "../../../../../core/ast.js";
import { scopeAstNode } from "../vue-api.js";

type ParentOf = (node: Node) => Node | undefined;

const NON_REPLAYABLE_RESET_NODES = new Set<string>([
  "AssignmentExpression",
  "AwaitExpression",
  "CallExpression",
  "NewExpression",
  "Super",
  "TaggedTemplateExpression",
  "ThisExpression",
  "UpdateExpression",
  "YieldExpression",
]);

/** Whether the write puts back the value `initial` gave the state, so it is a reset and not an action. */
export function restoresInitialValue(
  scope: ScriptScope,
  initial: Node | undefined,
  write: LocalStateWrite,
  text: string,
): boolean {
  const matches = (expected: Node | undefined, value: Node | undefined) => {
    const left = unwrapExpression(expected, TYPE_WRAPPERS);
    const right = unwrapExpression(value, TYPE_WRAPPERS);
    return (
      !!left &&
      !!right &&
      text.slice(...scopeAstNode(left).range) === text.slice(...scopeAstNode(right).range) &&
      hasMatchingResetNodes(scope, left, right)
    );
  };
  let written = initial;
  for (const key of write.path) {
    if (key === null) return false;
    written = literalValueAt(written, key);
  }
  const target = written;
  // shared-state-writes types its nodes as any.
  const assignment: Node | undefined = write.assignment;
  const targetNode: Node = write.targetNode;
  const node: Node = write.node;
  if (assignment) {
    return (
      assignment.type === "AssignmentExpression" &&
      assignment.operator === "=" &&
      matches(
        target,
        assignedValue(assignment.left, assignment.right, targetNode, parentIndex(scope)),
      )
    );
  }
  return (
    node.type === "CallExpression" &&
    node.arguments.at(0) === targetNode &&
    node.arguments.slice(1).every((argument) => {
      const source = unwrapExpression(argument, TYPE_WRAPPERS);
      return (
        source.type === "ObjectExpression" &&
        source.properties.every((property) => {
          const key = ownPropertyName(property);
          return (
            key !== null &&
            key !== "__proto__" &&
            property.type === "Property" &&
            property.kind === "init" &&
            matches(literalValueAt(target, key), property.value)
          );
        })
      );
    })
  );
}

/** The element or property of an array or object literal at `key`, when the literal pins it down. */
function literalValueAt(node: Node | undefined, key: string): Node | undefined {
  const literal = unwrapExpression(node, TYPE_WRAPPERS);
  if (literal?.type === "ArrayExpression" && /^(?:0|[1-9]\d*)$/.test(key)) {
    const index = Number(key);
    if (index >= literal.elements.length) return undefined;
    if (literal.elements.slice(0, index + 1).some((item) => item?.type === "SpreadElement"))
      return undefined;
    return literal.elements.at(index) ?? undefined;
  }
  if (literal?.type !== "ObjectExpression") return undefined;
  const property = literal.properties.findLast((entry) => {
    const name = ownPropertyName(entry);
    return name === null || name === key;
  });
  if (
    property?.type === "Property" &&
    property.kind === "init" &&
    ownPropertyName(property) === key
  )
    return property.value;
  return undefined;
}

/** The part of `source` that destructuring `pattern` binds to `target`, when `source` is a literal. */
function assignedValue(
  pattern: Node,
  source: Node | undefined,
  target: Node,
  parentOf: ParentOf,
): Node | undefined {
  const path: Array<{ key: string; array?: true }> = [];
  for (let child = target; child !== pattern;) {
    const parent = parentOf(child);
    if (parent?.type === "ArrayPattern") {
      path.push({
        key: String(parent.elements.findIndex((element) => element === child)),
        array: true,
      });
      child = parent;
    } else if (parent?.type === "Property") {
      const owner = parentOf(parent);
      const key = ownPropertyName(parent);
      if (owner?.type !== "ObjectPattern" || key === null) return undefined;
      path.push({ key });
      child = owner;
    } else return undefined;
  }
  let value = source;
  for (const { key, array } of path.reverse()) {
    if (array && unwrapExpression(value, TYPE_WRAPPERS)?.type !== "ArrayExpression")
      return undefined;
    value = literalValueAt(value, key);
  }
  return value;
}

function hasMatchingResetNodes(scope: ScriptScope, initial: unknown, value: unknown): boolean {
  if (!isNode(initial) || !isNode(value)) return initial === value;
  if (initial.type !== value.type || NON_REPLAYABLE_RESET_NODES.has(initial.type)) return false;
  if (initial.type === "MemberExpression") {
    const binding = matchingBinding(scope, memberRoot(initial), memberRoot(value));
    return !!binding && hasOnlyLiteralMemberReads(scope, binding);
  }
  if (initial.type === "Identifier") {
    const reference = scope.references.get(initial);
    const other = scope.references.get(value);
    if (!reference?.isValueReference && !other?.isValueReference) return true;
    if (
      initial.name === "undefined" &&
      reference &&
      other &&
      !reference.resolved &&
      !other.resolved
    )
      return true;
    const binding = matchingBinding(scope, initial, value);
    return !!binding && isStaticPrimitive(constInitializer(binding));
  }
  return (scope.visitorKeys[initial.type] ?? []).every((key) => {
    const child: unknown = Reflect.get(initial, key);
    const other: unknown = Reflect.get(value, key);
    return Array.isArray(child)
      ? Array.isArray(other) &&
          child.length === other.length &&
          child.every((entry, index) => hasMatchingResetNodes(scope, entry, other.at(index)))
      : hasMatchingResetNodes(scope, child, other);
  });
}

function memberRoot(node: Node | undefined): Node | undefined {
  let root = node;
  while (root?.type === "MemberExpression") root = unwrapExpression(root.object, TYPE_WRAPPERS);
  return root;
}

function matchingBinding(
  scope: ScriptScope,
  initial: Node | undefined,
  value: Node | undefined,
): ScopeVariable | undefined {
  const variable = scope.references.get(initial)?.resolved;
  if (variable && variable === scope.references.get(value)?.resolved) return variable;
  return undefined;
}

/** The initializer of a `const` binding that nothing reassigns. */
function constInitializer(variable: ScopeVariable): Node | undefined {
  const definition = variable.defs.length === 1 ? variable.defs.at(0) : undefined;
  if (
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.id.type === "Identifier" &&
    !variable.references.some((reference) => reference.isWrite() && !reference.init)
  )
    return unwrapExpression(scopeNode(definition.node.init), TYPE_WRAPPERS);
  return undefined;
}

function isStaticPrimitive(node: Node | undefined): boolean {
  const value = unwrapExpression(node, TYPE_WRAPPERS);
  if (value?.type === "Literal") return !("regex" in value);
  if (value?.type === "TemplateLiteral") return value.expressions.length === 0;
  if (value?.type !== "UnaryExpression" || (value.operator !== "+" && value.operator !== "-"))
    return false;
  const argument = unwrapExpression(value.argument, TYPE_WRAPPERS);
  return (
    argument.type === "Literal" &&
    (typeof argument.value === "number" ||
      (value.operator === "-" && typeof argument.value === "bigint"))
  );
}

/** Whether every read of the `const` goes through literal members and ends at a primitive. */
function hasOnlyLiteralMemberReads(scope: ScriptScope, variable: ScopeVariable): boolean {
  const initial = constInitializer(variable);
  if (!initial) return false;
  const parentOf: ParentOf = parentIndex(scope);
  const declaration = scopeNode(variable.defs.at(0)?.parent);
  if (declaration && parentOf(declaration)?.type === "ExportNamedDeclaration") return false;
  return variable.references.every((reference) => {
    if (reference.init || !reference.isValueReference) return true;
    let node = scopeNode(reference.identifier);
    let value: Node | undefined = initial;
    let parent = parentOf(node);
    while (parent) {
      if (parent.type === "MemberExpression" && parent.object === node) {
        const key = memberName(parent);
        if (key === null) return false;
        value = literalValueAt(value, key);
      } else if (unwrapExpression(parent, TYPE_WRAPPERS) === parent) break;
      node = parent;
      parent = parentOf(node);
    }
    return (
      isStaticPrimitive(value) &&
      !assignmentOf(node, parentOf) &&
      parent?.type !== "UpdateExpression" &&
      !(parent?.type === "UnaryExpression" && parent.operator === "delete")
    );
  });
}
