import type { AnyNode } from "../shared.js";
import { unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";
import { knownLiteral, knownNullish, outcomes } from "./evaluate.js";
import { isH3Reference, isHttpErrorMember } from "./http-errors.js";
import {
  type Bindings,
  type Path,
  analysisLimit,
  conditionKey,
  errorStatus,
  pathKey,
} from "./paths.js";
import { isUndefinedArgument, lexicalTDZ } from "./scope.js";

export function patternOutcomes(
  pattern: AnyNode,
  source: AnyNode,
  path: Path,
  conditions: Set<string>,
  parameterSource?: Path,
): Path[] {
  if (path.outcome !== "normal" || !pattern) return [path];
  source = unwrapExpression(source, TYPE_AND_PARENS);
  if (pattern.type === "Identifier" && parameterSource) {
    const sourceBinding =
      source?.type === "Identifier" ? parameterSource.resolveBinding(source) : undefined;
    const error = parameterSource.bindings?.get(sourceBinding);
    const literal = knownLiteral(source, parameterSource);
    const binding = path.resolveBinding(pattern);
    const values = new Map(path.bindings);
    const literals = new Map(path.literals);
    const booleans = new Map(path.conditions);
    if (error) values.set(binding, error);
    if (literal !== undefined) literals.set(binding, { literal });
    if (typeof literal === "boolean") booleans.set(conditionKey(pattern, path), literal);
    return [{ ...path, bindings: values, literals, conditions: booleans }];
  }
  if (pattern.type === "AssignmentPattern") {
    const missing =
      !source ||
      (source.type === "Literal" && source.value === undefined) ||
      isUndefinedArgument(source, path.resolveBinding);
    const known =
      source?.type === "Literal" ||
      source?.type === "ObjectExpression" ||
      source?.type === "ArrayExpression";
    const defaults = () =>
      outcomes(pattern.right, path, path.bindings ?? new Map(), conditions).flatMap((current) =>
        patternOutcomes(
          pattern.left,
          pattern.right,
          current,
          conditions,
          parameterSource ? current : undefined,
        ),
      );
    return missing
      ? defaults()
      : known
        ? patternOutcomes(pattern.left, source, path, conditions, parameterSource)
        : [
            ...patternOutcomes(pattern.left, source, path, conditions, parameterSource),
            ...defaults(),
          ];
  }
  const entries: [AnyNode, AnyNode, AnyNode?][] = [];
  if (pattern.type === "ObjectPattern") {
    if (knownNullish(source, parameterSource ?? path)) return [{ ...path, outcome: "throw" }];
    for (const property of pattern.properties) {
      if (property.type === "RestElement") continue;
      const key = property.computed
        ? knownLiteral(property.key, path)
        : (property.key.name ?? property.key.value);
      const properties = source?.type === "ObjectExpression" ? source.properties : undefined;
      const uncertain =
        !properties ||
        properties.some(
          (item: AnyNode) =>
            item.type === "SpreadElement" ||
            (item.computed && knownLiteral(item.key, parameterSource ?? path) === undefined),
        );
      const matching = properties?.findLast(
        (item: AnyNode) =>
          (item.computed
            ? knownLiteral(item.key, parameterSource ?? path)
            : (item.key?.name ?? item.key?.value)) === key,
      );
      entries.push([
        property.value,
        uncertain ? { type: "UnknownExpression" } : matching?.value,
        property.computed ? property.key : undefined,
      ]);
    }
  } else if (pattern.type === "ArrayPattern") {
    if (knownNullish(source, parameterSource ?? path)) return [{ ...path, outcome: "throw" }];
    for (const [index, element] of pattern.elements.entries()) {
      if (element)
        entries.push([
          element,
          source?.type === "ArrayExpression"
            ? source.elements[index]
            : typeof knownLiteral(source, parameterSource ?? path) === "string"
              ? {
                  type: "Literal",
                  value: Array.from(knownLiteral(source, parameterSource ?? path) as string)[index],
                }
              : { type: "UnknownExpression" },
        ]);
    }
  }
  return entries.reduce(
    (paths, [target, value, key]) =>
      paths.flatMap((current) => {
        if (current.outcome !== "normal") return [current];
        const evaluated = key
          ? outcomes(key, current, current.bindings ?? new Map(), conditions)
          : [current];
        return evaluated.flatMap((result) =>
          patternOutcomes(target, value, result, conditions, parameterSource),
        );
      }),
    [path],
  );
}

export function isLoop(node: AnyNode): boolean {
  return [
    "WhileStatement",
    "DoWhileStatement",
    "ForStatement",
    "ForInStatement",
    "ForOfStatement",
  ].includes(node.type);
}

export function loopOutcomes(
  node: AnyNode,
  path: Path,
  bindings: Bindings,
  conditions: Set<string>,
  labels = new Set<string>(),
): Path[] {
  if (
    node.type === "ForStatement" &&
    node.init?.type === "VariableDeclaration" &&
    node.init.kind !== "var"
  ) {
    return outcomes(
      {
        type: "BlockStatement",
        body: [
          node.init,
          [...labels].reduce(
            (body, name) => ({ type: "LabeledStatement", label: { name }, body }),
            { ...node, init: null } as AnyNode,
          ),
        ],
      },
      path,
      bindings,
      conditions,
    );
  }
  const result: Path[] = [];
  const initial =
    node.type === "ForStatement" && node.init
      ? outcomes(node.init, path, bindings, conditions)
      : node.type === "ForInStatement" || node.type === "ForOfStatement"
        ? outcomes(node.right, path, bindings, conditions)
        : [path];
  const right = unwrapExpression(node.right, TYPE_AND_PARENS);
  const pending = initial.map((current) => ({
    current,
    index: 0,
    elements:
      node.type === "ForOfStatement" && current.arrayIteratorElements !== null
        ? (current.arrayIteratorElements ??
          (right?.type === "ArrayExpression" ? right.elements : undefined))
        : undefined,
  }));
  const seen = new Set<string>();
  const iteration = (element: AnyNode) =>
    ({
      type: "IfStatement",
      test:
        node.test ??
        (node.type === "ForStatement"
          ? { type: "Literal", value: true }
          : { type: "Identifier", name: "" }),
      consequent:
        node.type === "ForInStatement" || node.type === "ForOfStatement"
          ? {
              type: "BlockStatement",
              body: [
                node.left.type === "VariableDeclaration"
                  ? {
                      ...node.left,
                      declarations: node.left.declarations.map((declaration: AnyNode) => ({
                        ...declaration,
                        init: node.await ? { type: "AwaitExpression", argument: element } : element,
                      })),
                    }
                  : {
                      type: "AssignmentExpression",
                      operator: "=",
                      left: node.left,
                      right: node.await ? { type: "AwaitExpression", argument: element } : element,
                    },
                node.body,
              ],
            }
          : node.body,
      alternate: { type: "BreakStatement" },
    }) as AnyNode;
  let first = node.type === "DoWhileStatement";
  while (pending.length) {
    const { current, index, elements } = pending.pop()!;
    if (current.outcome !== "normal") {
      result.push(current);
      continue;
    }
    if (elements?.length === 0) {
      result.push(current);
      continue;
    }
    const key = pathKey([loopStateKey(current), index]);
    if (!first && seen.has(key)) continue;
    if (!first) seen.add(key);
    const element = elements?.[index] ?? { type: "Identifier", name: "" };
    const paths = outcomes(first ? node.body : iteration(element), current, bindings, conditions);
    first = false;
    for (const next of paths) {
      if (next.label && !labels.has(next.label)) result.push(next);
      else if (next.outcome === "break")
        result.push({ ...next, outcome: "normal", label: undefined });
      else if (next.outcome === "normal" || next.outcome === "continue") {
        const updated = outcomes(node.update, next, bindings, conditions);
        if (elements?.length && index + 1 >= elements.length)
          result.push(...updated.map((current) => ({ ...current, outcome: "normal" as const })));
        else
          pending.push(
            ...updated.map((current) => ({
              current,
              index: elements?.length ? index + 1 : 0,
              elements,
            })),
          );
      } else result.push(next);
    }
  }
  return result;
}

export function loopStateKey(current: Path): string {
  return pathKey([
    [...current.conditions].sort(([left], [right]) => left.localeCompare(right)),
    [...(current.errors ?? [])],
    [...(current.literals ?? [])].map(([binding, value]) => [binding.start, value]),
    [...(current.bindings ?? [])].map(([binding, value]) => [binding?.start, value]),
    [...(current.functions ?? [])].map(([binding, fn]) => [binding.start, fn.start]),
    [...(current.objects ?? [])].map(([binding, object]) => [binding.start, object.start]),
    [...(current.uninitialized ?? [])].map((binding) => binding.start),
  ]);
}

export function catchOutcomes(
  handler: AnyNode,
  path: Path,
  bindings: Bindings,
  conditions: Set<string>,
): Path[] {
  const caught = new Map(path.bindings ?? bindings);
  if (handler.param?.type === "Identifier") caught.delete(path.resolveBinding(handler.param));
  const name =
    handler.param?.type === "Identifier" ? path.resolveBinding(handler.param) : undefined;
  if (name)
    caught.set(
      name,
      path.value && "error" in path.value
        ? path.value.error
        : { id: --path.budget.remaining, status: path.outcome },
    );
  return outcomes(handler.body, { ...path, bindings: caught }, caught, conditions).map(
    (current) => {
      if (!name) return current;
      const restored = new Map(current.bindings);
      restored.delete(name);
      const outer = path.bindings ?? bindings;
      if (outer.has(name)) restored.set(name, outer.get(name)!);
      return { ...current, bindings: restored };
    },
  );
}

export function conditionPaths(
  node: AnyNode,
  path: Path,
  bindings: Bindings,
  conditions: Set<string>,
): { path: Path; value: boolean }[] {
  if (--path.budget.remaining < 0) throw analysisLimit;
  node = unwrapExpression(node, TYPE_AND_PARENS);
  if (node.type === "UnaryExpression" && node.operator === "!")
    return conditionPaths(node.argument, path, bindings, conditions).map((result) => ({
      path: result.path,
      value: !result.value,
    }));
  if (node.type === "LogicalExpression" && ["&&", "||"].includes(node.operator))
    return conditionPaths(node.left, path, bindings, conditions).flatMap((result) =>
      result.path.outcome === "normal" && result.value === (node.operator === "&&")
        ? conditionPaths(node.right, result.path, bindings, conditions)
        : [result],
    );
  return outcomes(node, path, bindings, conditions).flatMap((current) => {
    if (current.outcome !== "normal") return [{ path: current, value: false }];
    let valueNode = node;
    while (valueNode.type === "AssignmentExpression" && valueNode.operator === "=")
      valueNode = unwrapExpression(valueNode.right, TYPE_AND_PARENS);
    const values = current.bindings ?? bindings;
    const guard = unwrapExpression(valueNode.callee, TYPE_AND_PARENS);
    const guarded = unwrapExpression(valueNode.arguments?.[0], TYPE_AND_PARENS);
    const caught =
      valueNode.type === "CallExpression" &&
      (isH3Reference(guard, "isError", current.resolveBinding, current.autoImports) ||
        isHttpErrorMember(guard, "isError", current)) &&
      valueNode.arguments.length === 1 &&
      guarded?.type === "Identifier"
        ? errorStatus(values.get(current.resolveBinding(guarded)), current)
        : undefined;
    const known =
      typeof caught === "number"
        ? true
        : current.value
          ? "error" in current.value || "promise" in current.value || Boolean(current.value.literal)
          : valueNode.type === "Literal"
            ? Boolean(valueNode.value)
            : valueNode.type === "Identifier"
              ? values.has(current.resolveBinding(valueNode)) ||
                current.functions?.has(current.resolveBinding(valueNode)) ||
                current.objects?.has(current.resolveBinding(valueNode))
                ? true
                : current.conditions.get(conditionKey(valueNode, current))
              : undefined;
    if (known !== undefined) return [{ path: current, value: known }];
    return [true, false].map((value) => ({
      path:
        valueNode.type === "Identifier" && conditions.has(valueNode.name)
          ? {
              ...current,
              conditions: new Map(current.conditions).set(conditionKey(valueNode, current), value),
            }
          : current,
      value,
    }));
  });
}

export function isArrayIterator(node: AnyNode, path: Path): boolean {
  if (node?.type !== "MemberExpression" || !node.computed) return false;
  const prototype = unwrapExpression(node.object, TYPE_AND_PARENS);
  return (
    prototype?.type === "MemberExpression" &&
    !prototype.computed &&
    prototype.object?.type === "Identifier" &&
    prototype.object.name === "Array" &&
    !path.resolveBinding(prototype.object) &&
    prototype.property.name === "prototype" &&
    node.property?.type === "MemberExpression" &&
    !node.property.computed &&
    node.property.object?.type === "Identifier" &&
    node.property.object.name === "Symbol" &&
    !path.resolveBinding(node.property.object) &&
    node.property.property.name === "iterator"
  );
}

export function switchEntries(
  node: AnyNode,
  path: Path,
  bindings: Bindings,
  conditions: Set<string>,
): { path: Path; entry: number }[] {
  const cases: AnyNode[] = node.cases;
  const fallback = cases.findIndex((item) => !item.test);
  const discriminant = unwrapExpression(node.discriminant, TYPE_AND_PARENS);
  return outcomes(discriminant, path, bindings, conditions).flatMap((evaluated) => {
    if (evaluated.outcome !== "normal") return [{ path: evaluated, entry: -1 }];
    const discriminantValue = evaluated.value;
    const uninitialized = lexicalTDZ(
      { type: "BlockStatement", body: cases.flatMap((item) => item.consequent) },
      evaluated,
    );
    let unmatched = [{ ...evaluated, uninitialized } as Path];
    const entries: { path: Path; entry: number }[] = [];
    const seen = new Set<unknown>();
    for (const [index, item] of cases.entries()) {
      if (!item.test) continue;
      const test = unwrapExpression(item.test, TYPE_AND_PARENS);
      const remaining: Path[] = [];
      for (const path of unmatched) {
        for (const current of outcomes(test, path, bindings, conditions)) {
          if (current.outcome !== "normal") {
            entries.push({ path: current, entry: -1 });
            continue;
          }
          const testValue = current.value;
          const known =
            discriminantValue &&
            "literal" in discriminantValue &&
            testValue &&
            "literal" in testValue;
          const equal = known && discriminantValue.literal === testValue.literal;
          const duplicate = test.type === "Literal" && seen.has(test.value);
          if (!duplicate && (!known || equal)) entries.push({ path: current, entry: index });
          if (!known || !equal) remaining.push(current);
        }
      }
      if (test.type === "Literal") seen.add(test.value);
      unmatched = remaining;
    }
    entries.push(...unmatched.map((path) => ({ path, entry: fallback })));
    return entries;
  });
}
