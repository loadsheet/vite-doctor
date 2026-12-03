import { parseScriptScope } from "../../../../../core/internal/script-scope.js";
import { propertyName, type AnyNode } from "../../shared.js";
import type { SecretRange, SecretTrace, SecretAlias } from "./state.js";

export function secretReadValue(
  alias: SecretAlias,
  range: SecretRange,
  bindings: SecretTrace["bindings"],
  visited = new Set<string>(),
): { node: AnyNode; offset: number } | undefined {
  const identity = range.join(":");
  if (visited.has(identity)) return;
  visited.add(identity);
  const offset = range[0] - 1;
  try {
    const ast = parseScriptScope(`(${alias.source.slice(...range)})`).ast;
    let node = (ast.body[0] as AnyNode).expression;
    while (node?.type.startsWith("TS") && node.expression) node = node.expression;
    if (node?.type === "Identifier" || node?.type === "ThisExpression") {
      const ranges =
        bindings.get(offset + node.range[0]) ?? alias.initializers.get(offset + node.range[0]);
      if (ranges?.length === 1) return secretReadValue(alias, ranges[0]!, bindings, visited);
    }
    if (node?.type === "MemberExpression") {
      const object = secretReadValue(
        alias,
        [offset + node.object.range[0], offset + node.object.range[1]],
        bindings,
        new Set(visited),
      );
      const property = node.computed
        ? secretReadValue(
            alias,
            [offset + node.property.range[0], offset + node.property.range[1]],
            bindings,
            new Set(visited),
          )?.node
        : node.property;
      const key = node.computed
        ? property?.type === "Literal"
          ? String(property.value)
          : null
        : property?.name;
      if (object && key != null) {
        let selected: AnyNode;
        let selectedOffset = object.offset;
        if (object.node.type === "ObjectExpression") {
          const properties = secretSerializedProperties(
            alias,
            object.node,
            object.offset,
            bindings,
          );
          const entry = properties.findLast((item) => item.key === key);
          if (!entry && !properties.some((item) => item.key === null))
            return {
              node: { type: "Identifier", name: "undefined", range: [1, 10] },
              offset: alias.undefinedRange[0] - 1,
            };
          if (entry && entry.node.kind !== "get" && !properties.some((item) => item.key === null)) {
            selected = entry.node.value;
            selectedOffset = entry.offset;
          }
        } else if (
          object.node.type === "ArrayExpression" &&
          !object.node.elements.some((item: AnyNode) => item?.type === "SpreadElement")
        ) {
          const index = Number(key);
          if (
            Number.isInteger(index) &&
            index >= 0 &&
            index < 2 ** 32 - 1 &&
            String(index) === key
          ) {
            selected = object.node.elements[index];
            if (!selected)
              return {
                node: { type: "Identifier", name: "undefined", range: [1, 10] },
                offset: alias.undefinedRange[0] - 1,
              };
          }
        }
        if (selected)
          return secretReadValue(
            alias,
            [selectedOffset + selected.range[0], selectedOffset + selected.range[1]],
            bindings,
            visited,
          );
      }
    }
    return { node, offset };
  } catch {
    return;
  }
}

export function secretSerializedProperties(
  alias: SecretAlias,
  node: AnyNode,
  offset: number,
  bindings: SecretTrace["bindings"],
  visited = new Set<number>(),
): Array<{ node: AnyNode; offset: number; key: string | null }> {
  const properties = new Map<unknown, { node: AnyNode; offset: number; key: string | null }>();
  for (const property of node.properties) {
    if (property.type === "SpreadElement") {
      const range: SecretRange = [
        offset + property.argument.range[0],
        offset + property.argument.range[1],
      ];
      if (visited.has(range[0])) continue;
      const value = secretReadValue(alias, range, bindings);
      if (value?.node.type === "ObjectExpression") {
        for (const item of secretSerializedProperties(
          alias,
          value.node,
          value.offset,
          bindings,
          new Set([...visited, range[0]]),
        ))
          properties.set(item.key ?? item.node, item);
      } else {
        properties.set(property, {
          node: { type: "Property", value: property.argument },
          offset,
          key: null,
        });
      }
    } else {
      const resolved = property.computed
        ? secretReadValue(
            alias,
            [offset + property.key.range[0], offset + property.key.range[1]],
            bindings,
          )?.node
        : undefined;
      const key = property.computed
        ? resolved?.type === "Literal"
          ? String(resolved.value)
          : resolved?.type === "TemplateLiteral" && resolved.expressions.length === 0
            ? resolved.quasis[0].value.cooked
            : null
        : propertyName(property.key);
      properties.set(key ?? property, { node: property, offset, key });
    }
  }
  return [...properties.values()];
}
