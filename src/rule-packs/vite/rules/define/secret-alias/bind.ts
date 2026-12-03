import type {
  ArrayPattern,
  BindingPattern,
  BindingRestElement,
  Expression,
  Node,
  ObjectPattern,
  ObjectProperty,
  ParamPattern,
} from "oxc-parser";
import type { NodeOf } from "../../../../../core/ast.js";
import { propertyName } from "../../shared.js";
import { visitReturnValues } from "../control-flow.js";
import {
  secretChildren,
  secretCopyRange,
  secretIsUndefinedAt,
  secretParseExpression,
  secretSpan,
  type SecretAlias,
  type SecretRange,
  type SecretWalk,
} from "./state.js";
import { secretComputedKey } from "./values.js";

type SecretPattern = ParamPattern | BindingPattern | BindingRestElement;
type SecretBindings = Map<string, SecretRange[]>;

// Follows identifiers only, through the trace bindings and then the initializers. Unlike
// secretReadValue in values.ts it keeps the last value found when a later slice does not parse.
function secretPatternValue(
  alias: SecretAlias,
  walk: SecretWalk,
  range: SecretRange | undefined,
  visited = new Set<number>(),
): { value: Expression | undefined; offset: number; visited: Set<number> } {
  let value: Expression | undefined;
  let offset = 0;
  while (range && !visited.has(range[0])) {
    visited.add(range[0]);
    offset = range[0] - 1;
    try {
      value = secretParseExpression(alias.source.slice(...range));
    } catch {
      // A slice that does not parse ends the search with the value found so far.
      break;
    }
    if (value?.type !== "Identifier") break;
    const ranges =
      walk.current.bindings.get(offset + value.start) ??
      alias.initializers.get(offset + value.start);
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
): Array<{ node: ObjectProperty; offset: number }> {
  const resolved = secretPatternValue(alias, walk, range, visited);
  const { value, offset } = resolved;
  if (value?.type !== "ObjectExpression") return [];
  return value.properties.flatMap((node) =>
    node.type === "SpreadElement"
      ? secretPatternProperties(
          alias,
          walk,
          secretSpan(node.argument, offset),
          new Set(resolved.visited),
        )
      : [{ node, offset }],
  );
}

function secretPatternKey(
  alias: SecretAlias,
  walk: SecretWalk,
  property: NodeOf<"Property">,
  offset: number,
): string | null {
  if (!property.computed) return propertyName(property.key);
  return secretComputedKey(secretPatternValue(alias, walk, secretSpan(property.key, offset)).value);
}

function secretBindObject(
  alias: SecretAlias,
  walk: SecretWalk,
  bindings: SecretBindings,
  pattern: ObjectPattern,
  range: SecretRange | undefined,
  value: Expression | undefined,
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
        secretCopyRange(alias, secretSpan(node, offset), walk.current.bindings);
        alias.source += ",";
      }
      alias.source += "}";
      secretBind(alias, walk, bindings, property.argument, [start, alias.source.length]);
      continue;
    }
    const key = secretPatternKey(alias, walk, property, walk.current.start - 1);
    if (key !== null) consumed.add(key);
    else unknownConsumed = true;
    const match =
      value?.type === "ObjectExpression" && key !== null
        ? secretPatternProperties(alias, walk, range).findLast(
            ({ node, offset }) => secretPatternKey(alias, walk, node, offset) === key,
          )
        : undefined;
    if (match?.node.kind === "get") {
      const getter = match.node.value;
      const outcomes: Array<SecretRange | undefined> = [];
      const terminates = visitReturnValues(
        getter.type === "FunctionExpression" ? getter.body : null,
        (returned) => outcomes.push(secretSpan(returned, match.offset)),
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
        match?.node.kind === "init" ? secretSpan(match.node.value, match.offset) : undefined,
      );
  }
}

function secretBindArray(
  alias: SecretAlias,
  walk: SecretWalk,
  bindings: SecretBindings,
  pattern: ArrayPattern,
  value: Expression | undefined,
  offset: number,
) {
  pattern.elements.forEach((element, index) => {
    if (element?.type === "RestElement" && value?.type === "ArrayExpression") {
      const remaining = value.elements.slice(index).filter((item) => item !== null);
      const start = alias.source.length;
      alias.source += "[";
      remaining.forEach((item, position) => {
        if (position) alias.source += ",";
        secretCopyRange(alias, secretSpan(item, offset), walk.current.bindings);
      });
      alias.source += "]";
      secretBind(alias, walk, bindings, element.argument, [start, alias.source.length]);
      return;
    }
    const match = value?.type === "ArrayExpression" ? value.elements[index] : undefined;
    if (element)
      secretBind(alias, walk, bindings, element, match ? secretSpan(match, offset) : undefined);
  });
}

export function secretBind(
  alias: SecretAlias,
  walk: SecretWalk,
  bindings: SecretBindings,
  pattern: SecretPattern,
  range?: SecretRange,
) {
  if (pattern.type === "AssignmentPattern") {
    if (
      !range ||
      (alias.source.slice(...range) === "undefined" && secretIsUndefinedAt(alias, range[0]))
    )
      range = secretSpan(pattern.right, walk.current.start - 1);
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

/** Binds every `this` of a method body to the object the method is called on. */
export function secretBindThis(walk: SecretWalk, receiver: SecretRange, child: Node) {
  if (child.type === "FunctionExpression" || child.type === "FunctionDeclaration") return;
  if (child.type === "ThisExpression")
    walk.current.bindings.set(walk.current.start + child.start - 1, [receiver]);
  for (const key of walk.parsed.visitorKeys[child.type] ?? [])
    for (const item of secretChildren(child, key)) secretBindThis(walk, receiver, item);
}
