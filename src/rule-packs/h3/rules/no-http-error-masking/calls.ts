import type { AnyNode } from "../shared.js";
import { unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";
import { conditionPaths, patternOutcomes } from "./control-flow.js";
import { knownLiteral, outcomes } from "./evaluate.js";
import { httpErrorFactory, numericStatus, resolvedObject } from "./http-errors.js";
import {
  type ErrorValue,
  type Evaluation,
  type Path,
  type Value,
  conditionKey,
  errorStatus,
} from "./paths.js";
import {
  bindingNames,
  callReferences,
  functionLocalNames,
  isFunction,
  isLocalCallable,
  isUndefinedArgument,
  stableBinding,
} from "./scope.js";

export function callOutcomes(evaluation: Evaluation): Path[] {
  const { node, path, bindings, conditions, argumentValues, evaluatedArguments, normal } =
    evaluation;
  const assignment = node;
  let call =
    assignment.type === "AwaitExpression"
      ? unwrapExpression(assignment.argument, TYPE_AND_PARENS)
      : assignment;
  if (
    assignment.type === "AwaitExpression" &&
    call.type !== "CallExpression" &&
    call.type !== "NewExpression"
  )
    return awaitedOutcomes(evaluation, call);
  if (!argumentValues && (call.type === "CallExpression" || call.type === "NewExpression"))
    return argumentOutcomes(evaluation, call);
  if (evaluatedArguments) call = { ...call, arguments: evaluatedArguments };
  let callee = unwrapExpression(call.callee, TYPE_AND_PARENS);
  if (
    (assignment.type === "AwaitExpression" || path.adoptingAsync) &&
    callee?.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Promise" &&
    !path.resolveBinding(callee.object) &&
    (callee.computed ? knownLiteral(callee.property, path) : callee.property.name) === "reject"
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
  if (callee?.type === "Identifier") callee = path.functions?.get(path.resolveBinding(callee));
  if (callee?.type === "MemberExpression" && callee.object.type === "Identifier") {
    const object = path.objects?.get(path.resolveBinding(callee.object));
    const key = callee.computed ? knownLiteral(callee.property, path) : callee.property.name;
    const properties = object?.properties ?? [];
    const index = properties.findLastIndex(
      (item: AnyNode) =>
        item.type !== "SpreadElement" &&
        (item.computed ? knownLiteral(item.key, path) : (item.key.name ?? item.key.value)) === key,
    );
    if (
      index !== -1 &&
      !properties
        .slice(index + 1)
        .some(
          (item: AnyNode) =>
            item.type === "SpreadElement" ||
            (item.computed && knownLiteral(item.key, path) === undefined),
        )
    ) {
      const property = properties[index];
      if (property.kind === "init") callee = unwrapExpression(property.value, TYPE_AND_PARENS);
      if (callee?.type === "Identifier") callee = path.functions?.get(path.resolveBinding(callee));
    }
  }
  if (callee?.type === "ClassDeclaration" || callee?.type === "ClassExpression") {
    if (call.type !== "NewExpression") return [{ ...normal, outcome: "throw" }];
    const constructor = callee.body.body.find(
      (member: AnyNode) => member.kind === "constructor" && !member.static,
    )?.value;
    if (!constructor && callee.superClass) {
      const baseClass = path.superClasses?.get(callee);
      if (baseClass?.type === "ClassDeclaration" || baseClass?.type === "ClassExpression")
        return outcomes(
          { ...call, callee: baseClass } as AnyNode,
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
    (callee?.type === "ArrowFunctionExpression" || callee?.async || callee?.generator)
  )
    return [{ ...normal, outcome: "throw" }];
  if (
    call.type === "CallExpression" &&
    isFunction(callee) &&
    callee.async &&
    !callee.generator &&
    assignment.type !== "AwaitExpression" &&
    !path.adoptingAsync
  ) {
    return outcomes(
      assignment,
      { ...normal, adoptingAsync: true },
      bindings,
      conditions,
      argumentValues,
      evaluatedArguments,
    ).map((result) => ({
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
    (call.type === "CallExpression" ||
      (call.type === "NewExpression" && callee?.type !== "ArrowFunctionExpression")) &&
    isFunction(callee) &&
    (!callee.async || assignment.type === "AwaitExpression" || path.adoptingAsync) &&
    !callee.generator
  )
    return invokeOutcomes(evaluation, call, callee);
  if (!isFunction(node)) return opaqueOutcomes(evaluation);
  return [normal];
}

function awaitedOutcomes(evaluation: Evaluation, call: AnyNode): Path[] {
  const { node: assignment, bindings, conditions, normal } = evaluation;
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
            { ...assignment, argument: call.expressions.at(-1) },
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

function argumentOutcomes(evaluation: Evaluation, call: AnyNode): Path[] {
  const { node, node: assignment, path, bindings, conditions, normal } = evaluation;
  const target = unwrapExpression(call.callee, TYPE_AND_PARENS);
  const adoptingArguments =
    (assignment.type === "AwaitExpression" || path.adoptingAsync) &&
    target?.type === "MemberExpression" &&
    target.object.type === "Identifier" &&
    target.object.name === "Promise" &&
    !path.resolveBinding(target.object) &&
    (target.computed ? knownLiteral(target.property, path) : target.property.name) === "all" &&
    unwrapExpression(call.arguments[0], TYPE_AND_PARENS)?.type === "ArrayExpression";
  let paths = outcomes(call.callee, { ...normal, adoptingAsync: false }, bindings, conditions).map(
    (current) => ({
      path: current,
      values: [] as (Value | undefined)[],
      arguments: [] as AnyNode[],
    }),
  );
  for (const argument of call.arguments) {
    paths = paths.flatMap(({ path: current, values, arguments: evaluatedArguments }) => {
      const evaluate = (
        item: AnyNode,
        state: Path,
        items: AnyNode[],
        itemValues: (Value | undefined)[],
      ): typeof paths => {
        if (state.outcome !== "normal")
          return [{ path: state, values: itemValues, arguments: items }];
        const operand =
          item.type === "SpreadElement"
            ? unwrapExpression(item.argument, TYPE_AND_PARENS)
            : undefined;
        if (operand?.type === "ArrayExpression" && state.arrayIteratorElements !== null) {
          const elements: AnyNode[] = state.arrayIteratorElements ?? operand.elements;
          return elements.reduce<typeof paths>(
            (results, element) =>
              results.flatMap((result) =>
                evaluate(
                  element ?? { type: "Literal", value: undefined },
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
      target?.type === "MemberExpression" &&
      !call.arguments.length &&
      (target.computed ? knownLiteral(target.property, current) : target.property.name) ===
        "then" &&
      current.value &&
      "promise" in current.value
    )
      return [
        path.adoptingAsync || assignment.type === "AwaitExpression"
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

function invokeOutcomes(evaluation: Evaluation, call: AnyNode, callee: AnyNode): Path[] {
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
    localLiterals.delete(path.resolveBinding({ name } as AnyNode, callee));
    local.delete(path.resolveBinding({ name } as AnyNode, callee));
    functions.delete(path.resolveBinding({ name } as AnyNode, callee));
    objects.delete(path.resolveBinding({ name } as AnyNode, callee));
    promises.delete(path.resolveBinding({ name } as AnyNode, callee));
    localConditions.delete(conditionKey({ name } as AnyNode, path, callee));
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
      asyncBody: Boolean(callee.async),
      adoptingAsync: false,
      uninitialized: new Set([
        ...(path.uninitialized ?? []),
        ...callee.params.flatMap((param: AnyNode) =>
          bindingNames(param).map((name) => path.resolveBinding({ name } as AnyNode, callee)),
        ),
      ]),
    },
  ];
  for (const [index, param] of callee.params.entries())
    parameterPaths = parameterOutcomes(
      evaluation,
      call,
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
  call: AnyNode,
  callee: AnyNode,
  local: Map<AnyNode, ErrorValue>,
  index: number,
  param: AnyNode,
  parameterPaths: Path[],
): Path[] {
  const { path, conditions, argumentValues } = evaluation;
  const target = param.type === "AssignmentPattern" ? param.left : param;
  const spreadIndex = call.arguments.findIndex(
    (argument: AnyNode) => argument.type === "SpreadElement",
  );
  const uncertain = spreadIndex !== -1 && index >= spreadIndex;
  const supplied = uncertain ? { type: "UnknownExpression" } : call.arguments[index];
  const defaulted =
    param.type === "AssignmentPattern" &&
    (!supplied ||
      (supplied.type === "Literal" && supplied.value === undefined) ||
      isUndefinedArgument(supplied, path.resolveBinding) ||
      (!uncertain &&
        argumentValues?.[index] &&
        "literal" in argumentValues[index] &&
        argumentValues[index].literal === undefined));
  return parameterPaths.flatMap((current) => {
    if (current.outcome !== "normal") return [current];
    const choices = uncertain && param.type === "AssignmentPattern" ? [false, true] : [defaulted];
    return choices.flatMap((defaulted) => {
      const evaluated = defaulted ? outcomes(param.right, current, local, conditions) : [current];
      return evaluated.flatMap((result) => {
        if (result.outcome !== "normal") return [result];
        const uninitialized = new Set(result.uninitialized);
        for (const name of bindingNames(target))
          uninitialized.delete(result.resolveBinding({ name } as AnyNode, callee));
        result = { ...result, uninitialized };
        if (target.type !== "Identifier")
          return patternOutcomes(
            target,
            defaulted ? param.right : supplied,
            result,
            conditions,
            defaulted ? result : path,
          );
        const arg = defaulted ? param.right : supplied;
        const source = defaulted ? result : path;
        const value = defaulted ? result.value : uncertain ? undefined : argumentValues?.[index];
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
            : isLocalCallable(arg)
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
  callee: AnyNode,
  shadows: Set<string>,
  current: Path,
): Path {
  const { node: assignment, node, path, bindings } = evaluation;
  const restored = new Map(
    [...(current.bindings ?? [])].filter(
      ([name]) =>
        bindings.has(name) || path.resolveBinding({ name: name?.name } as AnyNode, node) === name,
    ),
  );
  const restoredFunctions = new Map(current.functions);
  const restoredObjects = new Map(current.objects);
  const restoredConditions = new Map(current.conditions);
  const restoredLiterals = new Map(current.literals);
  const restoredPromises = new Map(current.promises);
  for (const name of shadows) {
    const binding = path.resolveBinding({ name } as AnyNode, callee);
    restored.delete(binding);
    restoredFunctions.delete(binding);
    restoredObjects.delete(binding);
    restoredLiterals.delete(binding);
    restoredPromises.delete(binding);
    if (path.literals?.has(binding)) restoredLiterals.set(binding, path.literals.get(binding)!);
    if (path.promises?.has(binding)) restoredPromises.set(binding, path.promises.get(binding)!);
    const key = conditionKey({ name } as AnyNode, path, callee);
    restoredConditions.delete(key);
    if (bindings.has(binding)) restored.set(binding, bindings.get(binding)!);
    if (path.functions?.has(binding)) restoredFunctions.set(binding, path.functions.get(binding)!);
    if (path.objects?.has(binding)) restoredObjects.set(binding, path.objects.get(binding)!);
    if (path.conditions.has(key)) restoredConditions.set(key, path.conditions.get(key)!);
  }
  const returnedValue =
    current.outcome === "exit" || callee.body.type !== "BlockStatement" ? current.value : undefined;
  const adopted =
    (assignment.type === "AwaitExpression" || path.adoptingAsync) &&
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
  if (node.type === "CallExpression" || node.type === "NewExpression") {
    const target = unwrapExpression(node.callee, TYPE_AND_PARENS);
    if (
      node.type === "CallExpression" &&
      target?.type === "MemberExpression" &&
      target.object.type === "Identifier" &&
      target.object.name === "Object" &&
      !path.resolveBinding(target.object) &&
      (target.computed ? knownLiteral(target.property, path) : target.property.name) === "assign" &&
      node.arguments[0]?.type === "Identifier"
    ) {
      const error = bindings.get(path.resolveBinding(node.arguments[0]));
      if (error) {
        const errors = new Map(normal.errors);
        for (const source of node.arguments.slice(1)) {
          const object = resolvedObject(source, normal);
          if (!object) {
            errors.set(error.id, "throw");
            continue;
          }
          const applyWrites = (source: AnyNode, visited: Set<AnyNode>) => {
            if (visited.has(source)) return;
            visited.add(source);
            for (const property of source.properties) {
              if (property.type === "SpreadElement") {
                const spread = resolvedObject(property.argument, normal);
                if (spread) applyWrites(spread, visited);
                else errors.set(error.id, "throw");
                continue;
              }
              const key = property.computed
                ? knownLiteral(property.key, normal)
                : (property.key?.name ?? property.key?.value);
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
    if (["Literal", "ObjectExpression", "ArrayExpression"].includes(target?.type))
      return [{ ...normal, outcome: "throw" }];
    if (target?.type === "Identifier") {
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
  const values = new Map(bindings);
  for (const binding of values.keys())
    if (!stableBinding(node, binding?.name)) values.delete(binding);
  for (const reference of callReferences(node)) {
    const fn = path.functions?.get(path.resolveBinding(reference));
    if (!fn) continue;
    for (const binding of values.keys())
      if (!stableBinding(fn, binding?.name)) values.delete(binding);
  }
  let literals = path.literals;
  const unstableLiterals = [...(literals?.keys() ?? [])].filter(
    (binding) => binding.type === "Identifier" && !stableBinding(node, binding.name),
  );
  if (unstableLiterals.length) {
    const copy = new Map(literals);
    for (const binding of unstableLiterals) copy.delete(binding);
    literals = copy;
  }
  const objects = new Map(normal.objects);
  if (node.type === "CallExpression" || node.type === "NewExpression") {
    if (!httpErrorFactory(node, path)) {
      for (const argument of node.arguments) {
        const reference = unwrapExpression(
          argument.type === "SpreadElement" ? argument.argument : argument,
          TYPE_AND_PARENS,
        );
        if (reference?.type !== "Identifier") continue;
        const object = objects.get(normal.resolveBinding(reference));
        if (object)
          for (const [binding, candidate] of objects)
            if (candidate === object) objects.delete(binding);
      }
    }
  }
  return [{ ...normal, bindings: values, literals, objects }];
}
