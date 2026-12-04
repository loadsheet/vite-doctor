import {
  isFunctionNode,
  type FunctionNode,
  type Node,
  type NodeOf,
  memberName,
  unwrapExpression,
} from "../../../../../core/ast.js";
import { type PathKey, pathKey } from "./path-key.js";
import {
  arrayElementCount,
  localObjectProperty,
  resolveLocalValue,
  VALUE_WRAPPERS,
} from "./values.js";
import { asyncResultIsConsumed, isInactivePath } from "./async-results.js";
import { containingFunction, type Parents, patternBinds, resolveLocalBinding } from "./bindings.js";
import { contributesToReturn, hasPriorAliasWrite, writeDominatesReference } from "./returns.js";
import { scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import { projectionIncludes } from "./projection.js";
import {
  globalMethodName,
  outermostSameExpression,
  type ParentLookup,
  rootOf,
  scopeBody,
  scriptParent,
} from "./flow-nodes.js";
import { isOneOf } from "../../../../../core/internal/utils.js";

type CallNode = NodeOf<"CallExpression">;

// The array methods that call their callback for every element of a non-empty array.
const ITERATION_METHODS = [
  "map",
  "flatMap",
  "sort",
  "toSorted",
  "filter",
  "some",
  "every",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "reduce",
  "reduceRight",
];

export function resultCallbackCall(
  fn: FunctionNode,
  parents: Parents,
  argument: Node = fn,
  includeEffects = false,
): CallNode | null {
  if (fn.generator) return null;
  const expression = outermostSameExpression(argument, parents);
  const call = parents.get(expression);
  if (call?.type !== "CallExpression") return null;
  if (call.callee === expression)
    return !fn.async ||
      asyncResultIsConsumed(
        call,
        (node) => parents.get(node),
        (node) => !resolveLocalBinding(node, "Promise", parents),
      )
      ? call
      : null;
  if (fn.async && !includeEffects && !asyncIterationResultIsConsumed(call, parents)) return null;
  if (
    globalMethodName(call.callee, "Array") === "from" &&
    !resolveLocalBinding(call, "Array", parents) &&
    call.arguments.at(1) === expression
  ) {
    return arrayFromCallbackCall(call, parents);
  }
  if (call.arguments.at(0) !== expression) return null;
  if (call.callee.type === "Identifier" && call.callee.name === "computed") {
    if (includeEffects) return null;
    const binding = resolveLocalBinding(call, "computed", parents);
    if (!binding) return call;
    const declaration = parents.get(binding);
    return binding.type === "ImportSpecifier" &&
      binding.imported.type === "Identifier" &&
      binding.imported.name === "computed" &&
      declaration?.type === "ImportDeclaration" &&
      isOneOf(declaration.source.value, ["vue", "#imports"])
      ? call
      : null;
  }
  if (call.callee.type === "MemberExpression") {
    const method = memberName(call.callee);
    if (
      typeof method === "string" &&
      (ITERATION_METHODS.includes(method) || (includeEffects && method === "forEach"))
    )
      return arrayIterationCall(call, call.callee, method, parents);
  }
  return null;
}

// `call` when it iterates a non-empty array literal that nothing in between has replaced.
function arrayIterationCall(
  call: CallNode,
  callee: NodeOf<"MemberExpression">,
  method: string,
  parents: Parents,
): CallNode | null {
  const bindings = new Set<Node>();
  let value: Node | null | undefined = unwrapExpression(callee.object, VALUE_WRAPPERS);
  const scope = containingFunction(call, parents) ?? rootOf(call, parents);
  while (value?.type === "Identifier") {
    const binding = resolveLocalBinding(value, value.name, parents);
    if (!binding || bindings.has(binding) || hasPriorAliasWrite(call, binding, scope, parents))
      return null;
    bindings.add(binding);
    value = unwrapExpression(
      binding.type === "VariableDeclarator" ? binding.init : undefined,
      VALUE_WRAPPERS,
    );
  }
  if (value?.type !== "ArrayExpression") return null;
  const minimum =
    isOneOf(method, ["sort", "toSorted"]) ||
    (isOneOf(method, ["reduce", "reduceRight"]) && call.arguments.length < 2)
      ? 2
      : 1;
  const count = arrayLiteralCount(value, call, method, scope, parents);
  if (count < minimum) return null;
  return iterationMethodReplaced(bindings, method, call, scope, parents) ? null : call;
}

// Whether an async callback of `map` or `flatMap` feeds a consumed `Promise.all`.
function asyncIterationResultIsConsumed(call: CallNode, parents: Parents): boolean {
  const aggregate = parents.get(call);
  const method = call.callee.type === "MemberExpression" ? memberName(call.callee) : undefined;
  return (
    isOneOf(method, ["map", "flatMap"]) &&
    aggregate?.type === "CallExpression" &&
    aggregate.arguments.at(0) === call &&
    globalMethodName(aggregate.callee, "Promise") === "all" &&
    !resolveLocalBinding(aggregate, "Promise", parents) &&
    asyncResultIsConsumed(
      aggregate,
      (node) => parents.get(node),
      (node) => !resolveLocalBinding(node, "Promise", parents),
    )
  );
}

// `call` when `Array.from(input, callback)` calls the callback at least once.
function arrayFromCallbackCall(call: CallNode, parents: Parents): CallNode | null {
  const input = resolveLocalValue(call.arguments.at(0), parents, new Set(), [], call);
  if (input?.type === "ArrayExpression") return arrayElementCount(input, true) > 0 ? call : null;
  if (input?.type === "Literal" && typeof input.value === "string")
    return input.value.length > 0 ? call : null;
  const length = localObjectProperty(input, "length");
  return length?.type === "Literal" &&
    ["number", "string", "boolean"].includes(typeof length.value) &&
    Number(length.value) >= 1 &&
    Number(length.value) < 2 ** 32
    ? call
    : null;
}

// How many elements the array literal `value` holds when `call` iterates it, or Infinity when unknown.
function arrayLiteralCount(
  value: NodeOf<"ArrayExpression">,
  call: CallNode,
  method: string,
  scope: Node,
  parents: Parents,
): number {
  const visitsHoles = ["find", "findIndex", "findLast", "findLastIndex"].includes(method);
  let length = 0;
  let occupied: Set<number> | null = new Set();
  for (const element of value.elements) {
    if (element?.type === "SpreadElement") {
      const size =
        element.argument.type === "ArrayExpression"
          ? arrayElementCount(element.argument, true)
          : Infinity;
      if (!Number.isFinite(size)) {
        occupied = null;
        break;
      }
      for (let index = 0; index < size; index++) occupied.add(length++);
    } else {
      if (element) occupied.add(length);
      length++;
    }
  }
  for (const write of scriptNodesOfType(
    scopeBody(scope),
    "AssignmentExpression",
    "UpdateExpression",
    "CallExpression",
  )) {
    if (
      write.start <= value.start ||
      write.start >= call.start ||
      isInactivePath(write, scope, parents)
    )
      continue;
    const target = unwrapExpression(
      write.type === "AssignmentExpression"
        ? write.left
        : write.type === "UpdateExpression"
          ? write.argument
          : write.callee,
      VALUE_WRAPPERS,
    );
    if (target.type !== "MemberExpression" || resolveLocalValue(target.object, parents) !== value)
      continue;
    const key = pathKey(target.property, target.computed, parents);
    const dominates = writeDominatesReference(write, call, scope, parents);
    const lengthValue =
      write.type === "AssignmentExpression" && write.right.type === "Literal"
        ? write.right.value
        : undefined;
    if (
      write.type === "AssignmentExpression" &&
      key === "length" &&
      write.operator === "=" &&
      typeof lengthValue === "number" &&
      Number.isInteger(lengthValue) &&
      lengthValue >= 0 &&
      lengthValue < 2 ** 32 &&
      dominates
    ) {
      length = lengthValue;
      if (length === 0) occupied = new Set();
      else if (occupied) occupied = new Set([...occupied].filter((index) => index < length));
    } else if (write.type === "CallExpression" && isOneOf(key, ["push", "unshift"]) && dominates) {
      if (write.arguments.some((argument) => argument.type === "SpreadElement")) occupied = null;
      else if (occupied) {
        const added = write.arguments.length;
        if (key === "unshift") occupied = new Set([...occupied].map((index) => index + added));
        for (let index = 0; index < added; index++)
          occupied.add(key === "push" ? length + index : index);
        length += added;
      }
    } else if (write.type === "CallExpression" && isOneOf(key, ["pop", "shift"]) && dominates) {
      if (occupied) {
        if (key === "pop") occupied.delete(length - 1);
        else
          occupied = new Set([...occupied].filter((index) => index > 0).map((index) => index - 1));
        length = Math.max(0, length - 1);
      }
    } else if (
      key === "length" ||
      key === undefined ||
      (typeof key === "string" && /^\d+$/.test(key)) ||
      (write.type === "CallExpression" &&
        isOneOf(key, ["push", "unshift", "pop", "shift", "splice", "fill", "copyWithin"]))
    ) {
      occupied = null;
    }
  }
  return occupied ? (visitsHoles ? length : occupied.size) : Infinity;
}

// Whether a write before `call` replaces `method` on one of the receiver bindings.
function iterationMethodReplaced(
  bindings: Set<Node>,
  method: string,
  call: CallNode,
  scope: Node,
  parents: Parents,
): boolean {
  return [...bindings].some((binding) =>
    scriptNodesOfType(scopeBody(scope), "AssignmentExpression").some((write) => {
      const target = unwrapExpression(write.left, VALUE_WRAPPERS);
      if (write.start <= binding.start || write.start >= call.start) return false;
      if (target.type !== "MemberExpression") return false;
      const object = unwrapExpression(target.object, VALUE_WRAPPERS);
      if (object.type !== "Identifier") return false;
      const key = pathKey(target.property, target.computed, parents);
      return (
        (key === undefined || key === method) &&
        resolveLocalBinding(write, object.name, parents) === binding &&
        writeDominatesReference(write, call, scope, parents)
      );
    }),
  );
}

export function alwaysReplacesCompletion(node: Node | null | undefined): boolean {
  if (!node) return false;
  if (
    node.type === "ReturnStatement" ||
    node.type === "ThrowStatement" ||
    node.type === "BreakStatement" ||
    node.type === "ContinueStatement"
  )
    return true;
  if (node.type === "BlockStatement")
    return node.body.some((item) => alwaysReplacesCompletion(item));
  if (node.type === "IfStatement")
    return alwaysReplacesCompletion(node.consequent) && alwaysReplacesCompletion(node.alternate);
  if (node.type === "TryStatement")
    return (
      alwaysReplacesCompletion(node.finalizer) ||
      (alwaysReplacesCompletion(node.block) &&
        (!node.handler || alwaysReplacesCompletion(node.handler.body)))
    );
  return false;
}

export function returnIsOverridden(node: Node, parentOf: ParentLookup): boolean {
  for (let current: Node | undefined = node; current; current = scriptParent(parentOf, current)) {
    const parent = scriptParent(parentOf, current);
    if (!parent || isFunctionNode(parent)) return false;
    if (
      parent.type === "TryStatement" &&
      current !== parent.finalizer &&
      alwaysReplacesCompletion(parent.finalizer)
    )
      return true;
  }
  return false;
}

export function parameterContributesToReturn(
  fn: FunctionNode,
  index: number,
  parents: Parents,
  seen = new Set<Node>(),
  argumentSource?: [Node, Node],
  sourcePath: (PathKey | null)[] = [],
): boolean {
  const parameter = fn.params.at(index) ?? fn.params.find((param) => param.type === "RestElement");
  if (!parameter) return false;
  return scriptNodesOfType(fn.body, "Identifier").some(
    (reference) =>
      patternBinds(parameter, reference.name) &&
      resolveLocalBinding(reference, reference.name, parents) === parameter &&
      !hasPriorAliasWrite(reference, parameter, fn, parents) &&
      (!argumentSource ||
        projectionIncludes(
          argumentSource[0],
          argumentSource[1],
          reference,
          parents,
          undefined,
          sourcePath,
          parameter.type === "RestElement" ? [String(index - fn.params.indexOf(parameter))] : [],
        )) &&
      contributesToReturn(reference, fn, parents, new Set(seen)),
  );
}

export function invocationMethod(callee: Node): "call" | "apply" | null {
  if (callee.type !== "MemberExpression") return null;
  const method = memberName(callee);
  return method === "call" || method === "apply" ? method : null;
}
