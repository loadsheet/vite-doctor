import { parseScriptScope } from "../../../../../core/internal/script-scope.js";
import { propertyName, type AnyNode } from "../../shared.js";
import { visitReturnValues } from "../control-flow.js";
import { type SecretRange, type SecretAlias, type SecretWalk, secretCopyRange } from "./state.js";

function secretPatternValue(
  alias: SecretAlias,
  walk: SecretWalk,
  range: SecretRange | undefined,
  visited = new Set<number>(),
) {
  let value: AnyNode;
  let offset = 0;
  while (range && !visited.has(range[0])) {
    visited.add(range[0]);
    offset = range[0] - 1;
    try {
      const parsed = parseScriptScope(`(${alias.source.slice(...range)})`);
      const statement = parsed.ast.body[0];
      value = statement?.type === "ExpressionStatement" ? statement.expression : undefined;
    } catch {
      break;
    }
    if (value?.type !== "Identifier") break;
    const ranges =
      walk.current.bindings.get(offset + value.range[0]) ??
      alias.initializers.get(offset + value.range[0]);
    if (ranges?.length !== 1) break;
    range = ranges[0];
  }
  return { value, offset, visited };
}

function secretPatternProperties(
  alias: SecretAlias,
  walk: SecretWalk,
  range: SecretRange | undefined,
  visited = new Set<number>(),
): Array<{ node: AnyNode; offset: number }> {
  const resolved = secretPatternValue(alias, walk, range, visited);
  if (resolved.value?.type !== "ObjectExpression") return [];
  return resolved.value.properties.flatMap((node: AnyNode) =>
    node.type === "SpreadElement"
      ? secretPatternProperties(
          alias,
          walk,
          [resolved.offset + node.argument.range[0], resolved.offset + node.argument.range[1]],
          new Set(resolved.visited),
        )
      : [{ node, offset: resolved.offset }],
  );
}

function secretPatternKey(
  alias: SecretAlias,
  walk: SecretWalk,
  property: AnyNode,
  offset: number,
): string | null {
  if (!property.computed) return propertyName(property.key);
  const { value } = secretPatternValue(alias, walk, [
    offset + property.key.range[0],
    offset + property.key.range[1],
  ]);
  if (value?.type === "TemplateLiteral" && value.expressions.length === 0)
    return value.quasis[0].value.cooked;
  return value?.type === "Literal" ? String(value.value) : null;
}

function secretBindObject(
  alias: SecretAlias,
  walk: SecretWalk,
  bindings: Map<string, SecretRange[]>,
  pattern: AnyNode,
  range: SecretRange | undefined,
  value: AnyNode,
) {
  const consumed = new Set<string>();
  let unknownConsumed = false;
  for (const property of pattern.properties) {
    if (property.type === "RestElement") {
      if (value?.type !== "ObjectExpression" || unknownConsumed) continue;
      const start = alias.source.length;
      alias.source += "{";
      for (const { node, offset } of secretPatternProperties(alias, walk, range)) {
        const key = secretPatternKey(alias, walk, node, offset);
        if (key !== null && consumed.has(key)) continue;
        secretCopyRange(
          alias,
          [offset + node.range[0], offset + node.range[1]],
          walk.current.bindings,
        );
        alias.source += ",";
      }
      alias.source += "}";
      secretBind(alias, walk, bindings, property.argument, [start, alias.source.length]);
      continue;
    }
    if (property.type !== "Property") continue;
    const key = secretPatternKey(alias, walk, property, walk.current.start - 1);
    if (key !== null) consumed.add(key);
    else unknownConsumed = true;
    const match =
      value?.type === "ObjectExpression" && key !== null
        ? secretPatternProperties(alias, walk, range).findLast(
            ({ node: item, offset }) =>
              item.type === "Property" && secretPatternKey(alias, walk, item, offset) === key,
          )
        : undefined;
    if (match?.node.kind === "get") {
      const outcomes: Array<SecretRange | undefined> = [];
      const terminates = visitReturnValues(
        match.node.value.body,
        (returned) =>
          outcomes.push([match.offset + returned.range[0], match.offset + returned.range[1]]),
        () => outcomes.push(undefined),
      );
      if (!terminates) outcomes.push(undefined);
      const alternatives = new Map<string, SecretRange[]>();
      for (const outcome of outcomes) {
        secretBind(alias, walk, bindings, property.value, outcome);
        for (const [name, ranges] of bindings)
          alternatives.set(name, [...(alternatives.get(name) ?? []), ...ranges]);
      }
      for (const [name, ranges] of alternatives) bindings.set(name, ranges);
    } else
      secretBind(
        alias,
        walk,
        bindings,
        property.value,
        match?.node.kind === "init"
          ? [match.offset + match.node.value.range[0], match.offset + match.node.value.range[1]]
          : undefined,
      );
  }
}

function secretBindArray(
  alias: SecretAlias,
  walk: SecretWalk,
  bindings: Map<string, SecretRange[]>,
  pattern: AnyNode,
  value: AnyNode,
  offset: number,
) {
  pattern.elements.forEach((element: AnyNode, index: number) => {
    if (element?.type === "RestElement" && value?.type === "ArrayExpression") {
      const remaining = value.elements.slice(index).filter(Boolean);
      const start = alias.source.length;
      alias.source += "[";
      remaining.forEach((item: AnyNode, position: number) => {
        if (position) alias.source += ",";
        secretCopyRange(
          alias,
          [offset + item.range[0], offset + item.range[1]],
          walk.current.bindings,
        );
      });
      alias.source += "]";
      secretBind(alias, walk, bindings, element.argument, [start, alias.source.length]);
      return;
    }
    const match = value?.type === "ArrayExpression" ? value.elements[index] : undefined;
    if (element)
      secretBind(
        alias,
        walk,
        bindings,
        element,
        match ? [offset + match.range[0], offset + match.range[1]] : undefined,
      );
  });
}

export function secretBind(
  alias: SecretAlias,
  walk: SecretWalk,
  bindings: Map<string, SecretRange[]>,
  pattern: AnyNode,
  range?: SecretRange,
) {
  if (pattern.type === "AssignmentPattern") {
    if (
      !range ||
      (alias.source.slice(...range) === "undefined" &&
        (range[0] === alias.undefinedRange[0] ||
          alias.bindingKeys.get(range[0]) === "global:undefined"))
    )
      range = [
        walk.current.start + pattern.right.range[0] - 1,
        walk.current.start + pattern.right.range[1] - 1,
      ];
    secretBind(alias, walk, bindings, pattern.left, range);
  } else if (pattern.type === "Identifier") {
    bindings.set(pattern.name, range ? [range] : []);
  } else if (pattern.type === "ObjectPattern" || pattern.type === "ArrayPattern") {
    const { value, offset } = secretPatternValue(alias, walk, range);
    if (pattern.type === "ObjectPattern")
      secretBindObject(alias, walk, bindings, pattern, range, value);
    else secretBindArray(alias, walk, bindings, pattern, value, offset);
  }
}

export function secretBindThis(walk: SecretWalk, receiver: SecretRange, child: AnyNode) {
  if (["FunctionExpression", "FunctionDeclaration"].includes(child.type)) return;
  if (child.type === "ThisExpression")
    walk.current.bindings.set(walk.current.start + child.range[0] - 1, [receiver]);
  for (const key of walk.parsed.visitorKeys[child.type] ?? []) {
    const value = child[key];
    if (Array.isArray(value))
      value.filter(Boolean).forEach((item) => secretBindThis(walk, receiver, item));
    else if (value) secretBindThis(walk, receiver, value);
  }
}
