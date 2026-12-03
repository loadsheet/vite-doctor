import type { Expression, IdentifierReference, LabelIdentifier, Statement } from "oxc-parser";
import { unwrapExpression, TYPE_AND_PARENS, type Node, type NodeOf } from "../../../../core/ast.js";
import { knownLiteral, knownNullish, outcomes } from "./evaluate.js";
import { isH3Reference, isHttpErrorMember } from "./http-errors.js";
import {
  type Bindings,
  type ElementList,
  type Path,
  type Subject,
  type Unknown,
  analysisLimit,
  conditionKey,
  errorStatus,
  pathKey,
  synthetic,
  unwrapSubject,
} from "./paths.js";
import { isUndefinedArgument, lexicalTDZ } from "./scope.js";

type Element = NonNullable<ElementList[number]>;
/** A pattern, the value it destructures, and the computed key to evaluate first. */
type Entry = [target: Node, value: Subject | null | undefined, key?: Node];

/** The literal `value`; `undefined` stands for a hole or a position past the end of a list. */
export function literalNode(value: string | boolean | undefined): NodeOf<"Literal"> {
  // Boundary: no oxc literal holds `undefined`, but `knownLiteral` and `isUndefinedArgument` read one.
  return synthetic<NodeOf<"Literal">>({
    type: "Literal",
    value: value as string | boolean,
    raw: null,
  });
}

/** Typed literals never hold `undefined`; `literalNode(undefined)` does. */
export function isUndefinedLiteral(node: Subject): boolean {
  if (node.type !== "Literal") return false;
  const value: unknown = node.value;
  return value === undefined;
}

function emptyName(): IdentifierReference {
  return synthetic<IdentifierReference>({ type: "Identifier", name: "" });
}

/** `key.name ?? key.value`: an identifier's name, or the value of a literal key (numbers stay numbers). */
function keyValue(key: Node): unknown {
  if (key.type === "Identifier" || key.type === "PrivateIdentifier") return key.name;
  return key.type === "Literal" ? key.value : undefined;
}

function objectEntries(
  pattern: NodeOf<"ObjectPattern">,
  source: Subject | null | undefined,
  path: Path,
  parameterSource: Path | undefined,
): Entry[] {
  const entries: Entry[] = [];
  const known = parameterSource ?? path;
  const properties = source?.type === "ObjectExpression" ? source.properties : undefined;
  for (const property of pattern.properties) {
    if (property.type === "RestElement") continue;
    const key = property.computed ? knownLiteral(property.key, path) : keyValue(property.key);
    const uncertain =
      !properties ||
      properties.some(
        (item) =>
          item.type === "SpreadElement" ||
          (item.computed && knownLiteral(item.key, known) === undefined),
      );
    const matching = properties?.findLast(
      (item) =>
        item.type === "Property" &&
        (item.computed ? knownLiteral(item.key, known) : keyValue(item.key)) === key,
    );
    const unknown: Unknown = { type: "UnknownExpression" };
    entries.push([
      property.value,
      uncertain ? unknown : matching?.type === "Property" ? matching.value : undefined,
      property.computed ? property.key : undefined,
    ]);
  }
  return entries;
}

function arrayEntries(
  pattern: NodeOf<"ArrayPattern">,
  source: Subject | null | undefined,
  known: Path,
): Entry[] {
  const entries: Entry[] = [];
  const literal = knownLiteral(source, known);
  for (const [index, element] of pattern.elements.entries()) {
    if (!element) continue;
    const unknown: Unknown = { type: "UnknownExpression" };
    entries.push([
      element,
      source?.type === "ArrayExpression"
        ? source.elements[index]
        : typeof literal === "string"
          ? literalNode(Array.from(literal)[index])
          : unknown,
    ]);
  }
  return entries;
}

export function patternOutcomes(
  pattern: Node | null | undefined,
  source: Subject | null | undefined,
  path: Path,
  conditions: Set<string>,
  parameterSource?: Path,
): Path[] {
  if (path.outcome !== "normal" || !pattern) return [path];
  source = unwrapSubject(source);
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
      !source || isUndefinedLiteral(source) || isUndefinedArgument(source, path.resolveBinding);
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
  let entries: Entry[] = [];
  if (pattern.type === "ObjectPattern") {
    if (knownNullish(source, parameterSource ?? path)) return [{ ...path, outcome: "throw" }];
    entries = objectEntries(pattern, source, path, parameterSource);
  } else if (pattern.type === "ArrayPattern") {
    if (knownNullish(source, parameterSource ?? path)) return [{ ...path, outcome: "throw" }];
    entries = arrayEntries(pattern, source, parameterSource ?? path);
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

export type Loop = NodeOf<
  "WhileStatement" | "DoWhileStatement" | "ForStatement" | "ForInStatement" | "ForOfStatement"
>;

export function isLoop(node: Subject): node is Loop {
  return (
    node.type === "WhileStatement" ||
    node.type === "DoWhileStatement" ||
    node.type === "ForStatement" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement"
  );
}

/** The `if` that one iteration of `node` runs: its test, then its body, else the loop exits. */
function iterationOf(node: Loop, element: Element): NodeOf<"IfStatement"> {
  const test =
    node.type === "ForInStatement" || node.type === "ForOfStatement"
      ? emptyName()
      : node.type === "ForStatement"
        ? (node.test ?? literalNode(true))
        : node.test;
  return synthetic<NodeOf<"IfStatement">>({
    type: "IfStatement",
    test,
    consequent:
      node.type === "ForInStatement" || node.type === "ForOfStatement"
        ? bindingBlock(node, element)
        : node.body,
    alternate: synthetic<NodeOf<"BreakStatement">>({ type: "BreakStatement", label: null }),
  });
}

/** One iteration of a `for...in` or `for...of`: the loop variable takes `element`, then the body runs. */
function bindingBlock(
  node: NodeOf<"ForInStatement" | "ForOfStatement">,
  element: Element,
): NodeOf<"BlockStatement"> {
  // Boundary: a spread element in an array literal is evaluated like the value it stands for.
  const item = element as Expression;
  const value =
    node.type === "ForOfStatement" && node.await
      ? synthetic<NodeOf<"AwaitExpression">>({ type: "AwaitExpression", argument: item })
      : item;
  const binding: Node =
    node.left.type === "VariableDeclaration"
      ? {
          ...node.left,
          declarations: node.left.declarations.map((declaration) => ({
            ...declaration,
            init: value,
          })),
        }
      : synthetic<NodeOf<"AssignmentExpression">>({
          type: "AssignmentExpression",
          operator: "=",
          left: node.left,
          right: value,
        });
  const body: Node[] = [binding, node.body];
  // Boundary: the block evaluates each entry as a subject, so a bare assignment stands where a statement belongs.
  return synthetic<NodeOf<"BlockStatement">>({ type: "BlockStatement", body: body as Statement[] });
}

export function loopOutcomes(
  node: Loop,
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
    const labeled = [...labels].reduce<NodeOf<"ForStatement" | "LabeledStatement">>(
      (body, name) =>
        synthetic<NodeOf<"LabeledStatement">>({
          type: "LabeledStatement",
          label: synthetic<LabelIdentifier>({ type: "Identifier", name }),
          body,
        }),
      { ...node, init: null },
    );
    return outcomes(
      synthetic<NodeOf<"BlockStatement">>({ type: "BlockStatement", body: [node.init, labeled] }),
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
  const right =
    node.type === "ForOfStatement" ? unwrapExpression(node.right, TYPE_AND_PARENS) : undefined;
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
  let first = node.type === "DoWhileStatement";
  for (let entry = pending.pop(); entry; entry = pending.pop()) {
    const { current, index, elements } = entry;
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
    const element = elements?.[index] ?? emptyName();
    const paths = outcomes(
      first ? node.body : iterationOf(node, element),
      current,
      bindings,
      conditions,
    );
    first = false;
    for (const next of paths) {
      if (next.label && !labels.has(next.label)) result.push(next);
      else if (next.outcome === "break")
        result.push({ ...next, outcome: "normal", label: undefined });
      else if (next.outcome === "normal" || next.outcome === "continue") {
        const updated = outcomes(
          node.type === "ForStatement" ? node.update : null,
          next,
          bindings,
          conditions,
        );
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
    [...(current.literals ?? [])].map(([binding, value]) => [binding?.start, value]),
    [...(current.bindings ?? [])].map(([binding, value]) => [binding?.start, value]),
    [...(current.functions ?? [])].map(([binding, fn]) => [binding?.start, fn.start]),
    [...(current.objects ?? [])].map(([binding, object]) => [binding?.start, object.start]),
    [...(current.uninitialized ?? [])].map((binding) => binding?.start),
  ]);
}

export function catchOutcomes(
  handler: NodeOf<"CatchClause">,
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
      const previous = outer.get(name);
      if (previous) restored.set(name, previous);
      return { ...current, bindings: restored };
    },
  );
}

/** The node an assignment chain `a = b = value` ends in. */
function assignedValue(node: Node): Node {
  let valueNode = node;
  while (valueNode.type === "AssignmentExpression" && valueNode.operator === "=")
    valueNode = unwrapExpression(valueNode.right, TYPE_AND_PARENS);
  return valueNode;
}

/** The status of the error `isError(x)` or `HTTPError.isError(x)` narrows `x` to, if `node` is such a call. */
function guardedStatus(
  node: NodeOf<"CallExpression">,
  current: Path,
  values: Bindings,
): ReturnType<typeof errorStatus> {
  const guard = unwrapExpression(node.callee, TYPE_AND_PARENS);
  const first = node.arguments.at(0); // absent for `isError()`
  const guarded = unwrapExpression(first, TYPE_AND_PARENS);
  return (isH3Reference(guard, "isError", current.resolveBinding, current.autoImports) ||
    isHttpErrorMember(guard, "isError", current)) &&
    node.arguments.length === 1 &&
    guarded?.type === "Identifier"
    ? errorStatus(values.get(current.resolveBinding(guarded)), current)
    : undefined;
}

export function conditionPaths(
  node: Node,
  path: Path,
  bindings: Bindings,
  conditions: Set<string>,
): { path: Path; value: boolean }[] {
  if (--path.budget.remaining < 0) throw analysisLimit;
  const expression = unwrapExpression(node, TYPE_AND_PARENS);
  if (expression.type === "UnaryExpression" && expression.operator === "!")
    return conditionPaths(expression.argument, path, bindings, conditions).map((result) => ({
      path: result.path,
      value: !result.value,
    }));
  if (expression.type === "LogicalExpression" && ["&&", "||"].includes(expression.operator))
    return conditionPaths(expression.left, path, bindings, conditions).flatMap((result) =>
      result.path.outcome === "normal" && result.value === (expression.operator === "&&")
        ? conditionPaths(expression.right, result.path, bindings, conditions)
        : [result],
    );
  return outcomes(expression, path, bindings, conditions).flatMap((current) => {
    if (current.outcome !== "normal") return [{ path: current, value: false }];
    const valueNode = assignedValue(expression);
    const values = current.bindings ?? bindings;
    const caught =
      valueNode.type === "CallExpression" ? guardedStatus(valueNode, current, values) : undefined;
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

export function isArrayIterator(node: Node | null | undefined, path: Path): boolean {
  if (node?.type !== "MemberExpression" || !node.computed) return false;
  const prototype = unwrapExpression(node.object, TYPE_AND_PARENS);
  return (
    prototype.type === "MemberExpression" &&
    !prototype.computed &&
    prototype.object.type === "Identifier" &&
    prototype.object.name === "Array" &&
    !path.resolveBinding(prototype.object) &&
    prototype.property.name === "prototype" &&
    node.property.type === "MemberExpression" &&
    !node.property.computed &&
    node.property.object.type === "Identifier" &&
    node.property.object.name === "Symbol" &&
    !path.resolveBinding(node.property.object) &&
    node.property.property.name === "iterator"
  );
}

export function switchEntries(
  node: NodeOf<"SwitchStatement">,
  path: Path,
  bindings: Bindings,
  conditions: Set<string>,
): { path: Path; entry: number }[] {
  const cases = node.cases;
  const fallback = cases.findIndex((item) => !item.test);
  const discriminant = unwrapExpression(node.discriminant, TYPE_AND_PARENS);
  return outcomes(discriminant, path, bindings, conditions).flatMap((evaluated) => {
    if (evaluated.outcome !== "normal") return [{ path: evaluated, entry: -1 }];
    const discriminantValue = evaluated.value;
    const uninitialized = lexicalTDZ({ body: cases.flatMap((item) => item.consequent) }, evaluated);
    let unmatched: Path[] = [{ ...evaluated, uninitialized }];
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
