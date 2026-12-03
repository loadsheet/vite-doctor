import { parseScriptScope } from "../../../../../core/internal/script-scope.js";
import { propertyName, type AnyNode } from "../../shared.js";
import { visitReturnValues } from "../control-flow.js";
import type { AliasState } from "./state.js";

export function aliasCollect(state: AliasState, node: AnyNode) {
  if (!node) return;
  if (node.type !== "TemplateElement") state.nodesByRange.set(node.range.join(":"), node);
  if (node.type === "MemberExpression") state.members.push(node);
  if (node.type === "CallExpression") state.calls.push(node);
  for (const key of state.parsed.visitorKeys[node.type] ?? []) {
    const child = node[key];
    if (Array.isArray(child)) child.forEach((item: AnyNode) => aliasCollect(state, item));
    else if (child) aliasCollect(state, child);
  }
}

export function aliasObjectValueAt(
  state: AliasState,
  value: AnyNode,
  position: number,
): [number, number] | undefined {
  const writes = state.objectMutations.get(value)?.filter((write) => write.position <= position);
  if (!writes?.length) return;
  const start = state.source.length;
  const append = (range: [number, number]) => {
    const offset = state.source.length - range[0];
    const fragment = state.source.slice(...range);
    for (const map of [
      state.bindingKeys,
      state.initializers,
      state.memberReturns,
      state.serializationHooks,
    ]) {
      for (const [key, entry] of map)
        if (key >= range[0] && key < range[1])
          (map as Map<number, unknown>).set(key + offset, entry);
    }
    state.source += fragment;
  };
  append([value.range[0], value.range[1] - 1]);
  if (!state.source.slice(start).trimEnd().endsWith("{") && !state.source.trimEnd().endsWith(","))
    state.source += ",";
  for (const [index, write] of writes.entries()) {
    if (index) state.source += ",";
    state.source += `${JSON.stringify(write.key)}:`;
    append(write.value.range);
  }
  state.source += "}";
  state.syntheticObjects.push([start, state.source.length]);
  return [start, state.source.length];
}

export function aliasStaticKey(
  state: AliasState,
  property: AnyNode,
  seen = new Set<AnyNode>(),
): string | null {
  if (!property.computed) return propertyName(property.key);
  const key = aliasResolve(state, property.key, new Set(seen));
  if (key?.type === "TemplateLiteral" && key.expressions.length === 0)
    return key.quasis[0].value.cooked;
  return key?.type === "Literal" ? String(key.value) : null;
}

function aliasArrayElements(state: AliasState, value: AnyNode, seen: Set<AnyNode>): AnyNode[] {
  if (seen.has(value)) return [];
  return value.elements.flatMap((element: AnyNode) => {
    if (element?.type !== "SpreadElement") return [element];
    const spread = aliasResolve(state, element.argument, new Set(seen));
    return spread?.type === "ArrayExpression"
      ? aliasArrayElements(state, spread, new Set([...seen, value]))
      : [element];
  });
}

function aliasProjectBinding(
  state: AliasState,
  pattern: AnyNode,
  input: AnyNode,
  name: string,
  seen: Set<AnyNode>,
): AnyNode[] {
  const value = aliasResolve(state, input, new Set(seen));
  if (pattern.type === "AssignmentPattern") {
    const missing =
      !value ||
      (value.type === "Identifier" &&
        value.name === "undefined" &&
        !state.references.get(value.range[0])?.resolved) ||
      (value.type === "UnaryExpression" && value.operator === "void");
    return aliasProjectBinding(state, pattern.left, missing ? pattern.right : value, name, seen);
  }
  if (pattern.type === "Identifier") return pattern.name === name && value ? [value] : [];
  if (pattern.type === "ObjectPattern" && value?.type === "ObjectExpression") {
    return pattern.properties.flatMap((property: AnyNode) => {
      if (property.type !== "Property") return [];
      const key = aliasStaticKey(state, property, seen);
      if (key === null) return [];
      const match = aliasReadProperties(state, value, new Set(seen)).findLast(
        (item) => item.type === "Property" && aliasStaticKey(state, item, seen) === key,
      );
      if (match?.kind === "get") {
        const values: AnyNode[] = [];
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
  if (pattern.type === "ArrayPattern" && value?.type === "ArrayExpression") {
    const elements = aliasArrayElements(state, value, new Set(seen));
    const firstSpread = elements.findIndex((element) => element?.type === "SpreadElement");
    return pattern.elements.flatMap((element: AnyNode, index: number) => {
      if (!element) return [];
      const start = firstSpread >= 0 ? Math.min(index, firstSpread) : index;
      if (element.type === "RestElement" && firstSpread < 0) {
        if (index === 0) return aliasProjectBinding(state, element.argument, value, name, seen);
        const remainder = elements.slice(index);
        if (!remainder.length) return [];
        const originalStart = remainder[0].range[0];
        const originalEnd = remainder.at(-1).range[1];
        const arrayStart = state.source.length;
        state.source += `[${state.source.slice(originalStart, originalEnd)}]`;
        const shift = arrayStart + 1 - originalStart;
        for (const map of [
          state.initializers,
          state.bindingKeys,
          state.memberReturns,
          state.serializationHooks,
        ])
          for (const [position, entry] of map)
            if (position >= originalStart && position < originalEnd)
              (map as Map<number, unknown>).set(position + shift, entry);
        const expression = parseScriptScope(`(${state.source.slice(arrayStart)})`).ast
          .body[0] as AnyNode;
        const rest = expression.expression;
        function moveRanges(node: AnyNode) {
          if (!node) return;
          node.range = [node.range[0] + arrayStart - 1, node.range[1] + arrayStart - 1];
          state.nodesByRange.set(node.range.join(":"), node);
          for (const key of state.parsed.visitorKeys[node.type] ?? []) {
            const child = node[key];
            if (Array.isArray(child)) child.forEach(moveRanges);
            else if (child) moveRanges(child);
          }
        }
        moveRanges(rest);
        return aliasProjectBinding(state, element.argument, rest, name, seen);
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
  return [];
}

export function aliasResolve(state: AliasState, node: AnyNode, seen = new Set<AnyNode>()): AnyNode {
  if (!node || seen.has(node)) return;
  seen.add(node);
  if (node.type === "Identifier") {
    const ranges = state.initializers.get(node.range[0]);
    if (ranges?.length === 1)
      return aliasResolve(state, state.nodesByRange.get(ranges[0]!.join(":")), seen);
    const reference = state.references.get(node.range[0]);
    const definition = reference?.resolved?.defs[0];
    if (
      reference?.resolved?.defs.length === 1 &&
      definition?.type === "Variable" &&
      definition.parent.kind === "const" &&
      ["ObjectPattern", "ArrayPattern"].includes(definition.node.id.type)
    ) {
      const values = aliasProjectBinding(
        state,
        definition.node.id,
        definition.node.init,
        node.name,
        seen,
      );
      if (values.length) {
        state.initializers.set(
          node.range[0],
          values.map((value) => value.range),
        );
        if (values.length === 1) return values[0];
      }
    }
  }
  if (node.type === "MemberExpression") {
    const object = aliasResolve(state, node.object, seen);
    const key = node.computed ? aliasResolve(state, node.property, seen) : node.property;
    const name = key?.type === "Literal" ? String(key.value) : !node.computed ? key?.name : null;
    if (object?.type === "ObjectExpression" && name !== null) {
      const property = aliasReadProperties(state, object, new Set(seen)).findLast(
        (property: AnyNode) =>
          property.type === "Property" && aliasStaticKey(state, property, seen) === name,
      );
      if (property) {
        if (property.kind === "get") state.getters.add(property.value);
        return aliasResolve(state, property.value, seen);
      }
    }
  }
  return node;
}

export function aliasReadProperties(
  state: AliasState,
  object: AnyNode,
  seen: Set<AnyNode>,
): AnyNode[] {
  return object.properties.flatMap((property: AnyNode) => {
    if (property.type !== "SpreadElement") return [property];
    const spread = aliasResolve(state, property.argument, new Set(seen));
    if (spread?.type !== "ObjectExpression" || seen.has(spread)) return [];
    return aliasReadProperties(state, spread, new Set([...seen, spread]));
  });
}
