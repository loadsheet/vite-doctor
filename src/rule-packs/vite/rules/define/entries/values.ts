import { propertyName, memberPath, type AnyNode } from "../../shared.js";
import { visitReturnValues } from "../control-flow.js";
import {
  type DefineEntry,
  type EntriesState,
  type EntriesRebinding,
  entriesNullish,
  entriesBindThis,
  entriesRestoreBindings,
} from "./state.js";

export function entriesPropertyValues(
  state: EntriesState,
  property: AnyNode,
  receiver?: AnyNode,
): AnyNode[] {
  if (property.kind !== "get") return [property.value];
  const previous: EntriesRebinding = new Map();
  if (receiver) entriesBindThis(state, property.value.body, receiver, previous, false);
  const values: AnyNode[] = [];
  visitReturnValues(property.value.body, (value) => values.push(entriesResolve(state, value)));
  entriesRestoreBindings(state, previous);
  return values;
}

export function entriesEffectiveProperty(state: EntriesState, property: AnyNode): AnyNode {
  if (property.kind !== "get") return property;
  const values: AnyNode[] = [];
  const undefinedValue = {
    type: "UnaryExpression",
    operator: "void",
    argument: { type: "Literal", value: 0 },
  };
  state.mergedNodes.add(undefinedValue);
  const onUndefined = () => values.push(undefinedValue);
  if (
    !visitReturnValues(
      property.value.body,
      (value) => values.push(entriesResolve(state, value)),
      onUndefined,
    )
  )
    onUndefined();
  if (!values.length) return property;
  const value = values.reduce((consequent, alternate) => {
    const alternative = { type: "ConditionalExpression", consequent, alternate };
    state.mergedNodes.add(alternative);
    return alternative;
  });
  return { ...property, kind: "init", value };
}

function entriesMergeObjects(state: EntriesState, base: AnyNode, override: AnyNode): AnyNode {
  const properties = new Map<unknown, AnyNode>();
  for (const property of entriesReadOptions(state, base))
    properties.set(
      entriesKeyOf(state, property) ?? property,
      entriesEffectiveProperty(state, property),
    );
  const overrides = new Map<unknown, AnyNode>();
  for (const property of entriesReadOptions(state, override))
    overrides.set(
      entriesKeyOf(state, property) ?? property,
      entriesEffectiveProperty(state, property),
    );
  for (const [key, property] of overrides) {
    if (property.kind === "init" && entriesNullish(state, entriesResolve(state, property.value)))
      continue;
    const previous = properties.get(key);
    properties.set(
      key,
      previous?.kind === "init" && property.kind === "init"
        ? {
            ...property,
            value: entriesMergeValue(state, previous.value, property.value),
          }
        : property,
    );
  }
  return { type: "ObjectExpression", properties: [...properties.values()] };
}

function entriesMergeValue(state: EntriesState, base: AnyNode, override: AnyNode): AnyNode {
  base = entriesResolve(state, base);
  override = entriesResolve(state, override);
  if (entriesNullish(state, override)) return base;
  if (entriesNullish(state, base)) return override;
  let result: AnyNode;
  if (base?.type === "ConditionalExpression" && state.mergedNodes.has(base)) {
    result = {
      ...base,
      consequent: entriesMergeValue(state, base.consequent, override),
      alternate: entriesMergeValue(state, base.alternate, override),
    };
  } else if (override?.type === "ConditionalExpression" && state.mergedNodes.has(override)) {
    result = {
      ...override,
      consequent: entriesMergeValue(state, base, override.consequent),
      alternate: entriesMergeValue(state, base, override.alternate),
    };
  } else if (
    ![
      "Literal",
      "ObjectExpression",
      "ArrayExpression",
      "FunctionExpression",
      "ArrowFunctionExpression",
      "TemplateLiteral",
      "BinaryExpression",
      "UnaryExpression",
    ].includes(override?.type)
  ) {
    result = { type: "ConditionalExpression", consequent: base, alternate: override };
  } else if (base?.type === "ArrayExpression" || override?.type === "ArrayExpression") {
    result = {
      type: "ArrayExpression",
      elements: [
        ...(base?.type === "ArrayExpression" ? base.elements : [base]),
        ...(override?.type === "ArrayExpression" ? override.elements : [override]),
      ],
    };
  } else if (base?.type === "ObjectExpression" && override?.type === "ObjectExpression") {
    result = entriesMergeObjects(state, base, override);
  } else return override;
  state.mergedNodes.add(result);
  return result;
}

function entriesTraceValues(
  state: EntriesState,
  node: AnyNode,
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
  return node.type === "ArrayExpression"
    ? node.elements.flatMap((element: AnyNode) => entriesTraceValues(state, element))
    : node.properties.flatMap((property: AnyNode) =>
        property.type === "Property"
          ? [
              ...entriesTraceValues(state, property.key),
              ...entriesTraceValues(state, property.value),
            ]
          : entriesTraceValues(state, property.argument),
      );
}

export function entriesMergeEntries(
  state: EntriesState,
  base: DefineEntry[],
  override: DefineEntry[],
): DefineEntry[] {
  const result = new Map(base.map((entry) => [entry.key, entry]));
  for (const entry of override) {
    if (entriesNullish(state, entriesResolve(state, entry.valueNode))) continue;
    const previous = result.get(entry.key);
    if (!previous) result.set(entry.key, entry);
    else {
      const valueNode = entriesMergeValue(state, previous.valueNode, entry.valueNode);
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

export function entriesResolve(
  state: EntriesState,
  node: AnyNode,
  visited = new Set<AnyNode>(),
): AnyNode {
  while (node && !visited.has(node)) {
    visited.add(node);
    if ((node.type.startsWith("TS") || node.type === "ParenthesizedExpression") && node.expression)
      node = node.expression;
    else if (node.type === "SequenceExpression") node = node.expressions.at(-1);
    else if (node.type === "Identifier" || node.type === "ThisExpression") {
      const ranges = state.initializers.get(node.start);
      if (ranges?.length !== 1) break;
      node = state.nodesByRange.get(ranges[0]!.join(":"));
    } else if (
      node.type === "CallExpression" &&
      memberPath(node.callee) === "Object.assign" &&
      state.bindingKeys.get(node.callee.object.start) === "global:Object" &&
      node.arguments.length > 0 &&
      node.arguments.every(
        (argument: AnyNode) =>
          entriesResolve(state, argument, new Set(visited))?.type === "ObjectExpression",
      )
    ) {
      node = {
        type: "ObjectExpression",
        properties: node.arguments.map((argument: AnyNode) => ({
          type: "SpreadElement",
          argument,
        })),
      };
    } else if (node.type === "MemberExpression") {
      const object = entriesResolve(state, node.object, new Set(visited));
      const property = node.computed
        ? entriesResolve(state, node.property, new Set(visited))
        : node.property;
      const key = node.computed
        ? property?.type === "Literal"
          ? String(property.value)
          : property?.type === "TemplateLiteral" && property.expressions.length === 0
            ? property.quasis[0].value.cooked
            : null
        : propertyName(property);
      if (key == null) break;
      if (object?.type === "ObjectExpression") {
        const match = entriesReadOptions(state, object).findLast(
          (item) =>
            item.type === "SpreadElement" ||
            (item.type === "Property" && entriesKeyOf(state, item) === key),
        );
        if (match?.kind !== "init") break;
        node = match.value;
      } else if (
        object?.type === "ArrayExpression" &&
        !object.elements.some((item: AnyNode) => item?.type === "SpreadElement")
      ) {
        const index = Number(key);
        if (!Number.isInteger(index) || index < 0 || index >= 2 ** 32 - 1 || String(index) !== key)
          break;
        node = object.elements[index];
      } else break;
    } else break;
  }
  return node;
}

export function entriesKeyOf(state: EntriesState, property: AnyNode): string | null {
  if (!property.computed) return propertyName(property.key);
  const key = entriesResolve(state, property.key);
  if (key?.type === "TemplateLiteral" && key.expressions.length === 0)
    return key.quasis[0].value.cooked;
  return key?.type === "Literal" ? propertyName(key) : null;
}

export function entriesReadOptions(
  state: EntriesState,
  input: AnyNode,
  visited = new Set<AnyNode>(),
): AnyNode[] {
  const node = entriesResolve(state, input);
  if (node?.type !== "ObjectExpression" || visited.has(node)) return [];
  visited.add(node);
  const options = node.properties.flatMap((option: AnyNode) =>
    option.type === "SpreadElement"
      ? entriesResolve(state, option.argument)?.type === "ObjectExpression"
        ? entriesReadOptions(state, option.argument, visited)
        : [option]
      : [option],
  );
  visited.delete(node);
  return options;
}

export function entriesConditional(state: EntriesState, node: AnyNode): AnyNode {
  node = entriesResolve(state, node);
  if (node?.type === "ConditionalExpression") return node;
  if (node?.type !== "LogicalExpression") return;
  const left = entriesResolve(state, node.left);
  if (node.operator === "??") {
    if (entriesNullish(state, left))
      return {
        type: "ConditionalExpression",
        test: { type: "Literal", value: true },
        consequent: node.right,
        alternate: node.left,
      };
    if (left?.type === "Literal")
      return {
        type: "ConditionalExpression",
        test: { type: "Literal", value: true },
        consequent: node.left,
        alternate: node.right,
      };
  }
  return {
    type: "ConditionalExpression",
    test:
      node.operator === "??"
        ? {
            type: "BinaryExpression",
            operator: "==",
            left: node.left,
            right: { type: "Literal", value: null },
          }
        : node.left,
    consequent: node.operator === "||" ? node.left : node.right,
    alternate: node.operator === "||" ? node.right : node.left,
  };
}

export function entriesExpandSpread(state: EntriesState, node: AnyNode): AnyNode {
  if (node?.type !== "ObjectExpression") return;
  const properties = entriesReadOptions(state, node);
  for (const [index, property] of properties.entries()) {
    if (property.type !== "SpreadElement") continue;
    const branch = entriesConditional(state, property.argument);
    if (!branch) continue;
    const replace = (argument: AnyNode) => ({
      ...node,
      properties: properties.map((item, offset) =>
        offset === index ? { ...property, argument } : item,
      ),
    });
    return {
      ...branch,
      consequent: replace(branch.consequent),
      alternate: replace(branch.alternate),
    };
  }
}
