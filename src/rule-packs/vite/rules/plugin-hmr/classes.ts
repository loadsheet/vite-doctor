import type { AnyNode } from "../shared.js";
import { walk } from "./control-flow.js";
import { evaluate, inspect } from "./evaluate.js";
import { walkNewPromise } from "./promises.js";
import {
  type Completion,
  type EvaluationFrame,
  type InterpreterState,
  UNHANDLED,
} from "./state.js";
import {
  arrayElements,
  definitionKey,
  effectiveProperties,
  expand,
  identity,
  propertyKey,
  sameMapKey,
} from "./values.js";

export function walkClass(state: InterpreterState, frame: EvaluationFrame, node: AnyNode): boolean {
  if (node.id) frame.environment.set(state.resolve(node.id), node);
  if (!state.properties.has(node)) state.properties.set(node, new Map());
  for (const field of node.body.body) {
    if (
      field.static &&
      field.type === "MethodDefinition" &&
      ["method", "get", "set"].includes(field.kind)
    ) {
      const key = field.computed
        ? identity(state, field.key, frame.environment)?.value
        : (field.key?.name ?? field.key?.value);
      if (key !== undefined) {
        if (field.kind === "get" || field.kind === "set") {
          const accessors = field.kind === "get" ? state.classGetters : state.classSetters;
          if (!accessors.has(node)) accessors.set(node, new Map());
          accessors.get(node)!.set(String(key), field.value);
        } else state.properties.get(node)!.set(String(key), field.value);
      }
    }
  }
  if (!walk(state, frame, node.superClass)) return false;
  const superclass = identity(state, node.superClass, frame.environment);
  for (const [key, value] of state.properties.get(superclass) ?? []) {
    if (
      !state.properties.get(node)!.has(key) &&
      !state.classGetters.get(node)?.has(key) &&
      !state.classSetters.get(node)?.has(key)
    )
      state.properties.get(node)!.set(key, value);
  }
  for (const [key, getter] of state.classGetters.get(superclass) ?? []) {
    if (
      !state.properties.get(node)!.has(key) &&
      !state.classGetters.get(node)?.has(key) &&
      !state.classSetters.get(node)?.has(key)
    ) {
      if (!state.classGetters.has(node)) state.classGetters.set(node, new Map());
      state.classGetters.get(node)!.set(key, getter);
    }
  }
  for (const [key, setter] of state.classSetters.get(superclass) ?? []) {
    if (
      !state.properties.get(node)!.has(key) &&
      !state.classGetters.get(node)?.has(key) &&
      !state.classSetters.get(node)?.has(key)
    ) {
      if (!state.classSetters.has(node)) state.classSetters.set(node, new Map());
      state.classSetters.get(node)!.set(key, setter);
    }
  }
  const walkStatic = (field: AnyNode, key?: string): boolean => {
    const hadReceiver = frame.environment.has(state.thisBinding);
    const receiver = frame.environment.get(state.thisBinding);
    frame.environment.set(state.thisBinding, node);
    try {
      if (field.type === "PropertyDefinition") {
        if (!walk(state, frame, field.value)) return false;
        if (key !== undefined)
          state.properties
            .get(node)!
            .set(String(key), identity(state, field.value, frame.environment));
        return true;
      }
      return walk(state, frame, field);
    } finally {
      if (hadReceiver) frame.environment.set(state.thisBinding, receiver);
      else frame.environment.delete(state.thisBinding);
    }
  };
  for (const field of node.body.body) {
    if (field.computed && !walk(state, frame, field.key)) return false;
    if (field.type === "PropertyDefinition" && field.static) {
      const key = field.computed
        ? identity(state, field.key, frame.environment)?.value
        : (field.key?.name ?? field.key?.value);
      if (!walkStatic(field, key)) return false;
    } else if (field.type === "StaticBlock" && !walkStatic(field)) return false;
  }
  return true;
}

export function walkObject(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
): boolean {
  const spreadGetters = (source: AnyNode): boolean => {
    for (const [key, { property, receiver, accessor }] of effectiveProperties(
      state,
      source,
      frame.environment,
    )) {
      if (!accessor || property.kind !== "get") continue;
      const completion = inspect(
        state,
        property.value,
        [],
        frame.environment,
        frame.module,
        receiver,
      );
      if (!completion.normal) return false;
      if (!state.properties.has(node)) state.properties.set(node, new Map());
      state.properties.get(node)!.set(key, completion.value);
    }
    return true;
  };
  for (const property of node.properties) {
    if (!walk(state, frame, property)) return false;
    if (property.type === "SpreadElement" && !spreadGetters(property.argument)) return false;
    if (property.type === "Property") {
      const key = definitionKey(state, property, frame.environment);
      if (key !== undefined && state.properties.get(node)?.has(key))
        state.properties.get(node)!.set(key, identity(state, property.value, frame.environment));
    }
  }
  return true;
}

export function walkNew(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
): boolean | typeof UNHANDLED {
  if (!walk(state, frame, node.callee)) return false;
  const value = identity(state, node.callee, frame.environment);
  const target = state.callbacks.get(value) ?? value;
  if (value === "Map" && !state.resolve(node.callee)) {
    if (!walk(state, frame, node.arguments)) return false;
    const source = identity(state, node.arguments[0], frame.environment);
    if (!source || source?.type === "ArrayExpression") {
      const entries: AnyNode[] = [];
      for (const entry of source
        ? expand(state, arrayElements(state, source), frame.environment)
        : []) {
        const known = identity(state, entry, frame.environment);
        if (known?.type !== "ArrayExpression") return true;
        const [key, item] = arrayElements(state, known);
        const index = entries.findIndex((existing) =>
          sameMapKey(arrayElements(state, existing)[0], identity(state, key, frame.environment)),
        );
        const updated = {
          type: "ArrayExpression",
          elements: [
            identity(state, key, frame.environment),
            identity(state, item, frame.environment),
          ],
        };
        if (index < 0) entries.push(updated);
        else entries[index] = updated;
      }
      const collection = {
        type: "ArrayExpression",
        elements: entries,
      };
      state.mapCollections.add(collection);
      state.returned.set(node, collection);
    }
    return true;
  }
  if (value === "Set" && !state.resolve(node.callee) && !node.arguments[0]) {
    const collection = { type: "ArrayExpression", elements: [] };
    state.setCollections.add(collection);
    state.returned.set(node, collection);
    return true;
  }
  if (value === "Set" && !state.resolve(node.callee)) {
    if (!walk(state, frame, node.arguments)) return false;
    const source = identity(state, node.arguments[0], frame.environment);
    if (source?.type === "ArrayExpression") {
      const collection = {
        type: "ArrayExpression",
        elements: expand(state, arrayElements(state, source), frame.environment)
          .map((element: AnyNode) => identity(state, element, frame.environment))
          .filter(
            (element: AnyNode, index: number, elements: AnyNode[]) =>
              elements.findIndex((other) => sameMapKey(element, other)) === index,
          ),
      };
      state.setCollections.add(collection);
      state.returned.set(node, collection);
    }
    return true;
  }
  if (
    value === "Promise" ||
    (value?.type === "MemberExpression" &&
      propertyKey(state, value) === "Promise" &&
      ["window", "globalThis", "self"].includes(identity(state, value.object, frame.environment)))
  ) {
    return walkNewPromise(state, frame, node);
  }
  if (
    ["ClassDeclaration", "ClassExpression", "FunctionDeclaration", "FunctionExpression"].includes(
      target?.type,
    ) &&
    !target.async &&
    !target.generator
  ) {
    return walkNewFunction(state, frame, node, target);
  }
  return UNHANDLED;
}

function walkNewFunction(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: AnyNode,
  target: AnyNode,
): boolean | typeof UNHANDLED {
  if (!walk(state, frame, node.arguments)) return false;
  const constructing = new Set<AnyNode>();
  const construct = (target: AnyNode, args: AnyNode[], allocated: AnyNode = {}): Completion => {
    if (constructing.has(target)) return { normal: false, abrupt: true };
    constructing.add(target);
    let instance: AnyNode = allocated;
    state.properties.set(instance, new Map());
    const local = new Map(frame.environment);
    local.set(state.thisBinding, instance);
    const fields = ["ClassDeclaration", "ClassExpression"].includes(target.type)
      ? target.body.body
      : [];
    const initialize = (): Completion => {
      for (const field of fields) {
        if (field.static) continue;
        const key = field.computed
          ? identity(state, field.key, local)?.value
          : (field.key?.name ?? field.key?.value);
        if (field.type === "PropertyDefinition") {
          if (field.value) {
            const completion = evaluate(state, field.value, local, frame.module);
            if (!completion.normal) return completion;
          }
          if (key !== undefined)
            state.properties.get(instance)!.set(key, identity(state, field.value, local));
        } else if (key !== undefined && ["get", "set"].includes(field.kind)) {
          const accessors = field.kind === "get" ? state.classGetters : state.classSetters;
          if (!accessors.has(instance)) accessors.set(instance, new Map());
          accessors.get(instance)!.set(String(key), field.value);
        } else if (key !== undefined && field.kind !== "constructor") {
          state.properties.get(instance)!.set(key, field.value);
        }
      }
      return { normal: true, abrupt: false };
    };
    const baseValue = identity(state, target.superClass, frame.environment);
    const base = state.callbacks.get(baseValue) ?? baseValue;
    const derived = Boolean(target.superClass);
    const constructableBase =
      ["ClassDeclaration", "ClassExpression", "FunctionDeclaration", "FunctionExpression"].includes(
        base?.type,
      ) &&
      !base.async &&
      !base.generator;
    const builtInResource = !constructableBase && ["WebSocket", "EventSource"].includes(base);
    const initializeBase = (baseArgs: AnyNode[]): Completion => {
      const completion = constructableBase
        ? construct(base, baseArgs, instance)
        : { normal: true, abrupt: false };
      if (!completion.normal) return completion;
      if (builtInResource) {
        state.resourcePaths.set(instance, new Map(state.currentPath));
        state.resources.push({
          value: instance,
          kind: base,
          cleanup: "close",
          method: true,
        });
      }
      if (completion.value) {
        instance = completion.value;
        local.set(state.thisBinding, instance);
        if (!state.properties.has(instance)) state.properties.set(instance, new Map());
      }
      const initialized = initialize();
      return initialized.normal ? completion : initialized;
    };
    const constructor =
      fields.find((field: AnyNode) => field.kind === "constructor")?.value ??
      (["FunctionDeclaration", "FunctionExpression"].includes(target.type) ? target : undefined);
    let completion: Completion = { normal: true, abrupt: false };
    if (derived) {
      if (constructor) state.superConstructors.set(instance, initializeBase);
      else completion = initializeBase(args);
    } else completion = initialize();
    if (constructor && completion.normal)
      completion = inspect(state, constructor, args, frame.environment, frame.module, instance);
    state.superConstructors.delete(allocated);
    constructing.delete(target);
    const replacement = completion.value;
    const returnsUndefined =
      replacement == null ||
      replacement === "undefined" ||
      (replacement.type === "UnaryExpression" && replacement.operator === "void");
    const primitive =
      !returnsUndefined &&
      !replacement.regex &&
      [
        "Literal",
        "UnaryExpression",
        "TemplateLiteral",
        "BinaryExpression",
        "UpdateExpression",
      ].includes(replacement.type);
    if (derived && primitive) return { normal: false, abrupt: true };
    if (!returnsUndefined && !primitive) instance = replacement;
    return { ...completion, value: instance };
  };
  const completion = construct(target, node.arguments);
  state.returned.set(node, completion.value);
  if (completion.abrupt) {
    frame.abrupt = true;
    frame.exits.push(new Set(state.cleaned));
    if (frame.module) frame.exitedDisposers.push(...state.disposers);
  }
  return completion.normal;
}
