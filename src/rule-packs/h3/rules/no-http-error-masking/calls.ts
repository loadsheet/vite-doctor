import type { Expression } from "oxc-parser";
import {
  unwrapExpression,
  TYPE_AND_PARENS,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { isFunctionNode } from "../shared.js";
import {
  conditionPaths,
  isUndefinedLiteral,
  literalNode,
  patternOutcomes,
} from "./control-flow.js";
import { knownLiteral, outcomes } from "./evaluate.js";
import {
  httpErrorFactory,
  memberKeyValue,
  numericStatus,
  objectPropertyKey,
  resolvedObject,
} from "./http-errors.js";
import {
  type BindingKey,
  type ErrorValue,
  type Evaluation,
  type Path,
  type Subject,
  type Value,
  conditionKey,
  errorStatus,
} from "./paths.js";
import {
  bindingName,
  bindingNames,
  callReferences,
  functionLocalNames,
  isLocalCallable,
  isUndefinedArgument,
  stableBinding,
} from "./scope.js";

type Invocation = NodeOf<"CallExpression" | "NewExpression">;
type Await = NodeOf<"AwaitExpression">;

function isInvocation(node: Subject): node is Invocation {
  return node.type === "CallExpression" || node.type === "NewExpression";
}

/** The program node a subject is; an unknown value holds no code, so it assigns and calls nothing. */
function codeOf(node: Subject): Node | undefined {
  return node.type === "UnknownExpression" ? undefined : node;
}

/** Copies the entry for `key` from `source`, when it has one. */
function restoreEntry<V>(
  target: Map<BindingKey, V>,
  source: ReadonlyMap<BindingKey, V> | undefined,
  key: BindingKey,
): void {
  const entry = source?.get(key);
  if (entry !== undefined) target.set(key, entry);
}

export function callOutcomes(evaluation: Evaluation): Path[] {
  const { node, path, bindings, conditions, argumentValues, evaluatedArguments, normal } =
    evaluation;
  let call: Subject = node;
  if (node.type === "AwaitExpression") {
    const operand = unwrapExpression(node.argument, TYPE_AND_PARENS);
    if (!isInvocation(operand)) return awaitedOutcomes(evaluation, node, operand);
    call = operand;
  }
  if (!argumentValues && isInvocation(call)) return argumentOutcomes(evaluation, call);
  // Anything but a call or `new` has no callee to resolve.
  if (!isInvocation(call))
    return call.type !== "UnknownExpression" && isFunctionNode(call)
      ? [normal]
      : opaqueOutcomes(evaluation);
  const suppliedArguments: readonly Subject[] = evaluatedArguments ?? call.arguments;
  let callee: Expression | undefined = unwrapExpression(call.callee, TYPE_AND_PARENS);
  if (
    (node.type === "AwaitExpression" || path.adoptingAsync) &&
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Promise" &&
    !path.resolveBinding(callee.object) &&
    memberKeyValue(callee, path) === "reject"
  ) {
    const rejection = argumentValues?.[0];
    return [
      {
        ...normal,
        outcome:
          rejection && "error" in rejection
            ? (errorStatus(rejection.error, path) ?? "throw")
            : "throw",
        value: rejection,
      },
    ];
  }
  if (callee.type === "Identifier") callee = path.functions?.get(path.resolveBinding(callee));
  if (callee?.type === "MemberExpression" && callee.object.type === "Identifier") {
    const object = path.objects?.get(path.resolveBinding(callee.object));
    const key = memberKeyValue(callee, path);
    const properties = object?.properties ?? [];
    const index = properties.findLastIndex(
      (item) => item.type !== "SpreadElement" && objectPropertyKey(item, path) === key,
    );
    if (
      index !== -1 &&
      !properties
        .slice(index + 1)
        .some(
          (item) =>
            item.type === "SpreadElement" ||
            (item.computed && knownLiteral(item.key, path) === undefined),
        )
    ) {
      const property = properties[index];
      if (property.type === "Property" && property.kind === "init")
        callee = unwrapExpression(property.value, TYPE_AND_PARENS);
      if (callee.type === "Identifier") callee = path.functions?.get(path.resolveBinding(callee));
    }
  }
  if (callee?.type === "ClassDeclaration" || callee?.type === "ClassExpression") {
    if (call.type !== "NewExpression") return [{ ...normal, outcome: "throw" }];
    const constructor = callee.body.body.find(
      (member): member is NodeOf<"MethodDefinition"> =>
        "kind" in member && member.kind === "constructor" && !member.static,
    )?.value;
    if (!constructor && callee.superClass) {
      const baseClass = path.superClasses?.get(callee);
      if (baseClass?.type === "ClassDeclaration" || baseClass?.type === "ClassExpression")
        return outcomes(
          { ...call, callee: baseClass },
          normal,
          bindings,
          conditions,
          argumentValues,
          evaluatedArguments,
        );
    }
    if (!constructor) return [normal];
    callee = constructor;
  }
  if (
    call.type === "NewExpression" &&
    (callee?.type === "ArrowFunctionExpression" ||
      (isFunctionNode(callee) && (callee.async || callee.generator)))
  )
    return [{ ...normal, outcome: "throw" }];
  if (
    call.type === "CallExpression" &&
    isFunctionNode(callee) &&
    callee.async &&
    !callee.generator &&
    node.type !== "AwaitExpression" &&
    !path.adoptingAsync
  ) {
    return outcomes(
      node,
      { ...normal, adoptingAsync: true },
      bindings,
      conditions,
      argumentValues,
      evaluatedArguments,
    ).map((result): Path => ({
      ...result,
      outcome: "normal",
      adoptingAsync: path.adoptingAsync,
      value:
        result.outcome === "normal"
          ? undefined
          : { promise: { outcome: result.outcome, value: result.value } },
    }));
  }
  if (
    isFunctionNode(callee) &&
    (!callee.async || node.type === "AwaitExpression" || path.adoptingAsync) &&
    !callee.generator
  )
    return invokeOutcomes(evaluation, suppliedArguments, callee);
  return opaqueOutcomes(evaluation);
}

function awaitedOutcomes(evaluation: Evaluation, assignment: Await, call: Expression): Path[] {
  const { bindings, conditions, normal } = evaluation;
  if (call.type === "ConditionalExpression")
    return conditionPaths(call.test, normal, bindings, conditions).flatMap(({ path, value }) =>
      path.outcome === "normal"
        ? outcomes(
            { ...assignment, argument: value ? call.consequent : call.alternate },
            path,
            bindings,
            conditions,
          )
        : [path],
    );
  if (call.type === "SequenceExpression") {
    let paths: Path[] = [normal];
    for (const expression of call.expressions.slice(0, -1))
      paths = paths.flatMap((current) =>
        current.outcome === "normal"
          ? outcomes(expression, current, bindings, conditions)
          : [current],
      );
    return paths.flatMap((current) =>
      current.outcome === "normal"
        ? outcomes(
            { ...assignment, argument: call.expressions[call.expressions.length - 1] },
            current,
            bindings,
            conditions,
          )
        : [current],
    );
  }
  if (call.type === "LogicalExpression" && call.operator === "??")
    return outcomes(call.left, normal, bindings, conditions).flatMap((path) => {
      if (path.outcome !== "normal") return [path];
      const value = path.value;
      const right =
        value && "literal" in value && value.literal != null
          ? []
          : outcomes({ ...assignment, argument: call.right }, path, bindings, conditions);
      return value && ("error" in value || "promise" in value || value.literal != null)
        ? [path]
        : value
          ? right
          : [path, ...right];
    });
  if (call.type === "LogicalExpression")
    return conditionPaths(call.left, normal, bindings, conditions).flatMap(({ path, value }) =>
      path.outcome === "normal" && value === (call.operator === "&&")
        ? outcomes({ ...assignment, argument: call.right }, path, bindings, conditions)
        : [path],
    );
  return outcomes(call, normal, bindings, conditions).map((current) =>
    current.outcome === "normal" && current.value && "promise" in current.value
      ? { ...current, ...current.value.promise }
      : current,
  );
}

type ArgumentState = { path: Path; values: (Value | undefined)[]; arguments: Subject[] };

function argumentOutcomes(evaluation: Evaluation, call: Invocation): Path[] {
  const { node, path, bindings, conditions, normal } = evaluation;
  const target = unwrapExpression(call.callee, TYPE_AND_PARENS);
  const adoptingArguments =
    (node.type === "AwaitExpression" || path.adoptingAsync) &&
    target.type === "MemberExpression" &&
    target.object.type === "Identifier" &&
    target.object.name === "Promise" &&
    !path.resolveBinding(target.object) &&
    memberKeyValue(target, path) === "all" &&
    unwrapExpression(call.arguments.at(0), TYPE_AND_PARENS)?.type === "ArrayExpression";
  let paths = outcomes(call.callee, { ...normal, adoptingAsync: false }, bindings, conditions).map(
    (current): ArgumentState => ({ path: current, values: [], arguments: [] }),
  );
  for (const argument of call.arguments) {
    paths = paths.flatMap(({ path: current, values, arguments: evaluatedArguments }) => {
      const evaluate = (
        item: Subject,
        state: Path,
        items: Subject[],
        itemValues: (Value | undefined)[],
      ): ArgumentState[] => {
        if (state.outcome !== "normal")
          return [{ path: state, values: itemValues, arguments: items }];
        const operand =
          item.type === "SpreadElement"
            ? unwrapExpression(item.argument, TYPE_AND_PARENS)
            : undefined;
        if (operand?.type === "ArrayExpression" && state.arrayIteratorElements !== null) {
          const elements = state.arrayIteratorElements ?? operand.elements;
          return elements.reduce<ArgumentState[]>(
            (results, element) =>
              results.flatMap((result) =>
                evaluate(
                  element ?? literalNode(undefined),
                  result.path,
                  result.arguments,
                  result.values,
                ),
              ),
            [{ path: state, values: itemValues, arguments: items }],
          );
        }
        return outcomes(
          item.type === "SpreadElement" ? item.argument : item,
          adoptingArguments ? { ...state, adoptingAsync: true } : state,
          bindings,
          conditions,
        ).map((evaluated) => ({
          path: { ...evaluated, adoptingAsync: state.adoptingAsync },
          values: [...itemValues, evaluated.value],
          arguments: [...items, item],
        }));
      };
      return evaluate(argument, current, evaluatedArguments, values);
    });
  }
  return paths.flatMap(({ path: current, values, arguments: evaluatedArguments }) => {
    if (current.outcome !== "normal") return [current];
    if (
      call.type === "CallExpression" &&
      target.type === "MemberExpression" &&
      !call.arguments.length &&
      memberKeyValue(target, current) === "then" &&
      current.value &&
      "promise" in current.value
    )
      return [
        path.adoptingAsync || node.type === "AwaitExpression"
          ? { ...current, ...current.value.promise }
          : current,
      ];
    return outcomes(
      node,
      { ...current, adoptingAsync: path.adoptingAsync },
      bindings,
      conditions,
      values,
      evaluatedArguments,
    );
  });
}

function invokeOutcomes(
  evaluation: Evaluation,
  suppliedArguments: readonly Subject[],
  callee: FunctionNode,
): Path[] {
  const { path, bindings, conditions, normal } = evaluation;
  // An exhausted analysis budget is not evidence that the call returns.
  if ((path.calls?.length ?? 0) >= 16) return [];
  const local = new Map(bindings);
  const shadows = new Set(functionLocalNames(callee));
  const functions = new Map(path.functions);
  const objects = new Map(path.objects);
  const promises = new Map(path.promises);
  if (
    callee.type === "FunctionExpression" &&
    callee.id &&
    path.resolveBinding(callee.id) === callee.id
  )
    shadows.add(callee.id.name);
  const localConditions = new Map(path.conditions);
  const localLiterals = new Map(path.literals);
  for (const name of shadows) {
    localLiterals.delete(path.resolveBinding({ name }, callee));
    local.delete(path.resolveBinding({ name }, callee));
    functions.delete(path.resolveBinding({ name }, callee));
    objects.delete(path.resolveBinding({ name }, callee));
    promises.delete(path.resolveBinding({ name }, callee));
    localConditions.delete(conditionKey({ name }, path, callee));
  }
  if (
    callee.type === "FunctionExpression" &&
    callee.id &&
    path.resolveBinding(callee.id) === callee.id
  )
    functions.set(path.resolveBinding(callee.id), callee);
  let parameterPaths: Path[] = [
    {
      ...normal,
      bindings: local,
      functions,
      objects,
      promises,
      conditions: localConditions,
      literals: localLiterals,
      calls: [...(path.calls ?? []), callee],
      asyncBody: callee.async,
      adoptingAsync: false,
      uninitialized: new Set([
        ...(path.uninitialized ?? []),
        ...callee.params.flatMap((param) =>
          bindingNames(param).map((name) => path.resolveBinding({ name }, callee)),
        ),
      ]),
    },
  ];
  for (const [index, param] of callee.params.entries())
    parameterPaths = parameterOutcomes(
      evaluation,
      suppliedArguments,
      callee,
      local,
      index,
      param,
      parameterPaths,
    );
  return parameterPaths
    .flatMap((current) =>
      current.outcome === "normal" ? outcomes(callee.body, current, local, conditions) : [current],
    )
    .map((current) => returnedPath(evaluation, callee, shadows, current));
}

function parameterOutcomes(
  evaluation: Evaluation,
  suppliedArguments: readonly Subject[],
  callee: FunctionNode,
  local: Map<BindingKey, ErrorValue>,
  index: number,
  param: FunctionNode["params"][number],
  parameterPaths: Path[],
): Path[] {
  const { path, conditions, argumentValues } = evaluation;
  const target = param.type === "AssignmentPattern" ? param.left : param;
  const defaultValue = param.type === "AssignmentPattern" ? param.right : undefined;
  const spreadIndex = suppliedArguments.findIndex((argument) => argument.type === "SpreadElement");
  const uncertain = spreadIndex !== -1 && index >= spreadIndex;
  // A call may supply fewer arguments than the function has parameters.
  const supplied: Subject | undefined = uncertain
    ? { type: "UnknownExpression" }
    : suppliedArguments.at(index);
  const suppliedValue = argumentValues?.[index];
  const defaulted =
    param.type === "AssignmentPattern" &&
    (!supplied ||
      isUndefinedLiteral(supplied) ||
      isUndefinedArgument(supplied, path.resolveBinding) ||
      (!uncertain &&
        suppliedValue &&
        "literal" in suppliedValue &&
        suppliedValue.literal === undefined));
  return parameterPaths.flatMap((current) => {
    if (current.outcome !== "normal") return [current];
    const choices = uncertain && param.type === "AssignmentPattern" ? [false, true] : [defaulted];
    return choices.flatMap((defaulted) => {
      const evaluated = defaulted ? outcomes(defaultValue, current, local, conditions) : [current];
      return evaluated.flatMap((result) => {
        if (result.outcome !== "normal") return [result];
        const uninitialized = new Set(result.uninitialized);
        for (const name of bindingNames(target))
          uninitialized.delete(result.resolveBinding({ name }, callee));
        result = { ...result, uninitialized };
        if (target.type !== "Identifier")
          return patternOutcomes(
            target,
            defaulted ? defaultValue : supplied,
            result,
            conditions,
            defaulted ? result : path,
          );
        const arg = defaulted ? defaultValue : supplied;
        const source = defaulted ? result : path;
        const value = defaulted ? result.value : uncertain ? undefined : suppliedValue;
        const error = value && "error" in value ? value.error : undefined;
        const values = new Map(result.bindings);
        if (error) values.set(result.resolveBinding(target), error);
        const booleans = new Map(result.conditions);
        const boolean =
          arg?.type === "Literal" && typeof arg.value === "boolean"
            ? arg.value
            : arg?.type === "Identifier"
              ? source.conditions.get(conditionKey(arg, source))
              : undefined;
        if (boolean !== undefined) booleans.set(conditionKey(target, result), boolean);
        const literals = new Map(result.literals);
        const objects = new Map(result.objects);
        const functions = new Map(result.functions);
        const promises = new Map(result.promises);
        const binding = result.resolveBinding(target);
        const object =
          arg?.type === "Identifier"
            ? source.objects?.get(source.resolveBinding(arg))
            : arg?.type === "ObjectExpression"
              ? arg
              : undefined;
        if (object) objects.set(binding, object);
        const fn =
          arg?.type === "Identifier"
            ? source.functions?.get(source.resolveBinding(arg))
            : arg?.type !== "UnknownExpression" && isLocalCallable(arg)
              ? arg
              : undefined;
        if (fn) functions.set(binding, fn);
        literals.delete(binding);
        if (value && "literal" in value) literals.set(binding, value);
        promises.delete(binding);
        if (value && "promise" in value) promises.set(binding, value);
        return {
          ...result,
          bindings: values,
          conditions: booleans,
          literals,
          objects,
          functions,
          promises,
        };
      });
    });
  });
}

function returnedPath(
  evaluation: Evaluation,
  callee: FunctionNode,
  shadows: Set<string>,
  current: Path,
): Path {
  const { node, path, bindings } = evaluation;
  const code = codeOf(node);
  const restored = new Map(
    [...(current.bindings ?? [])].filter(([binding]) => {
      const name = bindingName(binding);
      // A class binding or an unresolved name has no name to resolve again, so only the latter stays.
      return (
        bindings.has(binding) ||
        (name === undefined
          ? binding === undefined
          : path.resolveBinding({ name }, code) === binding)
      );
    }),
  );
  const restoredFunctions = new Map(current.functions);
  const restoredObjects = new Map(current.objects);
  const restoredConditions = new Map(current.conditions);
  const restoredLiterals = new Map(current.literals);
  const restoredPromises = new Map(current.promises);
  for (const name of shadows) {
    const binding = path.resolveBinding({ name }, callee);
    restored.delete(binding);
    restoredFunctions.delete(binding);
    restoredObjects.delete(binding);
    restoredLiterals.delete(binding);
    restoredPromises.delete(binding);
    restoreEntry(restoredLiterals, path.literals, binding);
    restoreEntry(restoredPromises, path.promises, binding);
    const key = conditionKey({ name }, path, callee);
    restoredConditions.delete(key);
    restoreEntry(restored, bindings, binding);
    restoreEntry(restoredFunctions, path.functions, binding);
    restoreEntry(restoredObjects, path.objects, binding);
    const condition = path.conditions.get(key);
    if (condition !== undefined) restoredConditions.set(key, condition);
  }
  const returnedValue =
    current.outcome === "exit" || callee.body?.type !== "BlockStatement"
      ? current.value
      : undefined;
  const adopted =
    (node.type === "AwaitExpression" || path.adoptingAsync) &&
    returnedValue &&
    "promise" in returnedValue
      ? returnedValue.promise
      : undefined;
  return {
    ...current,
    outcome: adopted?.outcome ?? (current.outcome === "exit" ? "normal" : current.outcome),
    value: adopted?.value ?? returnedValue,
    bindings: restored,
    functions: restoredFunctions,
    objects: restoredObjects,
    conditions: restoredConditions,
    literals: restoredLiterals,
    promises: restoredPromises,
    calls: path.calls,
    asyncBody: path.asyncBody,
    adoptingAsync: path.adoptingAsync,
  };
}

function opaqueOutcomes(evaluation: Evaluation): Path[] {
  const { node, path, bindings, normal } = evaluation;
  if (isInvocation(node)) {
    const target = unwrapExpression(node.callee, TYPE_AND_PARENS);
    const first = node.arguments.at(0);
    if (
      node.type === "CallExpression" &&
      target.type === "MemberExpression" &&
      target.object.type === "Identifier" &&
      target.object.name === "Object" &&
      !path.resolveBinding(target.object) &&
      memberKeyValue(target, path) === "assign" &&
      first?.type === "Identifier"
    ) {
      const error = bindings.get(path.resolveBinding(first));
      if (error) {
        const errors = new Map(normal.errors);
        for (const source of node.arguments.slice(1)) {
          const object = resolvedObject(source, normal);
          if (!object) {
            errors.set(error.id, "throw");
            continue;
          }
          const applyWrites = (source: NodeOf<"ObjectExpression">, visited: Set<Subject>) => {
            if (visited.has(source)) return;
            visited.add(source);
            for (const property of source.properties) {
              if (property.type === "SpreadElement") {
                const spread = resolvedObject(property.argument, normal);
                if (spread) applyWrites(spread, visited);
                else errors.set(error.id, "throw");
                continue;
              }
              const key = objectPropertyKey(property, normal);
              if (key === "statusCode" || key === "status")
                errors.set(error.id, numericStatus(property.value, normal) ?? "throw");
              else if (property.computed && key === undefined) errors.set(error.id, "throw");
            }
            visited.delete(source);
          };
          applyWrites(object, new Set());
        }
        return [{ ...normal, errors, value: { error } }];
      }
    }
    if (
      target.type === "Literal" ||
      target.type === "ObjectExpression" ||
      target.type === "ArrayExpression"
    )
      return [{ ...normal, outcome: "throw" }];
    if (target.type === "Identifier") {
      const binding = path.resolveBinding(target);
      const literal = path.literals?.get(binding);
      if (
        literal ||
        path.objects?.has(binding) ||
        (binding && path.functions?.has(binding) === false && path.bindings?.has(binding))
      )
        return [{ ...normal, outcome: "throw" }];
    }
  }
  const code = codeOf(node);
  const values = new Map(bindings);
  if (code)
    for (const binding of values.keys())
      if (!stableBinding(code, bindingName(binding))) values.delete(binding);
  for (const reference of code ? callReferences(code) : []) {
    const fn = path.functions?.get(path.resolveBinding(reference));
    if (!fn) continue;
    for (const binding of values.keys())
      if (!stableBinding(fn, bindingName(binding))) values.delete(binding);
  }
  let literals = path.literals;
  const unstableLiterals = [...(literals?.keys() ?? [])].filter((binding) => {
    const name = bindingName(binding);
    return code && name !== undefined && !stableBinding(code, name);
  });
  if (unstableLiterals.length) {
    const copy = new Map(literals);
    for (const binding of unstableLiterals) copy.delete(binding);
    literals = copy;
  }
  const objects = new Map(normal.objects);
  if (isInvocation(node)) {
    if (!httpErrorFactory(node, path)) {
      for (const argument of node.arguments) {
        const reference = unwrapExpression(
          argument.type === "SpreadElement" ? argument.argument : argument,
          TYPE_AND_PARENS,
        );
        if (reference.type !== "Identifier") continue;
        const object = objects.get(normal.resolveBinding(reference));
        if (object)
          for (const [binding, candidate] of objects)
            if (candidate === object) objects.delete(binding);
      }
    }
  }
  return [{ ...normal, bindings: values, literals, objects }];
}
