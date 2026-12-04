import { type AnyNode, walkScriptLocal } from "../../../../../core/rule-authoring.js";
import {
  arrayElementCount,
  localObjectProperty,
  resolveLocalValue,
  unwrapExpression,
} from "./values.js";
import { asyncResultIsConsumed, isInactivePath } from "./async-results.js";
import { containingFunction, patternBinds, resolveLocalBinding } from "./bindings.js";
import { contributesToReturn, hasPriorAliasWrite, writeDominatesReference } from "./returns.js";
import { scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import { projectionIncludes } from "./projection.js";

export function resultCallbackCall(
  fn: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
  expression = fn,
  includeEffects = false,
): AnyNode {
  if (fn.generator) return null;
  while (
    parents.get(expression) &&
    unwrapExpression(parents.get(expression)) === unwrapExpression(expression)
  )
    expression = parents.get(expression);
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
    call.callee?.type === "MemberExpression" &&
    call.callee.object?.name === "Array" &&
    !resolveLocalBinding(call, "Array", parents) &&
    (call.callee.computed ? call.callee.property?.value : call.callee.property?.name) === "from" &&
    call.arguments[1] === expression
  ) {
    return arrayFromCallbackCall(call, parents);
  }
  if (call.arguments[0] !== expression) return null;
  if (call.callee?.type === "Identifier" && call.callee.name === "computed") {
    if (includeEffects) return null;
    const binding = resolveLocalBinding(call, "computed", parents);
    return !binding ||
      (binding.type === "ImportSpecifier" &&
        binding.imported?.name === "computed" &&
        ["vue", "#imports"].includes(parents.get(binding)?.source?.value))
      ? call
      : null;
  }
  if (
    call.callee?.type === "MemberExpression" &&
    (!call.callee.computed || call.callee.property?.type === "Literal") &&
    [
      ...(includeEffects ? ["forEach"] : []),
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
    ].includes(call.callee.computed ? call.callee.property?.value : call.callee.property?.name)
  ) {
    const receiver = unwrapExpression(call.callee.object);
    const bindings = new Set<AnyNode>();
    let value = receiver;
    let scope = containingFunction(call, parents);
    if (!scope) {
      scope = call;
      while (parents.get(scope)) scope = parents.get(scope);
    }
    while (value?.type === "Identifier") {
      const binding = resolveLocalBinding(value, value.name, parents);
      if (!binding || bindings.has(binding) || hasPriorAliasWrite(call, binding, scope, parents))
        return null;
      bindings.add(binding);
      value = unwrapExpression(binding.init);
    }
    if (value?.type === "ArrayExpression") {
      const method = call.callee.computed ? call.callee.property.value : call.callee.property.name;
      const minimum =
        ["sort", "toSorted"].includes(method) ||
        (["reduce", "reduceRight"].includes(method) && call.arguments.length < 2)
          ? 2
          : 1;
      const count = arrayLiteralCount(value, call, method, scope, parents);
      if (count < minimum) return null;
      if (!iterationMethodReplaced(bindings, method, call, scope, parents)) return call;
    }
  }
  return null;
}

// Whether an async callback of `map` or `flatMap` feeds a consumed `Promise.all`.
function asyncIterationResultIsConsumed(
  call: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
): boolean {
  const aggregate = parents.get(call);
  const method = call.callee?.computed ? call.callee.property?.value : call.callee?.property?.name;
  return !(
    !["map", "flatMap"].includes(method) ||
    aggregate?.type !== "CallExpression" ||
    aggregate.arguments[0] !== call ||
    aggregate.callee?.type !== "MemberExpression" ||
    aggregate.callee.object?.name !== "Promise" ||
    (aggregate.callee.computed
      ? aggregate.callee.property?.value
      : aggregate.callee.property?.name) !== "all" ||
    resolveLocalBinding(aggregate, "Promise", parents) ||
    !asyncResultIsConsumed(
      aggregate,
      (node) => parents.get(node),
      (node) => !resolveLocalBinding(node, "Promise", parents),
    )
  );
}

// `call` when `Array.from(input, callback)` calls the callback at least once.
function arrayFromCallbackCall(call: AnyNode, parents: WeakMap<AnyNode, AnyNode>): AnyNode {
  const input = resolveLocalValue(call.arguments[0], parents, new Set(), [], call);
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
  value: AnyNode,
  call: AnyNode,
  method: string,
  scope: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
): number {
  const visitsHoles = ["find", "findIndex", "findLast", "findLastIndex"].includes(method);
  let length = 0;
  let occupied: Set<number> | null = new Set();
  for (const element of value.elements) {
    if (element?.type === "SpreadElement") {
      const size =
        element.argument?.type === "ArrayExpression"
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
  walkScriptLocal(scope.body, (write) => {
    if (
      write.start <= value.start ||
      write.start >= call.start ||
      isInactivePath(write, scope, parents)
    )
      return;
    const target =
      write.type === "AssignmentExpression" || write.type === "UpdateExpression"
        ? unwrapExpression(write.left ?? write.argument)
        : write.type === "CallExpression"
          ? unwrapExpression(write.callee)
          : null;
    if (target?.type !== "MemberExpression" || resolveLocalValue(target.object, parents) !== value)
      return;
    const key = target.computed ? target.property?.value : target.property?.name;
    const dominates = writeDominatesReference(write, call, scope, parents);
    if (
      write.type === "AssignmentExpression" &&
      key === "length" &&
      write.operator === "=" &&
      write.right?.type === "Literal" &&
      Number.isInteger(write.right.value) &&
      write.right.value >= 0 &&
      write.right.value < 2 ** 32 &&
      dominates
    ) {
      length = write.right.value;
      if (length === 0) occupied = new Set();
      else if (occupied) occupied = new Set([...occupied].filter((index) => index < length));
    } else if (write.type === "CallExpression" && ["push", "unshift"].includes(key) && dominates) {
      if (write.arguments.some((argument: AnyNode) => argument.type === "SpreadElement"))
        occupied = null;
      else if (occupied) {
        const added = write.arguments.length;
        if (key === "unshift") occupied = new Set([...occupied].map((index) => index + added));
        for (let index = 0; index < added; index++)
          occupied.add(key === "push" ? length + index : index);
        length += added;
      }
    } else if (write.type === "CallExpression" && ["pop", "shift"].includes(key) && dominates) {
      if (occupied) {
        if (key === "pop") occupied.delete(length - 1);
        else
          occupied = new Set([...occupied].filter((index) => index > 0).map((index) => index - 1));
        length = Math.max(0, length - 1);
      }
    } else if (
      key === "length" ||
      key === undefined ||
      /^\d+$/.test(String(key)) ||
      (write.type === "CallExpression" &&
        ["push", "unshift", "pop", "shift", "splice", "fill", "copyWithin"].includes(key))
    ) {
      occupied = null;
    }
  });
  return occupied ? (visitsHoles ? length : occupied.size) : Infinity;
}

// Whether a write before `call` replaces `method` on one of the receiver bindings.
function iterationMethodReplaced(
  bindings: Set<AnyNode>,
  method: string,
  call: AnyNode,
  scope: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
): boolean {
  let methodReplaced = false;
  for (const binding of bindings)
    scriptNodesOfType(scope.body, "AssignmentExpression").forEach((write) => {
      const target = write.type === "AssignmentExpression" ? unwrapExpression(write.left) : null;
      if (
        write.start <= binding.start ||
        write.start >= call.start ||
        target?.type !== "MemberExpression" ||
        unwrapExpression(target.object)?.type !== "Identifier"
      )
        return;
      const key = target.computed ? target.property?.value : target.property?.name;
      if (
        (key === undefined || String(key) === method) &&
        resolveLocalBinding(write, unwrapExpression(target.object).name, parents) === binding &&
        writeDominatesReference(write, call, scope, parents)
      )
        methodReplaced = true;
    });
  return methodReplaced;
}

export function alwaysReplacesCompletion(node: AnyNode): boolean {
  if (!node) return false;
  if (
    ["ReturnStatement", "ThrowStatement", "BreakStatement", "ContinueStatement"].includes(node.type)
  )
    return true;
  if (node.type === "BlockStatement") return node.body.some(alwaysReplacesCompletion);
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

export function returnIsOverridden(node: AnyNode, parentOf: (node: AnyNode) => AnyNode): boolean {
  for (let current = node; current; current = parentOf(current)) {
    const parent = parentOf(current);
    if (
      !parent ||
      ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(parent.type)
    )
      return false;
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
  fn: AnyNode,
  index: number,
  parents: WeakMap<AnyNode, AnyNode>,
  seen = new Set<AnyNode>(),
  argumentSource?: [AnyNode, AnyNode],
  sourcePath: (string | null)[] = [],
): boolean {
  const parameter =
    fn.params[index] ?? fn.params.find((param: AnyNode) => param.type === "RestElement");
  if (!parameter) return false;
  let contributes = false;
  scriptNodesOfType(fn.body, "Identifier").forEach((reference) => {
    if (
      reference.type === "Identifier" &&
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
      contributesToReturn(reference, fn, parents, new Set(seen))
    )
      contributes = true;
  });
  return contributes;
}

export function invocationMethod(callee: AnyNode): string | null {
  if (callee?.type !== "MemberExpression") return null;
  const method = callee.computed ? callee.property?.value : callee.property?.name;
  return method === "call" || method === "apply" ? method : null;
}
