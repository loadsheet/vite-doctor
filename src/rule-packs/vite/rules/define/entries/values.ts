import type {
  BindingProperty,
  CallExpression,
  ConditionalExpression,
  Expression,
  ObjectExpression,
  ObjectProperty,
  ObjectPropertyKind,
} from "oxc-parser";
import {
  TYPE_AND_PARENS,
  unwrapExpression,
  propertyKey,
  propertyKeyOrIndex,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import { memberPath } from "../../shared.js";
import { visitReturnValues } from "../control-flow.js";
import {
  type DefineEntry,
  type EntriesState,
  type EntriesRebinding,
  type MaybeNode,
  arrayNode,
  conditionalNode,
  entriesBindThis,
  entriesInitializerKey,
  entriesNullish,
  entriesRestoreBindings,
  nullComparison,
  objectNode,
  propertyWithValue,
  spreadNode,
  voidNode,
  withBranches,
} from "./state.js";

type GetterProperty = ObjectProperty & { kind: "get"; value: NodeOf<"FunctionExpression"> };

/** An object property `get name() {}`. */
export function isGetter(property: ObjectPropertyKind): property is GetterProperty {
  return (
    property.type === "Property" &&
    property.kind === "get" &&
    property.value.type === "FunctionExpression"
  );
}

/** A getter's return values, resolved; `receiver` becomes its `this`. */
export function entriesPropertyValues(
  state: EntriesState,
  property: ObjectProperty,
  receiver?: Node,
): Node[] {
  if (!isGetter(property)) return [property.value];
  const previous: EntriesRebinding = new Map();
  if (receiver) entriesBindThis(state, property.value.body, receiver, previous, false);
  const values: Node[] = [];
  visitReturnValues(property.value.body, (value) => {
    const resolved = entriesResolve(state, value);
    if (resolved) values.push(resolved);
  });
  entriesRestoreBindings(state, previous);
  return values;
}

/** A getter as the plain property its return values add up to; any other property as it is. */
export function entriesEffectiveProperty(
  state: EntriesState,
  property: ObjectProperty,
): ObjectProperty;
export function entriesEffectiveProperty(
  state: EntriesState,
  property: ObjectPropertyKind,
): ObjectPropertyKind;
export function entriesEffectiveProperty(
  state: EntriesState,
  property: ObjectPropertyKind,
): ObjectPropertyKind {
  if (!isGetter(property)) return property;
  const values: Node[] = [];
  const undefinedValue = voidNode();
  state.mergedNodes.add(undefinedValue);
  const onUndefined = () => values.push(undefinedValue);
  const push = (value: Node | null | undefined) => {
    if (value) values.push(value);
  };
  if (
    !visitReturnValues(
      property.value.body,
      (value) => push(entriesResolve(state, value)),
      onUndefined,
    )
  )
    onUndefined();
  const value = values.reduce<Node | undefined>((consequent, alternate) => {
    if (!consequent) return alternate;
    const alternative = conditionalNode(consequent, alternate);
    state.mergedNodes.add(alternative);
    return alternative;
  }, undefined);
  return value ? propertyWithValue(property, value) : property;
}

function entriesMergeObjects(
  state: EntriesState,
  base: ObjectExpression,
  override: ObjectExpression,
): ObjectExpression {
  const effective = (object: ObjectExpression) =>
    new Map<string | ObjectPropertyKind, ObjectPropertyKind>(
      entriesReadOptions(state, object).map((property) => [
        entriesKeyOf(state, property) ?? property,
        entriesEffectiveProperty(state, property),
      ]),
    );
  const properties = effective(base);
  for (const [key, property] of effective(override)) {
    if (
      property.type === "Property" &&
      property.kind === "init" &&
      entriesAbsent(state, entriesResolve(state, property.value))
    )
      continue;
    const previous = properties.get(key);
    const merged =
      previous?.type === "Property" &&
      previous.kind === "init" &&
      property.type === "Property" &&
      property.kind === "init"
        ? entriesMergeValue(state, previous.value, property.value)
        : undefined;
    properties.set(
      key,
      property.type === "Property" && merged ? propertyWithValue(property, merged) : property,
    );
  }
  return objectNode([...properties.values()]);
}

/** Whether a resolved value is missing or is `null`, `undefined` or `void ...`. */
function entriesAbsent(state: EntriesState, node: MaybeNode): boolean {
  return !node || entriesNullish(state, node);
}

const MERGEABLE_OVERRIDES: ReadonlySet<string> = new Set([
  "Literal",
  "ObjectExpression",
  "ArrayExpression",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "TemplateLiteral",
  "BinaryExpression",
  "UnaryExpression",
]);

/**
 * Merges two define values the way a later config overrides an earlier one: a missing override
 * keeps the base, objects merge by key, arrays concatenate, and an unknown override becomes a
 * conditional of both.
 */
function entriesMergeValue(
  state: EntriesState,
  baseInput: MaybeNode,
  overrideInput: MaybeNode,
): MaybeNode {
  const base = entriesResolve(state, baseInput);
  const override = entriesResolve(state, overrideInput);
  if (!override || entriesNullish(state, override)) return base;
  if (!base || entriesNullish(state, base)) return override;
  return entriesMergeResolved(state, base, override);
}

/** `entriesMergeValue` for an `override` that is already resolved and not nullish. */
function entriesMergeBranch(state: EntriesState, base: MaybeNode, override: Node): Node {
  const resolved = entriesResolve(state, base);
  return !resolved || entriesNullish(state, resolved)
    ? override
    : entriesMergeResolved(state, resolved, override);
}

/** `entriesMergeValue` for a `base` that is already resolved and not nullish. */
function entriesMergeOnto(state: EntriesState, base: Node, overrideInput: MaybeNode): Node {
  const override = entriesResolve(state, overrideInput);
  return !override || entriesNullish(state, override)
    ? base
    : entriesMergeResolved(state, base, override);
}

function entriesMergeResolved(state: EntriesState, base: Node, override: Node): Node {
  let result: Node;
  if (base.type === "ConditionalExpression" && state.mergedNodes.has(base)) {
    result = withBranches(
      base,
      entriesMergeBranch(state, base.consequent, override),
      entriesMergeBranch(state, base.alternate, override),
    );
  } else if (override.type === "ConditionalExpression" && state.mergedNodes.has(override)) {
    result = withBranches(
      override,
      entriesMergeOnto(state, base, override.consequent),
      entriesMergeOnto(state, base, override.alternate),
    );
  } else if (!MERGEABLE_OVERRIDES.has(override.type)) {
    result = conditionalNode(base, override);
  } else if (base.type === "ArrayExpression" || override.type === "ArrayExpression") {
    result = arrayNode([
      ...(base.type === "ArrayExpression" ? base.elements : [base]),
      ...(override.type === "ArrayExpression" ? override.elements : [override]),
    ]);
  } else if (base.type === "ObjectExpression" && override.type === "ObjectExpression") {
    result = entriesMergeObjects(state, base, override);
  } else return override;
  state.mergedNodes.add(result);
  return result;
}

function entriesTraceValues(
  state: EntriesState,
  node: MaybeNode,
): Array<{ rawValue: string; valueStart: number }> {
  if (!node) return [];
  if (!state.mergedNodes.has(node))
    return [{ rawValue: state.text.slice(node.start, node.end), valueStart: node.start }];
  if (node.type === "UnaryExpression" && node.operator === "void") return [];
  if (node.type === "ConditionalExpression")
    return [
      ...entriesTraceValues(state, node.consequent),
      ...entriesTraceValues(state, node.alternate),
    ];
  if (node.type === "ArrayExpression")
    return node.elements.flatMap((element) => entriesTraceValues(state, element));
  if (node.type === "ObjectExpression")
    return node.properties.flatMap((property) =>
      property.type === "Property"
        ? [...entriesTraceValues(state, property.key), ...entriesTraceValues(state, property.value)]
        : entriesTraceValues(state, property.argument),
    );
  return [];
}

export function entriesMergeEntries(
  state: EntriesState,
  base: DefineEntry[],
  override: DefineEntry[],
): DefineEntry[] {
  const result = new Map(base.map((entry) => [entry.key, entry]));
  for (const entry of override) {
    if (entriesAbsent(state, entriesResolve(state, entry.valueNode))) continue;
    const previous = result.get(entry.key);
    if (!previous) result.set(entry.key, entry);
    else {
      const valueNode = entriesMergeValue(state, previous.valueNode, entry.valueNode);
      if (!valueNode) continue;
      result.set(entry.key, {
        ...entry,
        valueNode,
        traceValues: entriesTraceValues(state, valueNode),
        rawValue: state.mergedNodes.has(valueNode)
          ? valueNode.type === "ArrayExpression"
            ? "[]"
            : "{}"
          : state.text.slice(valueNode.start, valueNode.end),
        valueStart: valueNode.start,
      });
    }
  }
  return [...result.values()];
}

/** The node inside a TypeScript wrapper such as `as T` or `!`. */
export function entriesTypeWrapped(node: Node): Node | undefined {
  switch (node.type) {
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "TSTypeAssertion":
    case "TSInstantiationExpression":
      return node.expression;
    default:
      return undefined;
  }
}

/** The node inside a type wrapper or parentheses, which `entriesResolve` steps through. */
function wrappedExpression(node: Node): Node | undefined {
  return node.type === "ParenthesizedExpression" ? node.expression : entriesTypeWrapped(node);
}

/** The `a.b` a call's callee spells, past type wrappers and parentheses. */
export function entriesCalleeMember(node: CallExpression): NodeOf<"MemberExpression"> | undefined {
  const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
  return callee.type === "MemberExpression" ? callee : undefined;
}

/** `Object.assign(a, b)` with only object arguments, as the object `{ ...a, ...b }`. */
function entriesObjectAssign(
  state: EntriesState,
  node: CallExpression,
  visited: Set<Node>,
): ObjectExpression | undefined {
  const callee = entriesCalleeMember(node);
  if (
    !callee ||
    memberPath(node.callee) !== "Object.assign" ||
    state.bindingKeys.get(callee.object.start) !== "global:Object" ||
    node.arguments.length === 0
  )
    return undefined;
  const properties = [];
  for (const argument of node.arguments) {
    if (
      argument.type === "SpreadElement" ||
      entriesResolve(state, argument, new Set(visited))?.type !== "ObjectExpression"
    )
      return undefined;
    properties.push(spreadNode(argument));
  }
  return objectNode(properties);
}

/**
 * The static name of a member's property: `a.b`, `a["b"]` and ``a[`b`]`` give `b`. A computed
 * property resolves through `visited` first.
 */
export function entriesMemberKey(
  state: EntriesState,
  node: NodeOf<"MemberExpression">,
  visited = new Set<Node>(),
): string | undefined {
  if (!node.computed) return propertyKey(node.property, false);
  const property = entriesResolve(state, node.property, visited);
  if (property?.type === "Literal") return String(property.value);
  if (property?.type === "TemplateLiteral" && property.expressions.length === 0)
    return property.quasis[0].value.cooked ?? undefined;
}

/** The node `a.b` reads, when `a` and `b` resolve; `undefined` when they do not. */
function entriesResolveMember(
  state: EntriesState,
  node: NodeOf<"MemberExpression">,
  visited: Set<Node>,
): { value: MaybeNode } | undefined {
  const object = entriesResolve(state, node.object, new Set(visited));
  const key = entriesMemberKey(state, node, new Set(visited));
  if (key === undefined) return undefined;
  if (object?.type === "ObjectExpression") {
    const match = entriesReadOptions(state, object).findLast(
      (item) => item.type === "SpreadElement" || entriesKeyOf(state, item) === key,
    );
    return match?.type === "Property" && match.kind === "init" ? { value: match.value } : undefined;
  }
  if (
    object?.type === "ArrayExpression" &&
    !object.elements.some((item) => item?.type === "SpreadElement")
  ) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= 2 ** 32 - 1 || String(index) !== key)
      return undefined;
    return { value: object.elements[index] };
  }
  return undefined;
}

/**
 * Follows type wrappers, parentheses, sequence expressions, aliases, `Object.assign` and member
 * reads to the node a value stands for. `visited` stops cycles.
 */
export function entriesResolve(
  state: EntriesState,
  input: MaybeNode,
  visited = new Set<Node>(),
): MaybeNode {
  let node = input;
  while (node && !visited.has(node)) {
    visited.add(node);
    const inner = wrappedExpression(node);
    if (inner) node = inner;
    else if (node.type === "SequenceExpression") node = node.expressions.at(-1);
    else if (node.type === "Identifier" || node.type === "ThisExpression") {
      const key = entriesInitializerKey(state, node);
      if (key === undefined) break;
      node = state.nodesByRange.get(key);
    } else if (node.type === "CallExpression") {
      const assigned = entriesObjectAssign(state, node, visited);
      if (!assigned) break;
      node = assigned;
    } else if (node.type === "MemberExpression") {
      const member = entriesResolveMember(state, node, visited);
      if (!member) break;
      node = member.value;
    } else break;
  }
  return node;
}

export function entriesKeyOf(
  state: EntriesState,
  property: ObjectPropertyKind | BindingProperty,
): string | undefined {
  if (property.type !== "Property") return;
  if (!property.computed) return propertyKeyOrIndex(property.key, false);
  const key = entriesResolve(state, property.key);
  if (key?.type === "TemplateLiteral" && key.expressions.length === 0)
    return key.quasis[0].value.cooked ?? undefined;
  return propertyKeyOrIndex(key, true);
}

/** The properties of an object, with the properties of resolvable object spreads inlined. */
export function entriesReadOptions(
  state: EntriesState,
  input: MaybeNode,
  visited = new Set<Node>(),
): ObjectPropertyKind[] {
  const node = entriesResolve(state, input);
  if (node?.type !== "ObjectExpression" || visited.has(node)) return [];
  visited.add(node);
  const options = node.properties.flatMap((option) =>
    option.type === "SpreadElement" &&
    entriesResolve(state, option.argument)?.type === "ObjectExpression"
      ? entriesReadOptions(state, option.argument, visited)
      : [option],
  );
  visited.delete(node);
  return options;
}

/** `a ? b : c` itself, or `a || b`, `a && b` and `a ?? b` as the conditional they mean. */
export function entriesConditional(
  state: EntriesState,
  input: MaybeNode,
): ConditionalExpression | undefined {
  const node = entriesResolve(state, input);
  if (node?.type === "ConditionalExpression") return node;
  if (node?.type !== "LogicalExpression") return undefined;
  const left = entriesResolve(state, node.left);
  if (node.operator === "??") {
    if (left && entriesNullish(state, left)) return conditionalNode(node.right, node.left, true);
    if (left?.type === "Literal") return conditionalNode(node.left, node.right, true);
  }
  return conditionalNode(
    node.operator === "||" ? node.left : node.right,
    node.operator === "||" ? node.right : node.left,
    node.operator === "??" ? nullComparison(node.left) : node.left,
  );
}

/** An object with a conditional spread as that conditional of two spread-free objects. */
export function entriesExpandSpread(
  state: EntriesState,
  node: MaybeNode,
): ConditionalExpression | undefined {
  if (node?.type !== "ObjectExpression") return undefined;
  const properties = entriesReadOptions(state, node);
  for (const [index, property] of properties.entries()) {
    if (property.type !== "SpreadElement") continue;
    const branch = entriesConditional(state, property.argument);
    if (!branch) continue;
    const withSpreadArgument = (argument: Expression) => ({
      ...node,
      properties: properties.map((item, offset) =>
        offset === index ? { ...property, argument } : item,
      ),
    });
    return {
      ...branch,
      consequent: withSpreadArgument(branch.consequent),
      alternate: withSpreadArgument(branch.alternate),
    };
  }
  return undefined;
}
