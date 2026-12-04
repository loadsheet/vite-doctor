import type { ObjectProperty } from "oxc-parser";
import { scopeNode, propertyKeyOrIndex, type Node, type NodeOf } from "../../../../../core/ast.js";
import { parseScriptScope } from "../../../../../core/internal/script-scope.js";
import { visitReturnValues } from "../control-flow.js";
import {
  aliasChildren,
  aliasCopyEntries,
  aliasIsMissing,
  aliasNodeAt,
  aliasRangeKey,
  type AliasState,
  type Range,
} from "./state.js";

export function aliasCollect(state: AliasState, node: Node) {
  if (node.type !== "TemplateElement")
    state.nodesByRange.set(aliasRangeKey(node.start, node.end), node);
  if (node.type === "MemberExpression") state.members.push(node);
  if (node.type === "CallExpression") state.calls.push(node);
  for (const child of aliasChildren(state, node)) aliasCollect(state, child);
}

/**
 * Parses `source.slice(start, end)` as an expression and moves its nodes to where that text sits
 * in `source`. The nodes keep `start`, `end` and `range` in step and join `nodesByRange`.
 */
export function aliasAddFragment(state: AliasState, start: number, end: number): Node {
  const program = parseScriptScope(`(${state.source.slice(start, end)})`).ast;
  const statement: Node = program.body[0];
  if (statement.type !== "ExpressionStatement")
    throw new Error("Alias fragment is not an expression");
  const shift = (node: Node) => {
    node.start += start - 1;
    node.end += start - 1;
    node.range = [node.start, node.end];
    state.nodesByRange.set(aliasRangeKey(node.start, node.end), node);
    for (const child of aliasChildren(state, node)) shift(child);
  };
  shift(statement.expression);
  return statement.expression;
}

export function aliasObjectValueAt(
  state: AliasState,
  value: Node,
  position: number,
): Range | undefined {
  const writes = state.objectMutations.get(value)?.filter((write) => write.position <= position);
  if (!writes?.length) return;
  const start = state.source.length;
  const append = (range: Range) => {
    aliasCopyEntries(state, range, state.source.length - range[0]);
    state.source += state.source.slice(...range);
  };
  append([value.start, value.end - 1]);
  if (!state.source.slice(start).trimEnd().endsWith("{") && !state.source.trimEnd().endsWith(","))
    state.source += ",";
  for (const [index, write] of writes.entries()) {
    if (index) state.source += ",";
    state.source += `${JSON.stringify(write.key)}:`;
    append([write.value.start, write.value.end]);
  }
  state.source += "}";
  state.syntheticObjects.push([start, state.source.length]);
  return [start, state.source.length];
}

export function aliasStaticKey(
  state: AliasState,
  property: NodeOf<"Property">,
  seen = new Set<Node>(),
): string | undefined {
  if (!property.computed) return propertyKeyOrIndex(property.key, false);
  const key = aliasResolve(state, property.key, new Set(seen));
  if (key?.type === "TemplateLiteral" && key.expressions.length === 0)
    return key.quasis[0].value.cooked ?? undefined;
  return key?.type === "Literal" ? String(key.value) : undefined;
}

function aliasArrayElements(
  state: AliasState,
  value: NodeOf<"ArrayExpression">,
  seen: Set<Node>,
): Array<Node | null> {
  if (seen.has(value)) return [];
  return value.elements.flatMap((element) => {
    if (element?.type !== "SpreadElement") return [element];
    const spread = aliasResolve(state, element.argument, new Set(seen));
    return spread?.type === "ArrayExpression"
      ? aliasArrayElements(state, spread, new Set([...seen, value]))
      : [element];
  });
}

/** Copies `elements` from `source` into a new array literal at the end of `source`. */
function aliasSliceArray(state: AliasState, elements: Array<Node | null>): Node | undefined {
  const first = elements.at(0);
  const last = elements.at(-1);
  if (!first || !last) return undefined;
  const arrayStart = state.source.length;
  state.source += `[${state.source.slice(first.start, last.end)}]`;
  aliasCopyEntries(state, [first.start, last.end], arrayStart + 1 - first.start);
  return aliasAddFragment(state, arrayStart, state.source.length);
}

function aliasProjectArrayPattern(
  state: AliasState,
  pattern: NodeOf<"ArrayPattern">,
  value: NodeOf<"ArrayExpression">,
  name: string,
  seen: Set<Node>,
): Node[] {
  const elements = aliasArrayElements(state, value, new Set(seen));
  const firstSpread = elements.findIndex((element) => element?.type === "SpreadElement");
  return pattern.elements.flatMap((element, index) => {
    if (!element) return [];
    const start = firstSpread >= 0 ? Math.min(index, firstSpread) : index;
    if (element.type === "RestElement" && firstSpread < 0) {
      if (index === 0) return aliasProjectBinding(state, element.argument, value, name, seen);
      const remainder = elements.slice(index);
      if (!remainder.length) return [];
      const rest = aliasSliceArray(state, remainder);
      return rest ? aliasProjectBinding(state, element.argument, rest, name, seen) : [];
    }
    const candidates =
      element.type === "RestElement" || (firstSpread >= 0 && index >= firstSpread)
        ? [...elements.slice(start), undefined]
        : [elements[index]];
    return candidates.flatMap((candidate) =>
      aliasProjectBinding(
        state,
        element.type === "RestElement" ? element.argument : element,
        candidate?.type === "SpreadElement" ? candidate.argument : candidate,
        name,
        seen,
      ),
    );
  });
}

function aliasProjectObjectPattern(
  state: AliasState,
  pattern: NodeOf<"ObjectPattern">,
  value: NodeOf<"ObjectExpression">,
  name: string,
  seen: Set<Node>,
): Node[] {
  return pattern.properties.flatMap((property) => {
    if (property.type !== "Property") return [];
    const key = aliasStaticKey(state, property, seen);
    if (key === undefined) return [];
    const match = aliasReadProperties(state, value, new Set(seen)).findLast(
      (item) => aliasStaticKey(state, item, seen) === key,
    );
    if (match?.kind === "get" && match.value.type === "FunctionExpression") {
      const values: Node[] = [];
      const terminates = visitReturnValues(
        match.value.body,
        (returned) =>
          values.push(...aliasProjectBinding(state, property.value, returned, name, seen)),
        () => values.push(...aliasProjectBinding(state, property.value, undefined, name, seen)),
      );
      if (!terminates)
        values.push(...aliasProjectBinding(state, property.value, undefined, name, seen));
      return values;
    }
    if (match && match.kind !== "init") return [];
    return aliasProjectBinding(state, property.value, match?.value, name, seen);
  });
}

function aliasProjectBinding(
  state: AliasState,
  pattern: Node,
  input: Node | null | undefined,
  name: string,
  seen: Set<Node>,
): Node[] {
  const value = aliasResolve(state, input, new Set(seen));
  if (pattern.type === "AssignmentPattern")
    return aliasProjectBinding(
      state,
      pattern.left,
      aliasIsMissing(state, value) ? pattern.right : value,
      name,
      seen,
    );
  if (pattern.type === "Identifier") return pattern.name === name && value ? [value] : [];
  if (pattern.type === "ObjectPattern" && value?.type === "ObjectExpression")
    return aliasProjectObjectPattern(state, pattern, value, name, seen);
  if (pattern.type === "ArrayPattern" && value?.type === "ArrayExpression")
    return aliasProjectArrayPattern(state, pattern, value, name, seen);
  return [];
}

export function aliasResolve(
  state: AliasState,
  node: Node | null | undefined,
  seen = new Set<Node>(),
): Node | undefined {
  if (!node || seen.has(node)) return;
  seen.add(node);
  if (node.type === "Identifier") {
    const ranges = state.initializers.get(node.start);
    if (ranges?.length === 1) return aliasResolve(state, aliasNodeAt(state, ranges[0]), seen);
    const reference = state.references.get(node.start);
    const definition = reference?.resolved?.defs[0];
    if (
      reference?.resolved?.defs.length === 1 &&
      definition?.type === "Variable" &&
      definition.parent.kind === "const" &&
      (definition.node.id.type === "ObjectPattern" || definition.node.id.type === "ArrayPattern")
    ) {
      const values = aliasProjectBinding(
        state,
        scopeNode(definition.node.id),
        scopeNode(definition.node.init),
        node.name,
        seen,
      );
      if (values.length) {
        state.initializers.set(
          node.start,
          values.map((value): Range => [value.start, value.end]),
        );
        if (values.length === 1) return values[0];
      }
    }
  }
  if (node.type === "MemberExpression") {
    const object = aliasResolve(state, node.object, seen);
    const key = node.computed ? aliasResolve(state, node.property, seen) : node.property;
    const name =
      key?.type === "Literal"
        ? String(key.value)
        : !node.computed && (key?.type === "Identifier" || key?.type === "PrivateIdentifier")
          ? key.name
          : null;
    if (object?.type === "ObjectExpression" && name !== null) {
      const property = aliasReadProperties(state, object, new Set(seen)).findLast(
        (item) => aliasStaticKey(state, item, seen) === name,
      );
      if (property) {
        if (property.kind === "get") state.getters.add(property.value);
        return aliasResolve(state, property.value, seen);
      }
    }
  }
  return node;
}

/** The properties of an object literal with its spread-in objects expanded in place. */
export function aliasReadProperties(
  state: AliasState,
  object: NodeOf<"ObjectExpression">,
  seen: Set<Node>,
): ObjectProperty[] {
  return object.properties.flatMap((property): ObjectProperty[] => {
    if (property.type !== "SpreadElement") return [property];
    const spread = aliasResolve(state, property.argument, new Set(seen));
    if (spread?.type !== "ObjectExpression" || seen.has(spread)) return [];
    return aliasReadProperties(state, spread, new Set([...seen, spread]));
  });
}
