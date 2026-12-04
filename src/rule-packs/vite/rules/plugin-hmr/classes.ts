import { isNode, isNodeOf, type NodeOf } from "../../../../core/ast.js";
import { interpretNode } from "./control-flow.js";
import { evaluate, inspect } from "./evaluate.js";
import { walkNewPromise } from "./promises.js";
import {
  type Completion,
  type Environment,
  type EvaluationFrame,
  type InterpreterState,
  UNHANDLED,
  type Value,
} from "./state.js";
import { arrayExpression, opaque } from "./synthetic.js";
import {
  arrayElements,
  definitionKey,
  effectiveProperties,
  expand,
  identity,
  memberKeyAt,
  sameMapKey,
} from "./values.js";

type Class = NodeOf<"ClassDeclaration" | "ClassExpression">;
type Constructable = NodeOf<
  "ClassDeclaration" | "ClassExpression" | "FunctionDeclaration" | "FunctionExpression"
>;
type ClassMember = Class["body"]["body"][number];
type Keyed = Extract<ClassMember, { key: unknown }>;
type KeyedMaps = Map<Value, Map<string, Value>>;

const PRIMITIVE_TYPES = [
  "Literal",
  "UnaryExpression",
  "TemplateLiteral",
  "BinaryExpression",
  "UpdateExpression",
];
const GLOBAL_OBJECTS = ["window", "globalThis", "self"];
const BUILT_IN_RESOURCES = ["WebSocket", "EventSource"];

function isClassNode(node: Value): node is Class {
  return isNode(node) && (node.type === "ClassDeclaration" || node.type === "ClassExpression");
}

/** A class, or a plain function that is neither async nor a generator. */
function isConstructable(value: Value): value is Constructable {
  if (isClassNode(value)) return true;
  return (
    isNode(value) &&
    (value.type === "FunctionDeclaration" || value.type === "FunctionExpression") &&
    !value.async &&
    !value.generator
  );
}

/** The map `owner` has in `maps`, made empty when it has none yet. */
function mapFor(maps: KeyedMaps, owner: Value): Map<string, Value> {
  let own = maps.get(owner);
  if (!own) {
    own = new Map();
    maps.set(owner, own);
  }
  return own;
}

/** The name a class member defines, as text. A computed key must evaluate to a literal. */
function classMemberKey(state: InterpreterState, member: Keyed, environment: Environment) {
  const key = member.key;
  let name: string | number | bigint | boolean | RegExp | null | undefined;
  if (member.computed) {
    const value = identity(state, key, environment);
    name = isNodeOf(value, "Literal") ? value.value : undefined;
  } else if (key.type === "Identifier" || key.type === "PrivateIdentifier") name = key.name;
  else if (key.type === "Literal") name = key.value;
  return name === undefined ? undefined : String(name);
}

export function walkClass(state: InterpreterState, frame: EvaluationFrame, node: Class): boolean {
  const binding = node.id && state.resolve(node.id);
  if (binding) frame.environment.set(binding, node);
  mapFor(state.properties, node);
  for (const member of node.body.body) {
    if (
      member.type === "MethodDefinition" &&
      member.static &&
      (member.kind === "method" || member.kind === "get" || member.kind === "set")
    ) {
      const key = classMemberKey(state, member, frame.environment);
      if (key !== undefined) {
        if (member.kind === "get" || member.kind === "set")
          mapFor(member.kind === "get" ? state.classGetters : state.classSetters, node).set(
            key,
            member.value,
          );
        else mapFor(state.properties, node).set(key, member.value);
      }
    }
  }
  if (!interpretNode(state, frame, node.superClass)) return false;
  const superclass = identity(state, node.superClass, frame.environment);
  const inherits = (key: string) =>
    !mapFor(state.properties, node).has(key) &&
    !state.classGetters.get(node)?.has(key) &&
    !state.classSetters.get(node)?.has(key);
  for (const [key, value] of state.properties.get(superclass) ?? []) {
    if (inherits(key)) mapFor(state.properties, node).set(key, value);
  }
  for (const [key, getter] of state.classGetters.get(superclass) ?? []) {
    if (inherits(key)) mapFor(state.classGetters, node).set(key, getter);
  }
  for (const [key, setter] of state.classSetters.get(superclass) ?? []) {
    if (inherits(key)) mapFor(state.classSetters, node).set(key, setter);
  }
  const walkStatic = (
    member: NodeOf<"StaticBlock"> | NodeOf<"PropertyDefinition">,
    key?: string,
  ): boolean => {
    const hadReceiver = frame.environment.has(state.thisBinding);
    const receiver = frame.environment.get(state.thisBinding);
    frame.environment.set(state.thisBinding, node);
    try {
      if (member.type === "PropertyDefinition") {
        if (!interpretNode(state, frame, member.value)) return false;
        if (key !== undefined)
          mapFor(state.properties, node).set(key, identity(state, member.value, frame.environment));
        return true;
      }
      return interpretNode(state, frame, member);
    } finally {
      if (hadReceiver) frame.environment.set(state.thisBinding, receiver);
      else frame.environment.delete(state.thisBinding);
    }
  };
  for (const member of node.body.body) {
    if ("computed" in member && member.computed && !interpretNode(state, frame, member.key))
      return false;
    if (member.type === "PropertyDefinition" && member.static) {
      if (!walkStatic(member, classMemberKey(state, member, frame.environment))) return false;
    } else if (member.type === "StaticBlock" && !walkStatic(member)) return false;
  }
  return true;
}

export function walkObject(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"ObjectExpression">,
): boolean {
  const spreadGetters = (source: Value): boolean => {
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
      mapFor(state.properties, node).set(key, completion.value);
    }
    return true;
  };
  for (const property of node.properties) {
    if (!interpretNode(state, frame, property)) return false;
    if (property.type === "SpreadElement" && !spreadGetters(property.argument)) return false;
    if (property.type === "Property") {
      const key = definitionKey(state, property, frame.environment);
      const own = state.properties.get(node);
      if (key !== undefined && own?.has(key))
        own.set(key, identity(state, property.value, frame.environment));
    }
  }
  return true;
}

export function walkNew(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"NewExpression">,
): boolean | typeof UNHANDLED {
  if (!interpretNode(state, frame, node.callee)) return false;
  const value = identity(state, node.callee, frame.environment);
  const target = state.callbacks.get(value) ?? value;
  if (value === "Map" && !state.resolve(node.callee)) {
    if (!interpretNode(state, frame, node.arguments)) return false;
    const source = identity(state, node.arguments[0], frame.environment);
    if (!source || isNodeOf(source, "ArrayExpression")) {
      const entries: NodeOf<"ArrayExpression">[] = [];
      for (const entry of isNodeOf(source, "ArrayExpression")
        ? expand(state, arrayElements(state, source), frame.environment)
        : []) {
        const known = identity(state, entry, frame.environment);
        if (!isNodeOf(known, "ArrayExpression")) return true;
        const [key, item] = arrayElements(state, known);
        const index = entries.findIndex((existing) =>
          sameMapKey(arrayElements(state, existing)[0], identity(state, key, frame.environment)),
        );
        const updated = arrayExpression([
          identity(state, key, frame.environment),
          identity(state, item, frame.environment),
        ]);
        if (index < 0) entries.push(updated);
        else entries[index] = updated;
      }
      const collection = arrayExpression(entries);
      state.mapCollections.add(collection);
      state.returned.set(node, collection);
    }
    return true;
  }
  if (value === "Set" && !state.resolve(node.callee) && !node.arguments[0]) {
    const collection = arrayExpression([]);
    state.setCollections.add(collection);
    state.returned.set(node, collection);
    return true;
  }
  if (value === "Set" && !state.resolve(node.callee)) {
    if (!interpretNode(state, frame, node.arguments)) return false;
    const source = identity(state, node.arguments[0], frame.environment);
    if (isNodeOf(source, "ArrayExpression")) {
      const collection = arrayExpression(
        expand(state, arrayElements(state, source), frame.environment)
          .map((element) => identity(state, element, frame.environment))
          .filter(
            (element, index, elements) =>
              elements.findIndex((other) => sameMapKey(element, other)) === index,
          ),
      );
      state.setCollections.add(collection);
      state.returned.set(node, collection);
    }
    return true;
  }
  if (value === "Promise" || isGlobalPromiseMember(state, frame.environment, value)) {
    return walkNewPromise(state, frame, node);
  }
  if (isConstructable(target)) return walkNewFunction(state, frame, node, target);
  return UNHANDLED;
}

/** `window.Promise`, `globalThis.Promise` or `self.Promise`. */
function isGlobalPromiseMember(
  state: InterpreterState,
  environment: Environment,
  value: Value,
): boolean {
  if (!isNodeOf(value, "MemberExpression") || memberKeyAt(state, value) !== "Promise") return false;
  const object = identity(state, value.object, environment);
  return typeof object === "string" && GLOBAL_OBJECTS.includes(object);
}

function walkNewFunction(
  state: InterpreterState,
  frame: EvaluationFrame,
  node: NodeOf<"NewExpression">,
  target: Constructable,
): boolean | typeof UNHANDLED {
  if (!interpretNode(state, frame, node.arguments)) return false;
  const constructing = new Set<Constructable>();
  const construct = (
    constructed: Constructable,
    args: readonly Value[],
    allocated: Value = opaque(),
  ): Completion => {
    if (constructing.has(constructed)) return { normal: false, abrupt: true };
    constructing.add(constructed);
    let instance: Value = allocated;
    state.properties.set(instance, new Map());
    const local = new Map(frame.environment);
    local.set(state.thisBinding, instance);
    const fields = isClassNode(constructed) ? constructed.body.body : [];
    const initialize = (): Completion => {
      for (const field of fields) {
        if (field.type === "StaticBlock" || field.type === "TSIndexSignature" || field.static)
          continue;
        const key = classMemberKey(state, field, local);
        if (field.type === "PropertyDefinition") {
          if (field.value) {
            const completion = evaluate(state, field.value, local, frame.module);
            if (!completion.normal) return completion;
          }
          if (key !== undefined)
            mapFor(state.properties, instance).set(key, identity(state, field.value, local));
        } else {
          const kind = field.type === "MethodDefinition" ? field.kind : undefined;
          if (key !== undefined && (kind === "get" || kind === "set"))
            mapFor(kind === "get" ? state.classGetters : state.classSetters, instance).set(
              key,
              field.value,
            );
          else if (key !== undefined && kind !== "constructor")
            mapFor(state.properties, instance).set(key, field.value);
        }
      }
      return { normal: true, abrupt: false };
    };
    const superClass = isClassNode(constructed) ? constructed.superClass : undefined;
    const baseValue = identity(state, superClass, frame.environment);
    const base = state.callbacks.get(baseValue) ?? baseValue;
    const builtInResource =
      typeof base === "string" && BUILT_IN_RESOURCES.includes(base) ? base : undefined;
    const initializeBase = (baseArgs: readonly Value[]): Completion => {
      const completion = isConstructable(base)
        ? construct(base, baseArgs, instance)
        : { normal: true, abrupt: false };
      if (!completion.normal) return completion;
      if (builtInResource) {
        state.resourcePaths.set(instance, new Map(state.currentPath));
        state.resources.push({
          value: instance,
          kind: builtInResource,
          cleanup: "close",
          method: true,
        });
      }
      if (completion.value) {
        instance = completion.value;
        local.set(state.thisBinding, instance);
        mapFor(state.properties, instance);
      }
      const initialized = initialize();
      return initialized.normal ? completion : initialized;
    };
    const constructor =
      fields.find(
        (field): field is NodeOf<"MethodDefinition"> =>
          field.type === "MethodDefinition" && field.kind === "constructor",
      )?.value ?? (isClassNode(constructed) ? undefined : constructed);
    let completion: Completion = { normal: true, abrupt: false };
    if (superClass) {
      if (constructor) state.superConstructors.set(instance, initializeBase);
      else completion = initializeBase(args);
    } else completion = initialize();
    if (constructor && completion.normal)
      completion = inspect(state, constructor, args, frame.environment, frame.module, instance);
    state.superConstructors.delete(allocated);
    constructing.delete(constructed);
    const replacement = completion.value;
    const returnsUndefined =
      replacement == null ||
      replacement === "undefined" ||
      (isNodeOf(replacement, "UnaryExpression") && replacement.operator === "void");
    const primitive =
      !returnsUndefined &&
      isNode(replacement) &&
      !("regex" in replacement) &&
      PRIMITIVE_TYPES.includes(replacement.type);
    if (superClass && primitive) return { normal: false, abrupt: true };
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
