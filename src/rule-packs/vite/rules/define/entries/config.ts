import type {
  ArrayPattern,
  BindingPattern,
  BindingRestElement,
  CallExpression,
  ConditionalExpression,
  Expression,
  MemberExpression,
  ObjectExpression,
  ObjectPattern,
  ObjectProperty,
  ParamPattern,
} from "oxc-parser";
import type { Node } from "../../../../../core/ast.js";
import { memberPath } from "../../shared.js";
import { visitReturnValues } from "../control-flow.js";
import {
  type DefineEntry,
  type EntriesState,
  type ConfigAlternative,
  type EntriesRebinding,
  type MaybeNode,
  arrayNode,
  entriesBindThis,
  entriesEmpty,
  entriesInitializerKey,
  entriesRegisterNode,
  entriesRestoreBindings,
  entriesUndefined,
  objectNode,
  propertyWithValue,
  withBranches,
} from "./state.js";
import {
  entriesCalleeMember,
  entriesConditional,
  entriesEffectiveProperty,
  entriesExpandSpread,
  entriesKeyOf,
  entriesMemberKey,
  entriesMergeEntries,
  entriesPropertyValues,
  entriesReadOptions,
  entriesResolve,
  entriesTypeWrapped,
  isGetter,
} from "./values.js";

/** The configs a define value can come from, with the conditions each one needs. */
export function entriesReadConfig(state: EntriesState, input: MaybeNode): ConfigAlternative[] {
  const node = entriesResolve(state, input);
  if (!node || state.seen.has(node)) return entriesEmpty();
  state.seen.add(node);
  try {
    return entriesReadNode(state, node);
  } finally {
    state.seen.delete(node);
  }
}

function isPromiseResolve(state: EntriesState, node: CallExpression): boolean {
  const callee = entriesCalleeMember(node);
  return (
    !!callee &&
    memberPath(node.callee) === "Promise.resolve" &&
    !state.shadowedPromises.has(callee.object.start)
  );
}

function entriesReadNode(state: EntriesState, node: Node): ConfigAlternative[] {
  if (node.type === "MemberExpression") return entriesReadMember(state, node);
  if (
    node.type === "CallExpression" &&
    state.mergeHelpers.has(entriesResolve(state, node.callee)?.start ?? Number.NaN)
  )
    return entriesReadMergeCall(state, node);
  if (node.type === "CallExpression" && state.localCalls.has(node.start))
    return entriesReadLocalCall(state, node);
  if (node.type === "AwaitExpression") return entriesReadConfig(state, node.argument);
  if (
    node.type === "CallExpression" &&
    (state.configHelpers.has(entriesResolve(state, node.callee)?.start ?? Number.NaN) ||
      isPromiseResolve(state, node))
  )
    return entriesReadConfig(state, node.arguments[0]);
  if (
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration"
  ) {
    if (!node.body) return entriesEmpty();
    if (node.body.type !== "BlockStatement") return entriesReadConfig(state, node.body);
    const alternatives: ConfigAlternative[] = [];
    visitReturnValues(node.body, (value) => alternatives.push(...entriesReadConfig(state, value)));
    return alternatives.length ? alternatives : entriesEmpty();
  }
  if (node.type === "LogicalExpression")
    return entriesReadConfig(state, entriesConditional(state, node));
  if (node.type === "ConditionalExpression") return entriesReadConditional(state, node);
  if (node.type === "ObjectExpression") return entriesReadObject(state, node);
  return entriesEmpty();
}

function entriesReadMember(state: EntriesState, node: MemberExpression): ConfigAlternative[] {
  const key = entriesMemberKey(state, node);
  if (key === undefined) return entriesEmpty();
  return entriesProjectMember(state, node, key, node.object);
}

function entriesProjectMember(
  state: EntriesState,
  node: MemberExpression,
  key: string,
  object: Expression,
): ConfigAlternative[] {
  const value = entriesResolve(state, object);
  if (!value || state.seen.has(value)) return entriesEmpty();
  state.seen.add(value);
  try {
    if (value.type === "ConditionalExpression")
      return entriesReadConfig(
        state,
        withBranches(
          value,
          { ...node, object: value.consequent },
          { ...node, object: value.alternate },
        ),
      );
    if (value.type !== "ObjectExpression") return entriesEmpty();
    const alternatives: ConfigAlternative[] = [];
    for (const option of entriesReadOptions(state, value).toReversed()) {
      if (option.type === "SpreadElement") {
        alternatives.push(...entriesReadConfig(state, { ...node, object: option.argument }));
      } else if (entriesKeyOf(state, option) === key) {
        if (isGetter(option)) {
          const previous: EntriesRebinding = new Map();
          entriesBindThis(state, option.value.body, value, previous, false);
          try {
            alternatives.push(...entriesReadConfig(state, option.value));
          } finally {
            entriesRestoreBindings(state, previous);
          }
        } else if (option.kind === "init")
          alternatives.push(...entriesReadConfig(state, option.value));
        break;
      }
    }
    return alternatives.length ? alternatives : entriesEmpty();
  } finally {
    state.seen.delete(value);
  }
}

function entriesReadMergeCall(state: EntriesState, node: CallExpression): ConfigAlternative[] {
  const left = entriesReadConfig(state, node.arguments[0]);
  const right = entriesReadConfig(state, node.arguments[1]);
  return left.flatMap((base) =>
    right.flatMap((override) => {
      if (
        [...base.predicates].some(
          ([key, value]) => override.predicates.has(key) && override.predicates.get(key) !== value,
        )
      )
        return [];
      return [
        {
          entries: entriesMergeEntries(state, base.entries, override.entries),
          predicates: new Map([...base.predicates, ...override.predicates]),
        },
      ];
    }),
  );
}

/** `args` with every spread of a resolvable array replaced by that array's elements. */
function entriesExpandArguments(
  state: EntriesState,
  args: readonly MaybeNode[],
  seen = new Set<Node>(),
): MaybeNode[] {
  return args.flatMap((argument) => {
    if (argument?.type !== "SpreadElement") return [argument];
    const value = entriesResolve(state, argument.argument);
    if (value?.type !== "ArrayExpression" || seen.has(value)) return [argument];
    return entriesExpandArguments(state, value.elements, new Set([...seen, value]));
  });
}

type Pattern = BindingPattern | BindingRestElement | ParamPattern;

/** Points the names `pattern` declares at the parts of `input` they receive. */
function entriesBindPattern(
  state: EntriesState,
  previous: EntriesRebinding,
  pattern: Pattern,
  input: MaybeNode,
) {
  let value = entriesResolve(state, input);
  if (pattern.type === "AssignmentPattern") {
    if (!value || entriesUndefined(state, value)) value = pattern.right;
    entriesBindPattern(state, previous, pattern.left, value);
  } else if (pattern.type === "Identifier") {
    for (const [position, key] of state.bindingKeys) {
      if (key !== `binding:${pattern.start}`) continue;
      if (!previous.has(position)) previous.set(position, state.initializers.get(position));
      state.initializers.set(position, value ? [[value.start, value.end]] : []);
    }
  } else if (pattern.type === "ObjectPattern") {
    entriesBindObjectPattern(state, previous, pattern, value);
  } else if (pattern.type === "ArrayPattern") {
    entriesBindArrayPattern(state, previous, pattern, value);
  }
}

function entriesBindObjectPattern(
  state: EntriesState,
  previous: EntriesRebinding,
  pattern: ObjectPattern,
  value: MaybeNode,
) {
  const consumed = new Set<string>();
  let unknownConsumed = false;
  for (const property of pattern.properties) {
    if (property.type === "RestElement") {
      if (value?.type !== "ObjectExpression" || unknownConsumed) continue;
      const rest = entriesRegisterNode(
        state,
        objectNode(
          entriesReadOptions(state, value).filter(
            (item) => item.type !== "Property" || !consumed.has(entriesKeyOf(state, item) ?? ""),
          ),
        ),
      );
      entriesBindPattern(state, previous, property.argument, rest);
      continue;
    }
    const key = entriesKeyOf(state, property);
    if (key !== undefined) consumed.add(key);
    else unknownConsumed = true;
    const match =
      key !== undefined && value?.type === "ObjectExpression"
        ? entriesReadOptions(state, value).findLast(
            (item): item is ObjectProperty =>
              item.type === "Property" && entriesKeyOf(state, item) === key,
          )
        : undefined;
    if (match && isGetter(match)) entriesBindThis(state, match.value.body, value, previous, true);
    const projected = match ? entriesEffectiveProperty(state, match).value : undefined;
    if (projected && state.mergedNodes.has(projected)) entriesRegisterNode(state, projected);
    entriesBindPattern(state, previous, property.value, projected);
  }
}

function entriesBindArrayPattern(
  state: EntriesState,
  previous: EntriesRebinding,
  pattern: ArrayPattern,
  value: MaybeNode,
) {
  pattern.elements.forEach((element, index) => {
    if (element?.type === "RestElement" && value?.type === "ArrayExpression") {
      const rest = entriesRegisterNode(
        state,
        arrayNode(entriesExpandArguments(state, value.elements).slice(index)),
      );
      entriesBindPattern(state, previous, element.argument, rest);
    } else if (element)
      entriesBindPattern(
        state,
        previous,
        element,
        value?.type === "ArrayExpression"
          ? entriesExpandArguments(state, value.elements)[index]
          : undefined,
      );
  });
}

/** Reads the config a local function returns, with its parameters bound to the call's arguments. */
function entriesReadLocalCall(state: EntriesState, node: CallExpression): ConfigAlternative[] {
  const callee = entriesResolve(state, node.callee);
  if (
    callee?.type !== "ArrowFunctionExpression" &&
    callee?.type !== "FunctionExpression" &&
    callee?.type !== "FunctionDeclaration"
  )
    return entriesEmpty();
  const previous: EntriesRebinding = new Map();
  const args = entriesExpandArguments(state, node.arguments);
  callee.params.forEach((parameter, index) => {
    if (parameter.type === "RestElement") {
      const value = entriesRegisterNode(state, arrayNode(args.slice(index)));
      entriesBindPattern(state, previous, parameter.argument, value);
    } else entriesBindPattern(state, previous, parameter, args[index]);
  });
  if (callee.type !== "ArrowFunctionExpression" && node.callee.type === "MemberExpression") {
    const receiver = entriesResolve(state, node.callee.object);
    for (const parameter of callee.params)
      entriesBindThis(state, parameter, receiver, previous, false);
    entriesBindThis(state, callee.body, receiver, previous, false);
  }
  try {
    return entriesReadConfig(state, callee);
  } finally {
    entriesRestoreBindings(state, previous);
  }
}

/** The `a ? b : c` branches as alternatives, each tagged with the condition on a binding. */
function entriesReadConditional(
  state: EntriesState,
  node: ConditionalExpression,
): ConfigAlternative[] {
  const test = entriesResolve(state, node.test);
  if (test?.type === "Literal")
    return entriesReadConfig(state, test.value ? node.consequent : node.alternate);
  let predicate: Node = node.test;
  let inverted = false;
  const nullCheck =
    predicate.type === "BinaryExpression" &&
    predicate.operator === "==" &&
    predicate.right.type === "Literal" &&
    predicate.right.value === null
      ? predicate
      : undefined;
  if (nullCheck) predicate = nullCheck.left;
  const visited = new Set<Node>();
  while (!visited.has(predicate)) {
    visited.add(predicate);
    const wrapped = entriesTypeWrapped(predicate);
    if (predicate.type === "UnaryExpression" && predicate.operator === "!") {
      inverted = !inverted;
      predicate = predicate.argument;
    } else if (wrapped) {
      predicate = wrapped;
    } else if (predicate.type === "Identifier") {
      const initializer = entriesInitializerKey(state, predicate);
      const next = initializer === undefined ? undefined : state.nodesByRange.get(initializer);
      if (
        next?.type !== "Identifier" &&
        !(next?.type === "UnaryExpression" && next.operator === "!")
      )
        break;
      predicate = next;
    } else break;
  }
  const binding =
    predicate.type === "Identifier" ? state.bindingKeys.get(predicate.start) : undefined;
  const key = binding && nullCheck ? `nullish:${binding}` : binding;
  return [true, false].flatMap((truth) =>
    entriesReadConfig(state, truth ? node.consequent : node.alternate).flatMap((alternative) => {
      if (!key) return [alternative];
      if (
        alternative.predicates.has(key) &&
        alternative.predicates.get(key) !== (truth !== inverted)
      )
        return [];
      return [
        {
          entries: alternative.entries,
          predicates: new Map([...alternative.predicates, [key, truth !== inverted]]),
        },
      ];
    }),
  );
}

function entriesReadObject(state: EntriesState, node: ObjectExpression): ConfigAlternative[] {
  const expanded = entriesExpandSpread(state, node);
  if (expanded) return entriesReadConfig(state, expanded);
  const option = entriesReadOptions(state, node).findLast(
    (option): option is ObjectProperty =>
      option.type === "Property" && entriesKeyOf(state, option) === "define",
  );
  if (!option) return entriesEmpty();
  if (isGetter(option))
    return entriesPropertyValues(state, option, node).flatMap((value) =>
      entriesReadConfig(state, { ...node, properties: [propertyWithValue(option, value)] }),
    );
  const values = entriesResolve(state, option.value);
  if (values?.type !== "ObjectExpression") return entriesEmpty();
  const expandedValues = entriesExpandSpread(state, values);
  if (expandedValues) {
    const withOptionValue = (value: Node) => ({
      ...node,
      properties: [propertyWithValue(option, value)],
    });
    return entriesReadConfig(
      state,
      withBranches(
        expandedValues,
        withOptionValue(expandedValues.consequent),
        withOptionValue(expandedValues.alternate),
      ),
    );
  }
  return [{ entries: entriesReadDefineProperties(state, values), predicates: new Map() }];
}

function entriesReadDefineProperties(state: EntriesState, values: ObjectExpression): DefineEntry[] {
  const result: DefineEntry[] = [];
  const properties = new Map<string, ObjectProperty>();
  for (const property of entriesReadOptions(state, values)) {
    if (property.type !== "Property") continue;
    const key = entriesKeyOf(state, property);
    if (key !== undefined) properties.set(key, property);
  }
  for (const [key, property] of properties) {
    for (const value of entriesPropertyValues(state, property, values)) {
      const valueStart = value.start;
      result.push({
        key,
        valueNode: value,
        rawValue: state.text.slice(valueStart, value.end),
        valueStart,
        range: state.ctx.helpers.rangeFromOffsets(
          state.ctx.file.path,
          state.text,
          property.key.start,
          property.key.end,
        ),
      });
    }
  }
  return result;
}
