import {
  isFunctionNode,
  scopeNode,
  propertyKey,
  propertyKeyOrIndex,
  propertyName,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import { memberPath } from "../../shared.js";
import { staticBoolean, isDefinitelyNonNullish, visitReturnValues } from "../control-flow.js";
import {
  aliasChildren,
  aliasIsMissing,
  aliasMemberKey,
  isViteConfigModule,
  type AliasState,
  type ArgumentBindings,
  type Range,
} from "./state.js";

export function aliasResolveImmutable<T extends Node | null | undefined>(
  state: AliasState,
  node: T,
  seen = new Set<Node>(),
): T | Node {
  if (!node || node.type !== "Identifier" || seen.has(node)) return node;
  seen.add(node);
  const reference = state.references.get(node.start);
  const definition = reference?.resolved?.defs[0];
  if (
    reference?.resolved?.defs.length !== 1 ||
    definition?.type !== "Variable" ||
    definition.parent.kind !== "const" ||
    !definition.node.init
  )
    return node;
  const id = scopeNode(definition.node.id);
  const init = scopeNode(definition.node.init);
  if (id.type === "Identifier") return aliasResolveImmutable(state, init, seen);
  const project = (pattern: Node, input: Node | null | undefined): Node | null | undefined => {
    const resolved = aliasResolveImmutable(state, input, new Set(seen));
    if (pattern.type === "Identifier") return pattern.name === node.name ? resolved : undefined;
    if (pattern.type === "AssignmentPattern") {
      const value = project(pattern.left, resolved);
      return value?.type === "Identifier" && value.name === "undefined"
        ? pattern.right
        : (value ?? project(pattern.left, pattern.right));
    }
    if (pattern.type === "ArrayPattern" && resolved?.type === "ArrayExpression") {
      for (const [index, element] of pattern.elements.entries()) {
        if (!element) continue;
        const value = project(element, resolved.elements.at(index));
        if (value) return value;
      }
    }
    if (pattern.type === "ObjectPattern" && resolved?.type === "ObjectExpression") {
      for (const property of pattern.properties) {
        if (property.type !== "Property") continue;
        const key = propertyKeyOrIndex(property.key, property.computed);
        const match =
          key === undefined
            ? undefined
            : resolved.properties.findLast(
                (item) =>
                  item.type === "Property" && propertyKeyOrIndex(item.key, item.computed) === key,
              );
        const value = project(property.value, match?.type === "Property" ? match.value : undefined);
        if (value) return value;
      }
    }
  };
  const value = project(id, init);
  return value ? aliasResolveImmutable(state, value, seen) : node;
}

function aliasRecordArrayMutation(
  state: AliasState,
  target: Node | null | undefined,
  memberWrite = false,
  mutation?: Node,
  executionPosition?: number,
  argumentsByBinding?: ArgumentBindings,
) {
  if (!target) return;
  const member = memberWrite && target.type === "MemberExpression" ? target : undefined;
  let node: Node = target;
  while (memberWrite && node.type === "MemberExpression") node = node.object;
  const value = aliasResolveImmutable(state, node);
  if (value.type !== "ArrayExpression") return;
  const events = state.arrayMutations.get(value) ?? [];
  const executionRange =
    executionPosition === undefined ? undefined : state.executionRanges.get(executionPosition);
  const localArray =
    executionRange && value.start >= executionRange[0] && value.end <= executionRange[1];
  events.push({
    position: localArray
      ? (mutation?.end ?? node.end)
      : (executionPosition ?? mutation?.end ?? node.end),
    member,
    mutation,
    argumentsByBinding,
  });
  state.arrayMutations.set(value, events);
}

function aliasBoundArgument(
  state: AliasState,
  argument: Node,
  argumentsByBinding: ArgumentBindings | undefined,
): Node {
  const binding =
    argument.type === "Identifier"
      ? state.references.get(argument.start)?.resolved?.identifiers.at(0)?.range[0]
      : undefined;
  return (binding !== undefined && argumentsByBinding?.get(binding)) || argument;
}

function aliasIntegerLiteral(node: Node | undefined): number | undefined {
  return node?.type === "Literal" && typeof node.value === "number" && Number.isInteger(node.value)
    ? node.value
    : undefined;
}

/** The integer a `fill` bound spells: `1`, `+1` or `-1`, possibly through a constant. */
function aliasIntegerBound(state: AliasState, argument: Node): number | undefined {
  const resolved = aliasResolveImmutable(state, argument);
  if (resolved.type === "Literal") return aliasIntegerLiteral(resolved);
  if (
    resolved.type === "UnaryExpression" &&
    (resolved.operator === "+" || resolved.operator === "-") &&
    resolved.argument.type === "Literal" &&
    typeof resolved.argument.value === "number"
  ) {
    const value = resolved.operator === "-" ? -resolved.argument.value : resolved.argument.value;
    return Number.isInteger(value) ? value : undefined;
  }
}

/** The name of the method a call invokes: `push` for `a.push(x)`. */
function aliasMutationMethod(mutation: NodeOf<"CallExpression">): string | undefined {
  const { callee } = mutation;
  if (callee.type !== "MemberExpression") return undefined;
  const { property } = callee;
  return property.type === "Identifier" || property.type === "PrivateIdentifier"
    ? property.name
    : undefined;
}

export function aliasArrayElementsAt(
  state: AliasState,
  value: Node,
  position: number,
): Range[] | null | undefined {
  const events = state.arrayMutations.get(value);
  if (!events || value.type !== "ArrayExpression") return;
  const elements: Array<Range | undefined> = value.elements.map((element) =>
    element ? [element.start, element.end] : undefined,
  );
  let changed = false;
  for (const { position: writePosition, member, mutation, argumentsByBinding } of events.toSorted(
    (left, right) => left.position - right.position,
  )) {
    if (writePosition > position) break;
    const argumentRange = (argument: Node): Range => {
      const bound = aliasBoundArgument(state, argument, argumentsByBinding);
      return [bound.start, bound.end];
    };
    const expandedRanges = (arguments_: Node[]) =>
      arguments_.flatMap((argument) =>
        aliasExpandMutationArgument(state, aliasBoundArgument(state, argument, argumentsByBinding)),
      );
    const index = member?.computed ? aliasIntegerLiteral(member.property) : undefined;
    if (
      mutation?.type === "AssignmentExpression" &&
      mutation.operator === "=" &&
      index !== undefined &&
      index >= 0
    ) {
      elements[index] = argumentRange(mutation.right);
      changed = true;
    } else if (mutation?.type === "CallExpression") {
      let applied = false;
      const [first, second] = mutation.arguments;
      switch (aliasMutationMethod(mutation)) {
        case "push":
          elements.push(...expandedRanges(mutation.arguments));
          applied = true;
          break;
        case "unshift":
          elements.unshift(...expandedRanges(mutation.arguments));
          applied = true;
          break;
        case "pop":
          elements.pop();
          applied = true;
          break;
        case "shift":
          elements.shift();
          applied = true;
          break;
        case "splice": {
          const start = aliasIntegerLiteral(first);
          const deleteCount = aliasIntegerLiteral(second);
          if (start === undefined || deleteCount === undefined) break;
          elements.splice(start, deleteCount, ...expandedRanges(mutation.arguments.slice(2)));
          applied = true;
          break;
        }
        case "fill": {
          const bounds = mutation.arguments
            .slice(1)
            .map((bound) => aliasIntegerBound(state, bound));
          if (
            mutation.arguments.length < 1 ||
            mutation.arguments.length > 3 ||
            !bounds.every((bound) => bound !== undefined)
          )
            return null;
          elements.fill(argumentRange(first), bounds[0], bounds[1]);
          applied = true;
          break;
        }
      }
      if (applied) changed = true;
      else if (!member) return null;
    } else return null;
  }
  return changed ? elements.filter((range) => range !== undefined) : [[value.start, value.end]];
}

function aliasExpandMutationArgument(
  state: AliasState,
  argument: Node,
  seen = new Set<Node>(),
): Range[] {
  if (argument.type !== "SpreadElement") return [[argument.start, argument.end]];
  const value = aliasResolveImmutable(state, argument.argument);
  if (value.type !== "ArrayExpression" || seen.has(value)) return [];
  return value.elements.flatMap((element) =>
    element ? aliasExpandMutationArgument(state, element, new Set([...seen, value])) : [],
  );
}

function aliasVisitMutation(
  state: AliasState,
  node: Node,
  executionPosition?: number,
  argumentsByBinding?: ArgumentBindings,
) {
  if (node.type === "AssignmentExpression") {
    aliasRecordArrayMutation(state, node.left, true, node, executionPosition, argumentsByBinding);
    if (node.operator === "=" && node.left.type === "MemberExpression") {
      const object = aliasResolveImmutable(state, node.left.object);
      const key = aliasMemberKey(node.left);
      if (object.type === "ObjectExpression" && key !== undefined) {
        const writes = state.objectMutations.get(object) ?? [];
        writes.push({ position: executionPosition ?? node.end, key, value: node.right });
        state.objectMutations.set(object, writes);
      }
    }
  } else if (
    node.type === "UpdateExpression" ||
    (node.type === "UnaryExpression" && node.operator === "delete")
  )
    aliasRecordArrayMutation(
      state,
      node.argument,
      true,
      node,
      executionPosition,
      argumentsByBinding,
    );
  else if (node.type === "CallExpression") {
    if (node.callee.type === "MemberExpression")
      aliasRecordArrayMutation(
        state,
        node.callee,
        true,
        node,
        executionPosition,
        argumentsByBinding,
      );
    const serializesArray =
      node.callee.type === "MemberExpression" &&
      memberPath(node.callee) === "JSON.stringify" &&
      !state.references.get(node.callee.object.start)?.resolved;
    if (!serializesArray)
      for (const argument of node.arguments)
        if (argument.type !== "SpreadElement")
          aliasRecordArrayMutation(
            state,
            argument,
            false,
            node,
            executionPosition,
            argumentsByBinding,
          );
  }
}

function aliasCalledFunction(
  state: AliasState,
  node: Node | null | undefined,
): FunctionNode | undefined {
  if (isFunctionNode(node)) return node;
  if (node?.type !== "Identifier") return;
  const definition = state.references.get(node.start)?.resolved?.defs[0];
  if (definition?.type === "FunctionName") {
    const declared = scopeNode(definition.node);
    return isFunctionNode(declared) ? declared : undefined;
  }
  const value = aliasResolveImmutable(state, node);
  if (isFunctionNode(value) && value.type !== "FunctionDeclaration") return value;
}

function aliasIsConfigHelper(state: AliasState, callee: Node): boolean {
  const node = aliasResolveImmutable(state, callee);
  const identifier = node.type === "MemberExpression" ? node.object : node;
  if (identifier.type !== "Identifier") return false;
  const definition = state.references.get(identifier.start)?.resolved?.defs[0];
  if (
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.init?.type === "CallExpression" &&
    definition.node.init.callee.type === "Identifier" &&
    definition.node.init.callee.name === "require" &&
    !state.references.get(definition.node.init.callee.range[0])?.resolved &&
    definition.node.init.arguments[0]?.type === "Literal" &&
    isViteConfigModule(definition.node.init.arguments[0].value)
  ) {
    if (node.type === "MemberExpression")
      return !node.computed && aliasMemberKey(node) === "defineConfig";
    if (definition.node.id.type === "ObjectPattern")
      return definition.node.id.properties.some(
        (property) =>
          property.type === "Property" &&
          propertyName(scopeNode(property)) === "defineConfig" &&
          property.value.type === "Identifier" &&
          property.value.name === identifier.name,
      );
  }
  if (
    definition?.type !== "ImportBinding" ||
    definition.parent.type !== "ImportDeclaration" ||
    !isViteConfigModule(definition.parent.source.value)
  )
    return false;
  if (node.type === "MemberExpression")
    return (
      (definition.node.type === "ImportNamespaceSpecifier" ||
        definition.node.type === "ImportDefaultSpecifier") &&
      !node.computed &&
      aliasMemberKey(node) === "defineConfig"
    );
  return (
    definition.node.type === "ImportSpecifier" &&
    propertyKey(scopeNode(definition.node.imported), false) === "defineConfig"
  );
}

function aliasCollectExecutedFunction(
  state: AliasState,
  node: FunctionNode | undefined,
  position?: number,
  args: Node[] = [],
  callSite = position,
) {
  if (!node) return;
  const invocation = `${position}:${callSite}`;
  if (state.executedFunctions.get(node)?.has(invocation)) return;
  const invocations = state.executedFunctions.get(node) ?? new Set<string>();
  invocations.add(invocation);
  state.executedFunctions.set(node, invocations);
  if (position !== undefined && !state.executionRanges.has(position))
    state.executionRanges.set(position, [node.start, node.end]);
  const previous = state.activeBindings;
  const bindings: ArgumentBindings = new Map(previous);
  state.activeBindings = bindings;
  node.params.forEach((parameter, index) => {
    const identifier = parameter.type === "AssignmentPattern" ? parameter.left : parameter;
    const argument = args.at(index);
    const value =
      parameter.type === "AssignmentPattern" && aliasIsMissing(state, argument)
        ? parameter.right
        : argument;
    if (identifier.type === "Identifier" && value) bindings.set(identifier.start, value);
  });
  aliasCollectMutations(
    state,
    node.body,
    position !== undefined && (position < node.start || position > node.end) ? position : undefined,
  );
  state.activeBindings = previous;
}

export function aliasCollectMutations(
  state: AliasState,
  node: Node | null | undefined,
  executionPosition?: number,
) {
  if (!node || isFunctionNode(node)) return;
  if (node.type === "BlockStatement" || node.type === "Program") {
    for (const statement of node.body) {
      aliasCollectMutations(state, statement, executionPosition);
      if (visitReturnValues(statement, () => {})) break;
    }
    return;
  }
  if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
    const condition = staticBoolean(node.test);
    aliasCollectMutations(state, node.test, executionPosition);
    if (condition !== false) aliasCollectMutations(state, node.consequent, executionPosition);
    if (condition !== true) aliasCollectMutations(state, node.alternate, executionPosition);
    return;
  }
  if (node.type === "LogicalExpression") {
    const left = aliasResolveImmutable(state, node.left);
    const condition =
      node.operator === "??"
        ? left.type === "Literal"
          ? left.value == null
          : isDefinitelyNonNullish(left)
            ? false
            : undefined
        : staticBoolean(left);
    aliasCollectMutations(state, node.left, executionPosition);
    if (condition === undefined || (node.operator === "||" ? !condition : condition))
      aliasCollectMutations(state, node.right, executionPosition);
    return;
  }
  if (node.type === "ExportDefaultDeclaration")
    aliasCollectExecutedFunction(state, aliasCalledFunction(state, node.declaration), node.start);
  if (node.type === "CallExpression") {
    aliasCollectExecutedFunction(
      state,
      aliasCalledFunction(state, node.callee),
      executionPosition ?? node.start,
      node.arguments,
      node.start,
    );
    if (aliasIsConfigHelper(state, node.callee))
      aliasCollectExecutedFunction(
        state,
        aliasCalledFunction(state, node.arguments[0]),
        executionPosition ?? node.start,
        [],
        node.start,
      );
  }
  aliasVisitMutation(state, node, executionPosition, state.activeBindings);
  for (const child of aliasChildren(state, node))
    aliasCollectMutations(state, child, executionPosition);
}
