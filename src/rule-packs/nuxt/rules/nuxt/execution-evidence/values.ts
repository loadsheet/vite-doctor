import type { Expression } from "oxc-parser";
import {
  type FunctionNode,
  isFunctionNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import {
  memberKeyValue,
  type Parents,
  propertyKeyValue,
  resolveLocalBinding,
  UNBOUNDED_REFERENCE,
} from "./bindings.js";
import { memoizeAnalysis, scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import { hasPriorAliasWrite } from "./returns.js";
import { patternPath } from "./projection.js";

type LiteralValue = NodeOf<"Literal">["value"] | undefined;
// A call or `new` expression: parameter values read only its callee and arguments.
type Invocation = NodeOf<"CallExpression" | "NewExpression">;

export function isUndefinedValue(
  node: Node | null | undefined,
  parents: Parents,
  scope: Node | null | undefined = node,
): boolean {
  return (
    !node ||
    (node.type === "Identifier" &&
      node.name === "undefined" &&
      !resolveLocalBinding(parents.has(node) ? node : scope, "undefined", parents)) ||
    (node.type === "UnaryExpression" && node.operator === "void")
  );
}

export function constructorReturnsPrimitive(value: Node, parents: Parents): boolean {
  if (isUndefinedValue(value, parents)) return true;
  if (value.type === "BinaryExpression" && value.operator === "in") {
    const right = unwrapExpression(value.right);
    if (right.type === "Literal" && !("regex" in right)) return false;
  }
  if (
    value.type === "BinaryExpression" ||
    value.type === "UnaryExpression" ||
    value.type === "UpdateExpression" ||
    value.type === "TemplateLiteral"
  )
    return true;
  if (value.type === "Literal") return !("regex" in value);
  if (value.type === "SequenceExpression") {
    const last = value.expressions.at(-1);
    return !last || constructorReturnsPrimitive(last, parents);
  }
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

function staticPrimitiveValue(
  node: Node,
  parents: Parents,
): { known: boolean; value: LiteralValue } {
  const value = unwrapExpression(node);
  if (isUndefinedValue(value, parents)) return { known: true, value: undefined };
  if (value.type === "Literal" && !("regex" in value)) return { known: true, value: value.value };
  return { known: false, value: undefined };
}

// A literal that stands for the `0` index a callback receives; each call makes its own, as
// memoized analyses compare nodes by identity.
function zeroLiteral(): NodeOf<"Literal"> {
  // Synthetic: consumers read only `type` and `value`; the empty span points at no source.
  return { type: "Literal", value: 0, raw: "0", start: 0, end: 0 };
}

export function parameterValue(
  pattern: Node,
  fn: FunctionNode,
  call: Invocation,
  parents: Parents,
  method: string | null,
  callback = false,
): Node | null | undefined {
  const index = fn.params.findIndex((param) => param === pattern);
  if (index >= 0) {
    if (callback) {
      return callbackParameterValue(index, call, parents);
    }
    const applied = call.arguments.at(1);
    const args =
      method === "call"
        ? call.arguments.slice(1)
        : method === "apply"
          ? applied?.type === "ArrayExpression"
            ? applied.elements
            : null
          : call.arguments;
    if (!args) return undefined;
    if (args.slice(0, index + 1).some((arg) => arg?.type === "SpreadElement")) return undefined;
    return args.at(index) ?? null;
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
    const objectPattern = parents.get(parent);
    const value =
      objectPattern && parameterValue(objectPattern, fn, call, parents, method, callback);
    const key = propertyKeyValue(parent);
    if (value?.type !== "ObjectExpression" || key === undefined) return undefined;
    for (const property of [...value.properties].reverse()) {
      if (property.type === "SpreadElement") return undefined;
      const propertyKey = propertyKeyValue(property);
      if (propertyKey === undefined) return undefined;
      if (String(propertyKey) === String(key)) return property.value;
    }
    return null;
  }
  if (parent?.type === "ArrayPattern") {
    const value = parameterValue(parent, fn, call, parents, method, callback);
    const index = parent.elements.findIndex((element) => element === pattern);
    if (value?.type !== "ArrayExpression" || index < 0) return undefined;
    if (value.elements.slice(0, index + 1).some((item) => item?.type === "SpreadElement"))
      return undefined;
    return value.elements.at(index) ?? null;
  }
  return undefined;
}

export function isOneOf(value: unknown, names: readonly string[]): boolean {
  return typeof value === "string" && names.includes(value);
}

function callbackParameterValue(
  index: number,
  call: Invocation,
  parents: Parents,
): Node | null | undefined {
  const { callee } = call;
  const key = callee.type === "MemberExpression" ? memberKeyValue(callee) : undefined;
  const method = typeof key === "string" ? key : undefined;
  if (
    method === "from" &&
    !(
      callee.type === "MemberExpression" &&
      callee.object.type === "Identifier" &&
      callee.object.name === "Array"
    )
  )
    return undefined;
  const input =
    method === "from"
      ? call.arguments.at(0)
      : callee.type === "MemberExpression"
        ? callee.object
        : undefined;
  const receiver = unwrapExpression(input);
  const array =
    receiver?.type === "ArrayExpression" ? receiver : resolveLocalValue(receiver, parents);
  if (
    array?.type !== "ArrayExpression" ||
    array.elements.some((element) => element?.type === "SpreadElement")
  )
    return undefined;
  const visitsHoles =
    method === "from" || isOneOf(method, ["find", "findIndex", "findLast", "findLastIndex"]);
  const elements = visitsHoles ? array.elements : array.elements.filter(Boolean);
  if (isOneOf(method, ["reduce", "reduceRight"])) {
    if (index === 0) {
      const initial =
        call.arguments.length > 1
          ? call.arguments.at(1)
          : elements.at(method === "reduce" ? 0 : elements.length - 1);
      if (isUndefinedValue(initial, parents)) return null;
      if (elements.length > (call.arguments.length > 1 ? 1 : 2)) return undefined;
      return initial;
    }
    if (index === 1) {
      const values =
        call.arguments.length > 1
          ? elements
          : elements.slice(method === "reduce" ? 1 : 0, method === "reduceRight" ? -1 : undefined);
      return values.some((element) => isUndefinedValue(element, parents)) ? null : values.at(0);
    }
    if (index === 2) return zeroLiteral();
    if (index === 3) return array;
    return null;
  }
  if (isOneOf(method, ["sort", "toSorted"])) {
    if (index > 1) return null;
    return elements.find((element) => !isUndefinedValue(element, parents));
  }
  if (index === 1) return zeroLiteral();
  if (index === 2 && method !== "from") return array;
  if (index !== 0) return null;
  return elements.some((element) => isUndefinedValue(element, parents)) ? null : elements.at(0);
}

export function arrayElementCount(array: NodeOf<"ArrayExpression">, includeHoles: boolean): number {
  let count = 0;
  for (const element of array.elements) {
    if (element?.type === "SpreadElement") {
      if (element.argument.type !== "ArrayExpression") return Infinity;
      count += arrayElementCount(element.argument, true);
    } else if (element || includeHoles) count++;
  }
  return count;
}

type Wrapper = NodeOf<
  | "ParenthesizedExpression"
  | "TSAsExpression"
  | "TSSatisfiesExpression"
  | "TSNonNullExpression"
  | "TSTypeAssertion"
  | "TSInstantiationExpression"
>;

function isWrapper(node: Node): node is Wrapper {
  return (
    node.type === "ParenthesizedExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "TSInstantiationExpression"
  );
}

export function unwrapExpression<T extends Node | null | undefined>(node: T): T | Expression {
  let current: T | Expression = node;
  while (current && isWrapper(current)) current = current.expression;
  return current;
}

const localValues = new WeakMap<object, Map<unknown, unknown>>();

export function resolveLocalValue(
  node: Node | null | undefined,
  parents: Parents,
  seen = new Set<Node>(),
  path: string[] = [],
  referenceScope: Node | null | undefined = node,
): Node | null {
  if (seen.size || path.length) return computeLocalValue(node, parents, seen, path, referenceScope);
  return memoizeAnalysis(localValues, parents, [node, referenceScope], () =>
    computeLocalValue(node, parents, seen, path, referenceScope),
  );
}

function computeLocalValue(
  input: Node | null | undefined,
  parents: Parents,
  seen: Set<Node>,
  path: string[],
  referenceScope: Node | null | undefined,
): Node | null {
  const node = unwrapExpression(input);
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
    let scope: Node = binding;
    for (let parent = parents.get(scope); parent; parent = parents.get(scope)) scope = parent;
    if (
      scope !== parents.templateExpressionRoot &&
      hasPriorAliasWrite(parents.has(node) ? node : UNBOUNDED_REFERENCE, binding, scope, parents)
    )
      return null;
    const bindingPath = patternPath(binding.id, node.name) ?? [];
    const projectedPath = [...bindingPath, ...path];
    let memberWritten = false;
    for (const write of scriptNodesOfType(scope, "AssignmentExpression")) {
      if (write.start >= node.start) continue;
      let target: Node = unwrapExpression(write.left);
      if (target.type !== "MemberExpression") continue;
      const writtenPath: (string | undefined)[] = [];
      while (target.type === "MemberExpression") {
        const key = memberKeyValue(target);
        writtenPath.unshift(key === undefined ? undefined : String(key));
        target = unwrapExpression(target.object);
      }
      if (
        target.type === "Identifier" &&
        resolveLocalBinding(write, target.name, parents) === binding &&
        !writtenPath.some((key, index) => {
          const projected = projectedPath.at(index);
          return key !== undefined && projected !== undefined && key !== projected;
        })
      )
        memberWritten = true;
    }
    if (memberWritten) return null;
    let value = resolveLocalValue(binding.init, parents, seen, projectedPath);
    for (const key of bindingPath) value = localObjectProperty(value, key);
    return value;
  }
  if (node.type === "CallExpression") {
    const fn = resolveLocalValue(node.callee, parents, seen);
    if (!isFunctionNode(fn) || fn.async || fn.generator) return null;
    if (fn.type === "ArrowFunctionExpression" && fn.body.type !== "BlockStatement")
      return resolveLocalValue(fn.body, parents, seen);
    if (fn.body?.type !== "BlockStatement") return null;
    const returned = fn.body.body.filter((statement) => statement.type === "ReturnStatement");
    const only = returned.at(0);
    if (returned.length !== 1 || !only) return null;
    return resolveLocalValue(only.argument, parents, seen);
  }
  if (node.type === "MemberExpression") {
    const key = memberKeyValue(node);
    return key === undefined
      ? null
      : localObjectProperty(
          resolveLocalValue(node.object, parents, seen, [String(key), ...path], referenceScope),
          String(key),
        );
  }
  return node;
}

export function localObjectProperty(value: Node | null | undefined, key: string): Node | null {
  if (value?.type !== "ObjectExpression") return null;
  for (const property of value.properties.toReversed()) {
    if (property.type === "SpreadElement") return null;
    const name = propertyKeyValue(property);
    if (name === undefined) return null;
    if (String(name) === key)
      return property.kind === "get" ? null : unwrapExpression(property.value);
  }
  return null;
}
