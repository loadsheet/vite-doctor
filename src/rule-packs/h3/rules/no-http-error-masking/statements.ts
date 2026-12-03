import type { AnyNode } from "../shared.js";
import { parentOf, unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";
import {
  catchOutcomes,
  conditionPaths,
  isLoop,
  loopOutcomes,
  patternOutcomes,
  switchEntries,
} from "./control-flow.js";
import { outcomes } from "./evaluate.js";
import { type Evaluation, type Path, conditionKey, errorStatus, pathKey } from "./paths.js";
import { bindingNames, blockBindings, isLocalCallable, lexicalTDZ } from "./scope.js";

export function blockOutcomes(evaluation: Evaluation): Path[] {
  const { node, path, bindings, conditions, normal } = evaluation;
  const locals = blockBindings(node);
  const functions = new Map(path.functions);
  const objects = new Map(path.objects);
  const promises = new Map(path.promises);
  for (const name of locals) functions.delete(path.resolveBinding({ name } as AnyNode, node));
  for (const name of locals) objects.delete(path.resolveBinding({ name } as AnyNode, node));
  for (const name of locals) promises.delete(path.resolveBinding({ name } as AnyNode, node));
  for (const statement of node.body) {
    if (statement.type === "FunctionDeclaration" && statement.id)
      functions.set(path.resolveBinding(statement.id), statement);
  }
  const uninitialized = lexicalTDZ(node, path);
  const scopedBindings = new Map(bindings);
  const scopedConditions = new Map(normal.conditions);
  for (const name of locals) {
    scopedBindings.delete(path.resolveBinding({ name } as AnyNode, node));
    scopedConditions.delete(conditionKey({ name } as AnyNode, path, node));
  }
  let paths: Path[] = [
    {
      ...normal,
      bindings: scopedBindings,
      functions,
      objects,
      promises,
      conditions: scopedConditions,
      uninitialized,
    },
  ];
  for (const statement of node.body) {
    const next = paths.flatMap((current) =>
      current.outcome === "normal"
        ? outcomes(statement, current, scopedBindings, conditions)
        : [current],
    );
    paths = [
      ...new Map(
        next.map((current) => [
          pathKey([
            current.outcome,
            current.label,
            [...(current.uninitialized ?? [])].map((binding) => binding.start),
            current.value,
            [...(current.errors ?? [])],
            [...(current.literals ?? [])].map(([node, value]) => [node.start, value]),
            [...(current.bindings ?? [])].map(([binding, value]) => [binding?.start, value]),
            [...current.conditions].sort(([a], [b]) => a.localeCompare(b)),
            [...(current.functions ?? [])]
              .map(([binding, fn]) => [binding.start, fn.start])
              .sort(([a], [b]) => a - b),
            [...(current.objects ?? [])]
              .map(([binding, object]) => [binding.start, object.start])
              .sort(([a], [b]) => a - b),
            [...(current.promises ?? [])].map(([binding, value]) => [binding.start, value]),
          ]),
          current,
        ]),
      ).values(),
    ];
  }
  return paths.map((current) => {
    const restored = new Map(current.conditions);
    for (const name of locals) {
      const key = conditionKey({ name } as AnyNode, path, node);
      restored.delete(key);
      if (path.conditions.has(key)) restored.set(key, path.conditions.get(key)!);
    }
    const restoredBindings = new Map(current.bindings);
    for (const name of locals) {
      const binding = path.resolveBinding({ name } as AnyNode, node);
      restoredBindings.delete(binding);
      if (bindings.has(binding)) restoredBindings.set(binding, bindings.get(binding)!);
    }
    const restoredFunctions = new Map(current.functions);
    const restoredObjects = new Map(current.objects);
    const restoredPromises = new Map(current.promises);
    for (const name of locals) {
      const binding = path.resolveBinding({ name } as AnyNode, node);
      restoredFunctions.delete(binding);
      restoredObjects.delete(binding);
      restoredPromises.delete(binding);
      if (path.functions?.has(binding))
        restoredFunctions.set(binding, path.functions.get(binding)!);
      if (path.objects?.has(binding)) restoredObjects.set(binding, path.objects.get(binding)!);
      if (path.promises?.has(binding)) restoredPromises.set(binding, path.promises.get(binding)!);
    }
    return {
      ...current,
      bindings: restoredBindings,
      functions: restoredFunctions,
      objects: restoredObjects,
      promises: restoredPromises,
      conditions: restored,
    };
  });
}

export function throwOutcomes(evaluation: Evaluation): Path[] {
  const { node, bindings, conditions, normal } = evaluation;
  const argument = unwrapExpression(node.argument, TYPE_AND_PARENS);
  if (argument?.type === "ConditionalExpression")
    return conditionPaths(argument.test, normal, bindings, conditions).flatMap(({ path, value }) =>
      path.outcome === "normal"
        ? outcomes(
            {
              type: "ThrowStatement",
              argument: value ? argument.consequent : argument.alternate,
            },
            path,
            bindings,
            conditions,
          )
        : [path],
    );
  return outcomes(argument, normal, bindings, conditions).map((current) => {
    if (current.outcome !== "normal") return current;
    const outcome =
      errorStatus(
        current.value && "error" in current.value ? current.value.error : undefined,
        current,
      ) ?? (current.value && "literal" in current.value ? "server-error" : "throw");
    return {
      ...current,
      outcome:
        outcome === "throw" && argument?.type === "ObjectExpression" ? "server-error" : outcome,
    };
  });
}

export function labeledOutcomes(evaluation: Evaluation): Path[] {
  const { node, bindings, conditions, normal } = evaluation;
  const labels = new Set<string>();
  let body = node;
  while (body.type === "LabeledStatement") {
    labels.add(body.label.name);
    body = body.body;
  }
  const paths = isLoop(body)
    ? loopOutcomes(body, normal, bindings, conditions, labels)
    : outcomes(body, normal, bindings, conditions);
  return paths.map((current) =>
    current.outcome === "break" && current.label && labels.has(current.label)
      ? { ...current, outcome: "normal", label: undefined }
      : current,
  );
}

export function switchOutcomes(evaluation: Evaluation): Path[] {
  const { node, bindings, conditions, normal } = evaluation;
  const cases: AnyNode[] = node.cases;
  return switchEntries(node, normal, bindings, conditions).flatMap(({ path, entry }) => {
    if (entry === -1) return [path];
    return outcomes(
      { type: "BlockStatement", body: cases.slice(entry).flatMap((item) => item.consequent) },
      path,
      bindings,
      conditions,
    ).map((current) =>
      current.outcome === "break" && !current.label
        ? { ...current, outcome: "normal" as const }
        : current,
    );
  });
}

export function declarationOutcomes(evaluation: Evaluation): Path[] {
  const { node, bindings, conditions, normal } = evaluation;
  let paths: Path[] = [normal];
  for (const declaration of node.declarations) {
    paths = paths.flatMap((current) => {
      if (current.outcome !== "normal") return [current];
      return outcomes(declaration.init, current, bindings, conditions)
        .flatMap((evaluated) =>
          patternOutcomes(declaration.id, declaration.init, evaluated, conditions, evaluated),
        )
        .map((evaluated) => {
          if (evaluated.outcome !== "normal") return evaluated;
          const next = new Map(evaluated.conditions);
          const values = new Map(evaluated.bindings);
          const functions = new Map(evaluated.functions);
          const objects = new Map(evaluated.objects);
          for (const name of bindingNames(declaration.id)) {
            if (declaration.id.type === "Identifier")
              next.delete(conditionKey({ name } as AnyNode, evaluated, declaration.id));
            if (declaration.init && declaration.id.type === "Identifier") {
              functions.delete(evaluated.resolveBinding({ name } as AnyNode, declaration.id));
              objects.delete(evaluated.resolveBinding({ name } as AnyNode, declaration.id));
              values.delete(evaluated.resolveBinding({ name } as AnyNode, declaration.id));
            }
          }
          if (declaration.id.type === "Identifier") {
            const name = declaration.id.name;
            const initializer = unwrapExpression(declaration.init, TYPE_AND_PARENS);
            const fn = isLocalCallable(initializer)
              ? initializer
              : initializer?.type === "Identifier"
                ? evaluated.functions?.get(evaluated.resolveBinding(initializer))
                : undefined;
            if (fn) functions.set(evaluated.resolveBinding(declaration.id), fn);
            const object =
              initializer?.type === "ObjectExpression"
                ? initializer
                : initializer?.type === "Identifier"
                  ? evaluated.objects?.get(evaluated.resolveBinding(initializer))
                  : undefined;
            if (object) objects.set(evaluated.resolveBinding(declaration.id), object);
            const value = evaluated.value;
            if (value && "error" in value)
              values.set(evaluated.resolveBinding(declaration.id), value.error);
            if (
              declaration.init?.type === "Literal" &&
              typeof declaration.init.value === "boolean" &&
              conditions.has(name)
            )
              next.set(conditionKey(declaration.id, evaluated), declaration.init.value);
          }
          const literals = new Map(evaluated.literals);
          const promises = new Map(evaluated.promises);
          const uninitialized = new Set(evaluated.uninitialized);
          for (const name of bindingNames(declaration.id)) {
            const reference =
              declaration.id.type === "Identifier"
                ? declaration.id
                : { ...declaration.id, type: "Identifier", name };
            const binding = evaluated.resolveBinding(reference, declaration.id);
            if (binding) {
              if (declaration.id.type === "Identifier") literals.delete(binding);
              if (declaration.id.type === "Identifier") promises.delete(binding);
              uninitialized.delete(binding);
              if (
                declaration.id.type === "Identifier" &&
                evaluated.value &&
                "literal" in evaluated.value
              )
                literals.set(binding, evaluated.value);
              if (
                declaration.id.type === "Identifier" &&
                evaluated.value &&
                "promise" in evaluated.value
              )
                promises.set(binding, evaluated.value);
              else if (declaration.id.type === "Identifier" && !declaration.init)
                literals.set(binding, { literal: undefined });
            }
          }
          return {
            ...evaluated,
            value: undefined,
            bindings: values,
            functions,
            objects,
            conditions: next,
            literals,
            promises,
            uninitialized,
          };
        });
    });
  }
  return paths;
}

export function classOutcomes(evaluation: Evaluation): Path[] {
  const { node, bindings, conditions, normal } = evaluation;
  const uninitialized = new Set(normal.uninitialized);
  if (node.id) uninitialized.add(normal.resolveBinding(node.id));
  let paths = outcomes(node.superClass, { ...normal, uninitialized }, bindings, conditions);
  paths = paths.map((current) => {
    if (current.outcome !== "normal" || !node.superClass) return current;
    const base = unwrapExpression(node.superClass, TYPE_AND_PARENS);
    const resolved =
      base?.type === "Identifier" ? current.functions?.get(current.resolveBinding(base)) : base;
    if (resolved?.type !== "ClassDeclaration" && resolved?.type !== "ClassExpression")
      return current;
    return {
      ...current,
      superClasses: new Map(current.superClasses).set(node, resolved),
    };
  });
  for (const member of node.body.body) {
    if (member.computed)
      paths = paths.flatMap((current) =>
        current.outcome === "normal"
          ? outcomes(member.key, current, bindings, conditions)
          : [current],
      );
  }
  paths = paths.map((current) => {
    const uninitialized = new Set(current.uninitialized);
    if (node.id) uninitialized.delete(current.resolveBinding(node.id));
    return { ...current, uninitialized };
  });
  for (const member of node.body.body) {
    const initializer =
      member.type === "StaticBlock"
        ? { ...member, type: "BlockStatement" }
        : member.static && member.type === "PropertyDefinition"
          ? member.value
          : undefined;
    if (initializer)
      paths = paths.flatMap((current) =>
        current.outcome === "normal"
          ? outcomes(initializer, current, bindings, conditions)
          : [current],
      );
  }
  return paths.map((current) => {
    if (current.outcome !== "normal") return current;
    const uninitialized = new Set(current.uninitialized);
    if (node.id) uninitialized.delete(node.id);
    const functions = new Map(current.functions);
    if (node.type === "ClassDeclaration" && node.id)
      functions.set(
        current.resolveBinding({ name: node.id.name } as AnyNode, parentOf(node)) ??
          current.resolveBinding(node.id) ??
          node.id,
        node,
      );
    return { ...current, uninitialized, functions, value: undefined };
  });
}

export function tryOutcomes(evaluation: Evaluation): Path[] {
  const { node, bindings, conditions, normal } = evaluation;
  let paths = outcomes(node.block, normal, bindings, conditions);
  if (node.handler) {
    paths = paths.flatMap((current) =>
      typeof current.outcome === "number" ||
      current.outcome === "server-error" ||
      current.outcome === "throw"
        ? catchOutcomes(node.handler, current, bindings, conditions)
        : [current],
    );
  }
  if (node.finalizer) {
    paths = paths.flatMap((current) =>
      outcomes(node.finalizer, current, bindings, conditions).map((final) =>
        final.outcome === "normal"
          ? {
              ...final,
              outcome:
                (typeof current.outcome === "number" ||
                  current.outcome === "server-error" ||
                  current.outcome === "throw") &&
                current.value &&
                "error" in current.value
                  ? (errorStatus(current.value.error, final) ?? current.outcome)
                  : current.outcome,
              label: current.label,
              value: current.value,
            }
          : final,
      ),
    );
  }
  return paths;
}
