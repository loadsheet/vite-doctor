import type {
  Expression,
  IdentifierReference,
  Node,
  ObjectExpression,
  ObjectProperty,
  SpreadElement,
} from "oxc-parser";
import {
  TYPE_WRAPPERS,
  unwrapExpression,
  propertyKeyOrIndex,
  type WrapperSet,
} from "../../../../../core/ast.js";
import {
  secretParseExpression,
  secretSpan,
  type SecretAlias,
  type SecretRange,
  type SecretTrace,
} from "./state.js";

/** An expression found by following bindings, and where its text starts in alias source. */
export type SecretValue = { node: Expression; offset: number };

/** An entry of an object literal after spreads are expanded; `key` is null when it is unknown. */
export type SecretProperty = {
  node: ObjectProperty | SpreadElement;
  offset: number;
  key: string | null;
};

// `x as T`, `x satisfies T`, `x!`, `<T>x` and `f<T>` all evaluate to `x`.
const TYPE_ONLY_WRAPPERS: WrapperSet = new Set([...TYPE_WRAPPERS, "TSInstantiationExpression"]);

/** The array index that `key` spells, or undefined when `key` is not a canonical index. */
export function secretArrayIndex(key: string): number | undefined {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === key
    ? index
    : undefined;
}

/** The key that a computed key expression spells: a literal or a template without holes. */
export function secretComputedKey(resolved: Expression | undefined): string | null {
  if (resolved?.type === "Literal") return String(resolved.value);
  if (resolved?.type === "TemplateLiteral" && resolved.expressions.length === 0)
    return resolved.quasis[0].value.cooked;
  return null;
}

function secretUndefinedValue(alias: SecretAlias): SecretValue {
  const node: IdentifierReference = {
    type: "Identifier",
    name: "undefined",
    start: 1,
    end: 10,
    range: [1, 10],
  };
  return { node, offset: alias.undefinedRange[0] - 1 };
}

// Follows identifiers, `this` and member reads such as `a.b` and `a[0]` to the value they read.
// Unlike secretPatternValue in bind.ts it evaluates members and tracks visited ranges as text.
export function secretReadValue(
  alias: SecretAlias,
  range: SecretRange,
  bindings: SecretTrace["bindings"],
  visited = new Set<string>(),
): SecretValue | undefined {
  const identity = range.join(":");
  if (visited.has(identity)) return;
  visited.add(identity);
  const offset = range[0] - 1;
  let node: Expression | undefined;
  try {
    node = unwrapExpression(
      secretParseExpression(alias.source.slice(...range)),
      TYPE_ONLY_WRAPPERS,
    );
  } catch {
    // Text that does not parse has no value.
    return;
  }
  if (!node) return;
  if (node.type === "Identifier" || node.type === "ThisExpression") {
    const ranges = bindings.get(offset + node.start) ?? alias.initializers.get(offset + node.start);
    if (ranges?.length === 1) return secretReadValue(alias, ranges[0], bindings, visited);
  }
  if (node.type === "MemberExpression") {
    const object = secretReadValue(
      alias,
      secretSpan(node.object, offset),
      bindings,
      new Set(visited),
    );
    let key: string | null;
    if (node.computed) {
      const property = secretReadValue(
        alias,
        secretSpan(node.property, offset),
        bindings,
        new Set(visited),
      )?.node;
      key = property?.type === "Literal" ? String(property.value) : null;
    } else key = node.property.name;
    if (object && key !== null) {
      let selected: Node | null | undefined;
      let selectedOffset = object.offset;
      if (object.node.type === "ObjectExpression") {
        const properties = secretSerializedProperties(alias, object.node, object.offset, bindings);
        const entry = properties.findLast((item) => item.key === key);
        const hasUnknownKey = properties.some((item) => item.key === null);
        if (!entry && !hasUnknownKey) return secretUndefinedValue(alias);
        if (entry?.node.type === "Property" && entry.node.kind !== "get" && !hasUnknownKey) {
          selected = entry.node.value;
          selectedOffset = entry.offset;
        }
      } else if (
        object.node.type === "ArrayExpression" &&
        !object.node.elements.some((item) => item?.type === "SpreadElement")
      ) {
        const index = secretArrayIndex(key);
        if (index !== undefined) {
          selected = object.node.elements[index];
          if (!selected) return secretUndefinedValue(alias);
        }
      }
      if (selected)
        return secretReadValue(alias, secretSpan(selected, selectedOffset), bindings, visited);
    }
  }
  return { node, offset };
}

export function secretSerializedProperties(
  alias: SecretAlias,
  node: ObjectExpression,
  offset: number,
  bindings: SecretTrace["bindings"],
  visited = new Set<number>(),
): SecretProperty[] {
  const properties = new Map<Node | string, SecretProperty>();
  for (const property of node.properties) {
    if (property.type === "SpreadElement") {
      const range = secretSpan(property.argument, offset);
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
        properties.set(property, { node: property, offset, key: null });
      }
    } else {
      const key = property.computed
        ? secretComputedKey(
            secretReadValue(alias, secretSpan(property.key, offset), bindings)?.node,
          )
        : (propertyKeyOrIndex(property.key, false) ?? null);
      properties.set(key ?? property, { node: property, offset, key });
    }
  }
  return [...properties.values()];
}

/** The value a spread entry or property contributes. */
export function secretPropertyValue(property: ObjectProperty | SpreadElement): Expression {
  return property.type === "Property" ? property.value : property.argument;
}
