import type { AnyNode } from "../../../../../core/rule-authoring.js";
import { resolveLocalBinding, UNBOUNDED_REFERENCE } from "./bindings.js";
import { memoizeAnalysis, scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import { hasPriorAliasWrite } from "./returns.js";
import { patternPath } from "./projection.js";

export function isUndefinedValue(
  node: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
  scope = node,
): boolean {
  return (
    !node ||
    (node.type === "Identifier" &&
      node.name === "undefined" &&
      !resolveLocalBinding(parents.has(node) ? node : scope, "undefined", parents)) ||
    (node.type === "UnaryExpression" && node.operator === "void")
  );
}

export function constructorReturnsPrimitive(
  value: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
): boolean {
  if (isUndefinedValue(value, parents)) return true;
  if (value.type === "BinaryExpression" && value.operator === "in") {
    const right = unwrapExpression(value.right);
    if (right?.type === "Literal" && !right.regex) return false;
  }
  if (
    ["BinaryExpression", "UnaryExpression", "UpdateExpression", "TemplateLiteral"].includes(
      value.type,
    )
  )
    return true;
  if (value.type === "Literal") return !value.regex;
  if (value.type === "SequenceExpression")
    return constructorReturnsPrimitive(value.expressions.at(-1), parents);
  if (value.type === "AssignmentExpression" && value.operator === "=")
    return constructorReturnsPrimitive(value.right, parents);
  if (value.type === "LogicalExpression") {
    const selector = staticPrimitiveValue(value.left, parents);
    if (selector.known) {
      const selectsRight =
        value.operator === "??"
          ? selector.value == null
          : value.operator === "&&"
            ? Boolean(selector.value)
            : !selector.value;
      return constructorReturnsPrimitive(selectsRight ? value.right : value.left, parents);
    }
    return (
      constructorReturnsPrimitive(value.left, parents) &&
      constructorReturnsPrimitive(value.right, parents)
    );
  }
  if (value.type === "ConditionalExpression") {
    const selector = staticPrimitiveValue(value.test, parents);
    if (selector.known)
      return constructorReturnsPrimitive(
        selector.value ? value.consequent : value.alternate,
        parents,
      );
    return (
      constructorReturnsPrimitive(value.consequent, parents) &&
      constructorReturnsPrimitive(value.alternate, parents)
    );
  }
  return false;
}

function staticPrimitiveValue(node: AnyNode, parents: WeakMap<AnyNode, AnyNode>) {
  const value = unwrapExpression(node);
  if (isUndefinedValue(value, parents)) return { known: true, value: undefined };
  if (value?.type === "Literal" && !value.regex) return { known: true, value: value.value };
  return { known: false, value: undefined };
}

export function parameterValue(
  pattern: AnyNode,
  fn: AnyNode,
  call: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
  method: string | null,
  callback = false,
): AnyNode {
  const index = fn.params?.indexOf(pattern) ?? -1;
  if (index >= 0) {
    if (callback) {
      return callbackParameterValue(index, call, parents);
    }
    const args =
      method === "call"
        ? call.arguments.slice(1)
        : method === "apply"
          ? call.arguments[1]?.type === "ArrayExpression"
            ? call.arguments[1].elements
            : null
          : call.arguments;
    if (!args) return undefined;
    if (args.slice(0, index + 1).some((arg: AnyNode) => arg?.type === "SpreadElement"))
      return undefined;
    return args[index] ?? null;
  }
  const parent = parents.get(pattern);
  if (parent?.type === "AssignmentPattern" && parent.left === pattern) {
    const value = parameterValue(parent, fn, call, parents, method, callback);
    return value === undefined
      ? undefined
      : isUndefinedValue(value, parents)
        ? parent.right
        : value;
  }
  if (parent?.type === "Property" && parent.value === pattern) {
    const value = parameterValue(parents.get(parent), fn, call, parents, method, callback);
    const key = parent.computed ? parent.key?.value : (parent.key?.name ?? parent.key?.value);
    if (value?.type !== "ObjectExpression" || key === undefined) return undefined;
    for (const property of [...value.properties].reverse()) {
      if (property.type === "SpreadElement") return undefined;
      const propertyKey = property.computed
        ? property.key?.value
        : (property.key?.name ?? property.key?.value);
      if (propertyKey === undefined) return undefined;
      if (String(propertyKey) === String(key)) return property.value;
    }
    return null;
  }
  if (parent?.type === "ArrayPattern") {
    const value = parameterValue(parent, fn, call, parents, method, callback);
    const index = parent.elements.indexOf(pattern);
    if (value?.type !== "ArrayExpression" || index < 0) return undefined;
    if (value.elements.slice(0, index + 1).some((item: AnyNode) => item?.type === "SpreadElement"))
      return undefined;
    return value.elements[index] ?? null;
  }
  return undefined;
}

function callbackParameterValue(
  index: number,
  call: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
): AnyNode {
  const method = call.callee?.computed ? call.callee.property?.value : call.callee?.property?.name;
  if (method === "from" && call.callee?.object?.name !== "Array") return undefined;
  const input = method === "from" ? call.arguments[0] : call.callee?.object;
  const receiver = unwrapExpression(input);
  const array =
    receiver?.type === "ArrayExpression" ? receiver : resolveLocalValue(receiver, parents);
  if (
    array?.type !== "ArrayExpression" ||
    array.elements.some((element: AnyNode) => element?.type === "SpreadElement")
  )
    return undefined;
  const visitsHoles =
    method === "from" || ["find", "findIndex", "findLast", "findLastIndex"].includes(method);
  const elements = visitsHoles ? array.elements : array.elements.filter(Boolean);
  if (["reduce", "reduceRight"].includes(method)) {
    if (index === 0) {
      const initial =
        call.arguments.length > 1
          ? call.arguments[1]
          : elements[method === "reduce" ? 0 : elements.length - 1];
      if (isUndefinedValue(initial, parents)) return null;
      if (elements.length > (call.arguments.length > 1 ? 1 : 2)) return undefined;
      return initial;
    }
    if (index === 1) {
      const values =
        call.arguments.length > 1
          ? elements
          : elements.slice(method === "reduce" ? 1 : 0, method === "reduceRight" ? -1 : undefined);
      return values.some((element: AnyNode) => isUndefinedValue(element, parents))
        ? null
        : values[0];
    }
    if (index === 2) return { type: "Literal", value: 0 };
    if (index === 3) return array;
    return null;
  }
  if (["sort", "toSorted"].includes(method)) {
    if (index > 1) return null;
    return elements.find((element: AnyNode) => !isUndefinedValue(element, parents));
  }
  if (index === 1) return { type: "Literal", value: 0 };
  if (index === 2 && method !== "from") return array;
  if (index !== 0) return null;
  return elements.some((element: AnyNode) => isUndefinedValue(element, parents))
    ? null
    : elements[0];
}

export function arrayElementCount(array: AnyNode, includeHoles: boolean): number {
  let count = 0;
  for (const element of array.elements ?? []) {
    if (element?.type === "SpreadElement") {
      if (element.argument?.type !== "ArrayExpression") return Infinity;
      count += arrayElementCount(element.argument, true);
    } else if (element || includeHoles) count++;
  }
  return count;
}

export function unwrapExpression(node: AnyNode): AnyNode {
  while (
    [
      "ParenthesizedExpression",
      "TSAsExpression",
      "TSSatisfiesExpression",
      "TSNonNullExpression",
      "TSTypeAssertion",
      "TSInstantiationExpression",
    ].includes(node?.type)
  )
    node = node.expression;
  return node;
}

const localValues = new WeakMap<object, Map<unknown, unknown>>();

export function resolveLocalValue(
  node: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
  seen = new Set<AnyNode>(),
  path: string[] = [],
  referenceScope = node,
): AnyNode {
  if (seen.size || path.length) return computeLocalValue(node, parents, seen, path, referenceScope);
  return memoizeAnalysis(localValues, parents, [node, referenceScope], () =>
    computeLocalValue(node, parents, seen, path, referenceScope),
  );
}

function computeLocalValue(
  node: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
  seen: Set<AnyNode>,
  path: string[],
  referenceScope: AnyNode,
): AnyNode {
  node = unwrapExpression(node);
  if (!node || seen.has(node)) return null;
  seen.add(node);
  if (node.type === "Identifier") {
    const binding = resolveLocalBinding(
      parents.has(node) ? node : referenceScope,
      node.name,
      parents,
    );
    if (!binding) return null;
    if (binding.type !== "VariableDeclarator") return binding;
    let scope = binding;
    while (parents.get(scope)) scope = parents.get(scope);
    if (hasPriorAliasWrite(parents.has(node) ? node : UNBOUNDED_REFERENCE, binding, scope, parents))
      return null;
    const bindingPath = patternPath(binding.id, node.name) ?? [];
    const projectedPath = [...bindingPath, ...path];
    let memberWritten = false;
    scriptNodesOfType(scope, "AssignmentExpression").forEach((write) => {
      if (write.type !== "AssignmentExpression" || write.start >= (node.start ?? Infinity)) return;
      let target = unwrapExpression(write.left);
      if (target?.type !== "MemberExpression") return;
      const writtenPath: (string | undefined)[] = [];
      while (target?.type === "MemberExpression") {
        const key = target.computed ? target.property?.value : target.property?.name;
        writtenPath.unshift(key === undefined ? undefined : String(key));
        target = unwrapExpression(target.object);
      }
      if (
        target?.type === "Identifier" &&
        resolveLocalBinding(write, target.name, parents) === binding &&
        !writtenPath.some(
          (key, index) =>
            key !== undefined && projectedPath[index] !== undefined && key !== projectedPath[index],
        )
      )
        memberWritten = true;
    });
    if (memberWritten) return null;
    let value = resolveLocalValue(binding.init, parents, seen, projectedPath);
    for (const key of bindingPath) value = localObjectProperty(value, key);
    return value;
  }
  if (node.type === "CallExpression") {
    const fn = resolveLocalValue(node.callee, parents, seen);
    if (!fn || fn.async || fn.generator) return null;
    if (fn.type === "ArrowFunctionExpression" && fn.body.type !== "BlockStatement")
      return resolveLocalValue(fn.body, parents, seen);
    const returned = fn.body?.body?.filter(
      (statement: AnyNode) => statement.type === "ReturnStatement",
    );
    if (returned?.length !== 1) return null;
    return resolveLocalValue(returned[0].argument, parents, seen);
  }
  if (node.type === "MemberExpression") {
    const key = node.computed ? node.property?.value : node.property?.name;
    return key === undefined
      ? null
      : localObjectProperty(
          resolveLocalValue(node.object, parents, seen, [String(key), ...path], referenceScope),
          String(key),
        );
  }
  return node;
}

export function localObjectProperty(value: AnyNode, key: string): AnyNode {
  if (value?.type !== "ObjectExpression") return null;
  for (const property of value.properties.toReversed()) {
    const name = property.computed
      ? property.key?.value
      : (property.key?.name ?? property.key?.value);
    if (property.type === "SpreadElement" || name === undefined) return null;
    if (String(name) === key)
      return property.kind === "get" ? null : unwrapExpression(property.value);
  }
  return null;
}
