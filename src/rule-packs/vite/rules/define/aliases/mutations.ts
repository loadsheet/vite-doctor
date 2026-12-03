import { propertyName, memberPath, type AnyNode } from "../../shared.js";
import { staticBoolean, isDefinitelyNonNullish, visitReturnValues } from "../control-flow.js";
import { VITE_CONFIG_MODULES, type AliasState } from "./state.js";

export function aliasResolveImmutable(
  state: AliasState,
  node: AnyNode,
  seen = new Set<AnyNode>(),
): AnyNode {
  if (!node || node.type !== "Identifier" || seen.has(node)) return node;
  seen.add(node);
  const reference = state.references.get(node.range[0]);
  const definition = reference?.resolved?.defs[0];
  if (
    reference?.resolved?.defs.length === 1 &&
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.id.type === "Identifier" &&
    definition.node.init
  )
    return aliasResolveImmutable(state, definition.node.init, seen);
  if (
    reference?.resolved?.defs.length === 1 &&
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.init
  ) {
    const project = (pattern: AnyNode, input: AnyNode): AnyNode => {
      input = aliasResolveImmutable(state, input, new Set(seen));
      if (pattern.type === "Identifier") return pattern.name === node.name ? input : undefined;
      if (pattern.type === "AssignmentPattern") {
        const value = project(pattern.left, input);
        return value?.type === "Identifier" && value.name === "undefined"
          ? pattern.right
          : (value ?? project(pattern.left, pattern.right));
      }
      if (pattern.type === "ArrayPattern" && input?.type === "ArrayExpression") {
        for (const [index, element] of pattern.elements.entries()) {
          if (!element) continue;
          const value = project(element, input.elements[index]);
          if (value) return value;
        }
      }
      if (pattern.type === "ObjectPattern" && input?.type === "ObjectExpression") {
        for (const property of pattern.properties) {
          if (property.type !== "Property") continue;
          const key = propertyName(property.key);
          const match = input.properties.findLast(
            (item: AnyNode) => item.type === "Property" && propertyName(item.key) === key,
          );
          const value = project(property.value, match?.value);
          if (value) return value;
        }
      }
    };
    const value = project(definition.node.id, definition.node.init);
    if (value) return aliasResolveImmutable(state, value, seen);
  }
  return node;
}

function aliasRecordArrayMutation(
  state: AliasState,
  node: AnyNode,
  memberWrite = false,
  mutation?: AnyNode,
  executionPosition?: number,
  argumentsByBinding?: Map<number, AnyNode>,
) {
  if (!node) return;
  const member = memberWrite && node.type === "MemberExpression" ? node : undefined;
  while (memberWrite && node.type === "MemberExpression") node = node.object;
  const value = aliasResolveImmutable(state, node);
  if (value.type !== "ArrayExpression") return;
  const events = state.arrayMutations.get(value) ?? [];
  const executionRange =
    executionPosition === undefined ? undefined : state.executionRanges.get(executionPosition);
  const localArray =
    executionRange && value.range[0] >= executionRange[0] && value.range[1] <= executionRange[1];
  events.push({
    position: localArray
      ? (mutation?.range[1] ?? node.range[1])
      : (executionPosition ?? mutation?.range[1] ?? node.range[1]),
    member,
    mutation,
    argumentsByBinding,
  });
  state.arrayMutations.set(value, events);
}

export function aliasArrayElementsAt(state: AliasState, value: AnyNode, position: number) {
  const events = state.arrayMutations.get(value);
  if (!events) return;
  const elements: Array<[number, number] | undefined> = value.elements.map(
    (element: AnyNode) => element?.range,
  );
  let changed = false;
  for (const { position: writePosition, member, mutation, argumentsByBinding } of events.toSorted(
    (left, right) => left.position - right.position,
  )) {
    const argumentValue = (argument: AnyNode) => {
      const binding =
        argument?.type === "Identifier"
          ? state.references.get(argument.range[0])?.resolved?.identifiers[0]?.range[0]
          : undefined;
      return (binding !== undefined && argumentsByBinding?.get(binding)) || argument;
    };
    if (writePosition > position) break;
    if (
      member &&
      mutation?.type === "AssignmentExpression" &&
      mutation.operator === "=" &&
      member.computed &&
      member.property.type === "Literal" &&
      Number.isInteger(member.property.value) &&
      member.property.value >= 0
    ) {
      elements[member.property.value] = argumentValue(mutation.right).range;
      changed = true;
    } else if (mutation?.type === "CallExpression" && mutation.callee.property?.name === "push") {
      elements.push(
        ...mutation.arguments.flatMap((argument: AnyNode) =>
          aliasExpandMutationArgument(state, argumentValue(argument)),
        ),
      );
      changed = true;
    } else if (
      mutation?.type === "CallExpression" &&
      mutation.callee.property?.name === "unshift"
    ) {
      elements.unshift(
        ...mutation.arguments.flatMap((argument: AnyNode) =>
          aliasExpandMutationArgument(state, argumentValue(argument)),
        ),
      );
      changed = true;
    } else if (mutation?.type === "CallExpression" && mutation.callee.property?.name === "pop") {
      elements.pop();
      changed = true;
    } else if (mutation?.type === "CallExpression" && mutation.callee.property?.name === "shift") {
      elements.shift();
      changed = true;
    } else if (
      mutation?.type === "CallExpression" &&
      mutation.callee.property?.name === "splice" &&
      mutation.arguments.length >= 2 &&
      mutation.arguments.slice(0, 2).every((argument: AnyNode) => argument.type === "Literal") &&
      mutation.arguments.slice(0, 2).every((argument: AnyNode) => Number.isInteger(argument.value))
    ) {
      elements.splice(
        mutation.arguments[0].value,
        mutation.arguments[1].value,
        ...mutation.arguments
          .slice(2)
          .flatMap((argument: AnyNode) =>
            aliasExpandMutationArgument(state, argumentValue(argument)),
          ),
      );
      changed = true;
    } else if (mutation?.type === "CallExpression" && mutation.callee.property?.name === "fill") {
      const bounds = mutation.arguments.slice(1).map((argument: AnyNode) => {
        const resolved = aliasResolveImmutable(state, argument);
        if (resolved.type === "Literal") return resolved.value;
        if (
          resolved.type === "UnaryExpression" &&
          ["+", "-"].includes(resolved.operator) &&
          resolved.argument.type === "Literal" &&
          typeof resolved.argument.value === "number"
        )
          return resolved.operator === "-" ? -resolved.argument.value : +resolved.argument.value;
      });
      if (
        mutation.arguments.length < 1 ||
        mutation.arguments.length > 3 ||
        !bounds.every((bound: unknown) => Number.isInteger(bound))
      )
        return null;
      elements.fill(
        argumentValue(mutation.arguments[0]).range,
        bounds[0] as number | undefined,
        bounds[1] as number | undefined,
      );
      changed = true;
    } else if (mutation?.type !== "CallExpression" || !member) {
      return null;
    }
  }
  return changed ? elements.filter((range) => range != null) : [value.range];
}

function aliasExpandMutationArgument(
  state: AliasState,
  argument: AnyNode,
  seen = new Set<AnyNode>(),
): [number, number][] {
  if (argument.type !== "SpreadElement") return [argument.range];
  const value = aliasResolveImmutable(state, argument.argument);
  if (value.type !== "ArrayExpression" || seen.has(value)) return [];
  return value.elements.flatMap((element: AnyNode) =>
    element ? aliasExpandMutationArgument(state, element, new Set([...seen, value])) : [],
  );
}

function aliasVisitMutation(
  state: AliasState,
  node: AnyNode,
  executionPosition?: number,
  argumentsByBinding?: Map<number, AnyNode>,
) {
  if (node.type === "AssignmentExpression") {
    aliasRecordArrayMutation(state, node.left, true, node, executionPosition, argumentsByBinding);
    if (node.operator === "=" && node.left.type === "MemberExpression") {
      const object = aliasResolveImmutable(state, node.left.object);
      const key = node.left.computed
        ? node.left.property.type === "Literal"
          ? String(node.left.property.value)
          : undefined
        : node.left.property.name;
      if (object.type === "ObjectExpression" && key !== undefined) {
        const writes = state.objectMutations.get(object) ?? [];
        writes.push({ position: executionPosition ?? node.range[1], key, value: node.right });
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
      memberPath(node.callee) === "JSON.stringify" &&
      !state.references.get(node.callee.object.range[0])?.resolved;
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

function aliasCalledFunction(state: AliasState, node: AnyNode): AnyNode {
  if (["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type))
    return node;
  if (node.type !== "Identifier") return;
  const definition = state.references.get(node.range[0])?.resolved?.defs[0];
  if (definition?.type === "FunctionName") return definition.node;
  const value = aliasResolveImmutable(state, node);
  if (["FunctionExpression", "ArrowFunctionExpression"].includes(value.type)) return value;
}

function aliasIsConfigHelper(state: AliasState, node: AnyNode) {
  node = aliasResolveImmutable(state, node);
  const identifier = node.type === "MemberExpression" ? node.object : node;
  if (identifier.type !== "Identifier") return false;
  const definition = state.references.get(identifier.range[0])?.resolved?.defs[0];
  if (
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.init?.type === "CallExpression" &&
    definition.node.init.callee.type === "Identifier" &&
    definition.node.init.callee.name === "require" &&
    !state.references.get(definition.node.init.callee.range[0])?.resolved &&
    definition.node.init.arguments[0]?.type === "Literal" &&
    VITE_CONFIG_MODULES.includes(definition.node.init.arguments[0].value as string)
  ) {
    if (node.type === "MemberExpression")
      return !node.computed && node.property.name === "defineConfig";
    if (definition.node.id.type === "ObjectPattern")
      return definition.node.id.properties.some(
        (property: AnyNode) =>
          property.type === "Property" &&
          propertyName(property.key) === "defineConfig" &&
          property.value.name === identifier.name,
      );
  }
  if (
    definition?.type !== "ImportBinding" ||
    definition.parent.type !== "ImportDeclaration" ||
    !VITE_CONFIG_MODULES.includes(definition.parent.source.value as string)
  )
    return false;
  if (node.type === "MemberExpression")
    return (
      (definition.node.type === "ImportNamespaceSpecifier" ||
        definition.node.type === "ImportDefaultSpecifier") &&
      !node.computed &&
      node.property.name === "defineConfig"
    );
  return (
    definition.node.type === "ImportSpecifier" &&
    propertyName(definition.node.imported) === "defineConfig"
  );
}

function aliasCollectExecutedFunction(
  state: AliasState,
  node?: AnyNode,
  position?: number,
  args: AnyNode[] = [],
  callSite = position,
) {
  if (!node) return;
  const invocation = `${position}:${callSite}`;
  if (state.executedFunctions.get(node)?.has(invocation)) return;
  const invocations = state.executedFunctions.get(node) ?? new Set<string>();
  invocations.add(invocation);
  state.executedFunctions.set(node, invocations);
  if (position !== undefined && !state.executionRanges.has(position))
    state.executionRanges.set(position, node.range);
  const previous = state.activeBindings;
  state.activeBindings = new Map(previous);
  node.params?.forEach((parameter: AnyNode, index: number) => {
    const identifier = parameter.type === "AssignmentPattern" ? parameter.left : parameter;
    const argument = args[index];
    const missing =
      !argument ||
      (argument.type === "Identifier" &&
        argument.name === "undefined" &&
        !state.references.get(argument.range[0])?.resolved) ||
      (argument.type === "UnaryExpression" && argument.operator === "void");
    const value = parameter.type === "AssignmentPattern" && missing ? parameter.right : argument;
    if (identifier.type === "Identifier" && value)
      state.activeBindings!.set(identifier.range[0], value);
  });
  aliasCollectMutations(
    state,
    node.body,
    position !== undefined && (position < node.range[0] || position > node.range[1])
      ? position
      : undefined,
  );
  state.activeBindings = previous;
}

export function aliasCollectMutations(
  state: AliasState,
  node: AnyNode,
  executionPosition?: number,
) {
  if (!node) return;
  if (["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type))
    return;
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
    if (
      condition === undefined ||
      (node.operator === "&&" ? condition : node.operator === "??" ? condition : !condition)
    )
      aliasCollectMutations(state, node.right, executionPosition);
    return;
  }
  if (node.type === "ExportDefaultDeclaration")
    aliasCollectExecutedFunction(
      state,
      aliasCalledFunction(state, node.declaration),
      node.range[0],
    );
  if (node.type === "CallExpression") {
    aliasCollectExecutedFunction(
      state,
      aliasCalledFunction(state, node.callee),
      executionPosition ?? node.range[0],
      node.arguments,
      node.range[0],
    );
    if (aliasIsConfigHelper(state, node.callee))
      aliasCollectExecutedFunction(
        state,
        aliasCalledFunction(state, node.arguments[0]),
        executionPosition ?? node.range[0],
        [],
        node.range[0],
      );
  }
  aliasVisitMutation(state, node, executionPosition, state.activeBindings);
  for (const key of state.parsed.visitorKeys[node.type] ?? []) {
    const child = node[key];
    if (Array.isArray(child))
      child.forEach((item: AnyNode) => aliasCollectMutations(state, item, executionPosition));
    else if (child) aliasCollectMutations(state, child, executionPosition);
  }
}
