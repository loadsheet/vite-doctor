import { propertyName, memberPath, type AnyNode } from "../../shared.js";
import { visitReturnValues } from "../control-flow.js";
import {
  type DefineEntry,
  type EntriesState,
  type ConfigAlternative,
  type EntriesRebinding,
  entriesEmpty,
  entriesBindThis,
  entriesRestoreBindings,
  entriesRegisterNode,
} from "./state.js";
import {
  entriesPropertyValues,
  entriesEffectiveProperty,
  entriesMergeEntries,
  entriesResolve,
  entriesKeyOf,
  entriesReadOptions,
  entriesConditional,
  entriesExpandSpread,
} from "./values.js";

export function entriesReadConfig(state: EntriesState, input: AnyNode): ConfigAlternative[] {
  const node = entriesResolve(state, input);
  if (!node || state.seen.has(node)) return entriesEmpty();
  state.seen.add(node);
  try {
    return entriesReadNode(state, node);
  } finally {
    state.seen.delete(node);
  }
}

function entriesReadNode(state: EntriesState, node: AnyNode): ConfigAlternative[] {
  if (node.type === "MemberExpression") return entriesReadMember(state, node);
  if (
    node.type === "CallExpression" &&
    state.mergeHelpers.has(entriesResolve(state, node.callee)?.start)
  )
    return entriesReadMergeCall(state, node);
  if (node.type === "CallExpression" && state.localCalls.has(node.start))
    return entriesReadLocalCall(state, node);
  if (node.type === "AwaitExpression") return entriesReadConfig(state, node.argument);
  if (
    node.type === "CallExpression" &&
    (state.configHelpers.has(entriesResolve(state, node.callee)?.start) ||
      (memberPath(node.callee) === "Promise.resolve" &&
        !state.shadowedPromises.has(node.callee.object.start)))
  )
    return entriesReadConfig(state, node.arguments[0]);
  if (
    ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node.type)
  ) {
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

function entriesReadMember(state: EntriesState, node: AnyNode): ConfigAlternative[] {
  const property = node.computed ? entriesResolve(state, node.property) : node.property;
  const key = node.computed
    ? property?.type === "TemplateLiteral" && property.expressions.length === 0
      ? property.quasis[0].value.cooked
      : property?.type === "Literal"
        ? String(property.value)
        : null
    : propertyName(property);
  if (key === null) return entriesEmpty();
  return entriesProjectMember(state, node, key, node.object);
}

function entriesProjectMember(
  state: EntriesState,
  node: AnyNode,
  key: string,
  object: AnyNode,
): ConfigAlternative[] {
  const value = entriesResolve(state, object);
  if (!value || state.seen.has(value)) return entriesEmpty();
  state.seen.add(value);
  try {
    if (value?.type === "ConditionalExpression")
      return entriesReadConfig(state, {
        ...value,
        consequent: { ...node, object: value.consequent },
        alternate: { ...node, object: value.alternate },
      });
    if (value?.type !== "ObjectExpression") return entriesEmpty();
    const alternatives: ConfigAlternative[] = [];
    for (const option of entriesReadOptions(state, value).toReversed()) {
      if (option.type === "SpreadElement") {
        alternatives.push(...entriesReadConfig(state, { ...node, object: option.argument }));
      } else if (entriesKeyOf(state, option) === key) {
        if (option.kind === "get") {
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

function entriesReadMergeCall(state: EntriesState, node: AnyNode): ConfigAlternative[] {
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

function entriesExpandArguments(
  state: EntriesState,
  args: AnyNode[],
  seen = new Set<AnyNode>(),
): AnyNode[] {
  return args.flatMap((argument) => {
    if (argument?.type !== "SpreadElement") return [argument];
    const value = entriesResolve(state, argument.argument);
    if (value?.type !== "ArrayExpression" || seen.has(value)) return [argument];
    return entriesExpandArguments(state, value.elements, new Set([...seen, value]));
  });
}

function entriesBindPattern(
  state: EntriesState,
  previous: EntriesRebinding,
  pattern: AnyNode,
  input: AnyNode,
) {
  let value = entriesResolve(state, input);
  if (pattern.type === "AssignmentPattern") {
    if (
      !value ||
      (value.type === "Identifier" &&
        value.name === "undefined" &&
        state.bindingKeys.get(value.start) === "global:undefined") ||
      (value.type === "UnaryExpression" && value.operator === "void")
    )
      value = pattern.right;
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
  pattern: AnyNode,
  value: AnyNode,
) {
  const consumed = new Set<string>();
  let unknownConsumed = false;
  for (const property of pattern.properties) {
    if (property.type === "RestElement") {
      if (value?.type !== "ObjectExpression" || unknownConsumed) continue;
      const rest = entriesRegisterNode(state, {
        type: "ObjectExpression",
        properties: entriesReadOptions(state, value).filter(
          (item) => item.type !== "Property" || !consumed.has(entriesKeyOf(state, item) ?? ""),
        ),
      });
      entriesBindPattern(state, previous, property.argument, rest);
      continue;
    }
    if (property.type !== "Property") continue;
    const key = entriesKeyOf(state, property);
    if (key !== null) consumed.add(key);
    else unknownConsumed = true;
    const match =
      value?.type === "ObjectExpression"
        ? entriesReadOptions(state, value).findLast(
            (item) => item.type === "Property" && entriesKeyOf(state, item) === key,
          )
        : undefined;
    if (match?.kind === "get") entriesBindThis(state, match.value.body, value, previous, true);
    const projected = match ? entriesEffectiveProperty(state, match).value : undefined;
    if (projected && state.mergedNodes.has(projected)) entriesRegisterNode(state, projected);
    entriesBindPattern(state, previous, property.value, projected);
  }
}

function entriesBindArrayPattern(
  state: EntriesState,
  previous: EntriesRebinding,
  pattern: AnyNode,
  value: AnyNode,
) {
  pattern.elements.forEach((element: AnyNode, index: number) => {
    if (element?.type === "RestElement" && value?.type === "ArrayExpression") {
      const rest = entriesRegisterNode(state, {
        type: "ArrayExpression",
        elements: entriesExpandArguments(state, value.elements).slice(index),
      });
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

function entriesReadLocalCall(state: EntriesState, node: AnyNode): ConfigAlternative[] {
  const callee = entriesResolve(state, node.callee);
  if (!callee?.params) return entriesEmpty();
  const previous: EntriesRebinding = new Map();
  const args = entriesExpandArguments(state, node.arguments);
  callee.params.forEach((parameter: AnyNode, index: number) => {
    if (parameter.type === "RestElement") {
      const value = entriesRegisterNode(state, {
        type: "ArrayExpression",
        elements: args.slice(index),
      });
      entriesBindPattern(state, previous, parameter.argument, value);
    } else entriesBindPattern(state, previous, parameter, args[index]);
  });
  if (callee.type !== "ArrowFunctionExpression" && node.callee.type === "MemberExpression") {
    const receiver = entriesResolve(state, node.callee.object);
    callee.params.forEach((parameter: AnyNode) =>
      entriesBindThis(state, parameter, receiver, previous, false),
    );
    entriesBindThis(state, callee.body, receiver, previous, false);
  }
  try {
    return entriesReadConfig(state, callee);
  } finally {
    entriesRestoreBindings(state, previous);
  }
}

function entriesReadConditional(state: EntriesState, node: AnyNode): ConfigAlternative[] {
  const test = entriesResolve(state, node.test);
  if (test?.type === "Literal")
    return entriesReadConfig(state, test.value ? node.consequent : node.alternate);
  let predicate = node.test;
  let inverted = false;
  const isNullish =
    predicate?.type === "BinaryExpression" &&
    predicate.operator === "==" &&
    predicate.right?.value === null;
  if (isNullish) predicate = predicate.left;
  const visited = new Set<AnyNode>();
  while (predicate && !visited.has(predicate)) {
    visited.add(predicate);
    if (predicate.type === "UnaryExpression" && predicate.operator === "!") {
      inverted = !inverted;
      predicate = predicate.argument;
    } else if (predicate.type.startsWith("TS") && predicate.expression) {
      predicate = predicate.expression;
    } else if (predicate.type === "Identifier") {
      const ranges = state.initializers.get(predicate.start);
      const next = ranges?.length === 1 ? state.nodesByRange.get(ranges[0]!.join(":")) : undefined;
      if (
        next?.type !== "Identifier" &&
        !(next?.type === "UnaryExpression" && next.operator === "!")
      )
        break;
      predicate = next;
    } else break;
  }
  const binding =
    predicate?.type === "Identifier" ? state.bindingKeys.get(predicate.start) : undefined;
  const key = binding && isNullish ? `nullish:${binding}` : binding;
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

function entriesReadObject(state: EntriesState, node: AnyNode): ConfigAlternative[] {
  const expanded = entriesExpandSpread(state, node);
  if (expanded) return entriesReadConfig(state, expanded);
  const option = entriesReadOptions(state, node).findLast(
    (option) => option.type === "Property" && entriesKeyOf(state, option) === "define",
  );
  if (!option) return [{ entries: [], predicates: new Map() }];
  if (option.kind === "get")
    return entriesPropertyValues(state, option, node).flatMap((value) =>
      entriesReadConfig(state, {
        ...node,
        properties: [{ ...option, kind: "init", value }],
      }),
    );
  const values = entriesResolve(state, option.value);
  if (values?.type !== "ObjectExpression") return entriesEmpty();
  const expandedValues = entriesExpandSpread(state, values);
  if (expandedValues) {
    const replace = (value: AnyNode) => ({ ...node, properties: [{ ...option, value }] });
    return entriesReadConfig(state, {
      ...expandedValues,
      consequent: replace(expandedValues.consequent),
      alternate: replace(expandedValues.alternate),
    });
  }
  return [{ entries: entriesReadDefineProperties(state, values), predicates: new Map() }];
}

function entriesReadDefineProperties(state: EntriesState, values: AnyNode): DefineEntry[] {
  const result: DefineEntry[] = [];
  const properties = new Map<string, AnyNode>();
  for (const property of entriesReadOptions(state, values)) {
    if (property.type !== "Property") continue;
    const key = entriesKeyOf(state, property);
    if (key !== null) properties.set(key, property);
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
