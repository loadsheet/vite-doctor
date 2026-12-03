import { type AnyNode } from "../shared.js";
import { expression } from "../local-evidence.js";
import {
  callerArguments,
  localFunction,
  nullish,
  returnedValues,
  symbolCall,
  templateCanBeInherited,
} from "./callers.js";
import {
  dateText,
  definedKey,
  enumMember,
  i18nLocale,
  keyOfDeclaredType,
  refValueKey,
  tableOfKeyLists,
} from "./declared-keys.js";
import { ownGuard, sameStableValue, stableBinding } from "./guards.js";
import { annotatedKey, sameRecord } from "./records.js";
import { regexGroupKey } from "./regex-keys.js";
import {
  ITERATION_METHODS,
  type InheritedKeyState,
  KEY_LIST_METHODS,
  type KeyKind,
  OWN_KEY_SOURCES,
  PICK_METHODS,
  PROTOTYPE_NAMES,
} from "./state.js";

function numeric(state: InheritedKeyState, node: AnyNode): boolean {
  const value = expression(node, true);
  if (value?.type === "Literal") return typeof value.value === "number";
  if (value?.type === "UpdateExpression") return true;
  if (value?.type === "UnaryExpression") return ["-", "+", "~"].includes(value.operator);
  if (value?.type === "BinaryExpression")
    return (
      ["-", "*", "/", "%", "**", "|", "&", "^", "<<", ">>", ">>>"].includes(value.operator) ||
      (value.operator === "+" && numeric(state, value.left) && numeric(state, value.right))
    );
  if (value?.type === "MemberExpression" && !value.computed)
    return value.property?.name === "length";
  if (value?.type === "Identifier") {
    const binding = state.evidence.binding(value);
    return binding?.annotation?.type === "TSNumberKeyword";
  }
  return false;
}

export function literalList(state: InheritedKeyState, node: AnyNode, depth = 0): boolean {
  const value = expression(node, true);
  if (!value || depth > 4) return false;
  if (value.type === "ArrayExpression")
    return value.elements.every((element: AnyNode) => {
      if (element?.type === "SpreadElement") return literalList(state, element.argument, depth + 1);
      return keyKind(state, element, undefined, depth + 1) === "safe";
    });
  if (value.type === "NewExpression" && value.callee?.name === "Set")
    return literalList(state, value.arguments?.[0], depth + 1);
  if (value.type === "Identifier") {
    const binding = state.evidence.binding(value);
    if (binding?.kind !== "const" || binding.written || !binding.init) return false;
    return literalList(state, binding.init, depth + 1);
  }
  return false;
}

// `{ apiKey: "API_KEY", from: "FROM" }`: an object literal whose own keys are all in the source.
export function literalKeys(state: InheritedKeyState, node: AnyNode, depth = 0): boolean {
  const value = expression(node, true);
  if (value?.type === "Identifier" && depth < 3) {
    const binding = state.evidence.binding(value);
    return (
      binding?.kind === "const" && !binding.written && literalKeys(state, binding.init, depth + 1)
    );
  }
  return (
    value?.type === "ObjectExpression" &&
    value.properties.every((property: AnyNode) => {
      if (property.type !== "Property" || property.computed) return false;
      const name = property.key?.name ?? property.key?.value;
      return typeof name === "string" && !PROTOTYPE_NAMES.includes(name);
    })
  );
}

// Where the elements of an iterated collection come from, relative to the looked-up record.
function iteratedKeys(
  state: InheritedKeyState,
  collection: AnyNode,
  record: AnyNode,
  depth: number,
): KeyKind {
  const value = expression(collection, true);
  if (!value || depth > 6) return "unknown";
  if (value.type === "Identifier") {
    const binding = state.evidence.binding(value);
    if (binding?.kind === "const" && !binding.written && binding.init)
      return iteratedKeys(state, binding.init, record, depth + 1);
    if (binding?.kind === "parameter") {
      const passed = callerArguments(state, binding);
      if (
        !passed ||
        !state.evidence.references(binding.node).every((reference) => {
          const parent = state.evidence.parent(reference);
          return parent?.type === "ForOfStatement" && parent.right === reference;
        })
      )
        return "unknown";
      return passed.arguments.every((argument) =>
        passed.rest
          ? keyKind(state, argument, undefined, depth + 1) === "safe"
          : expression(argument, true)?.type === "ArrayExpression" && literalList(state, argument),
      )
        ? "safe"
        : "unknown";
    }
  }
  if (tableOfKeyLists(state, value)) return "safe";
  if (value.type === "CallExpression") {
    const helper = localFunction(state, value.callee);
    if (helper)
      return returnedValues(helper).every(
        (result) =>
          nullish(state, result) || iteratedKeys(state, result, undefined, depth + 1) === "safe",
      )
        ? "safe"
        : "unknown";
    const callee = expression(value.callee);
    if (
      callee?.type === "MemberExpression" &&
      !callee.computed &&
      KEY_LIST_METHODS.has(callee.property?.name)
    )
      return iteratedKeys(state, callee.object, record, depth + 1);
    if (
      callee?.type === "MemberExpression" &&
      !callee.computed &&
      callee.object?.type === "Identifier" &&
      callee.object.name === "Object" &&
      OWN_KEY_SOURCES.has(callee.property?.name)
    ) {
      const source = value.arguments?.[0];
      if (record && sameRecord(state, source, record)) return "safe";
      return literalKeys(state, source) ? "safe" : "broad";
    }
  }
  return literalList(state, value, depth) ? "safe" : "unknown";
}

// The first key a for-of head or iteration callback binds: `key` or `[key]`.
function firstKey(pattern: AnyNode, name: string): boolean {
  if (pattern?.type === "Identifier") return pattern.name === name;
  if (pattern?.type === "ArrayPattern")
    return pattern.elements[0]?.type === "Identifier" && pattern.elements[0].name === name;
  return false;
}

// The collection that `list.map(fn)` or a similar method iterates with `fn`.
function iteratedBy(state: InheritedKeyState, fn: AnyNode): AnyNode {
  let value = fn;
  let call = state.evidence.parent(value);
  while (call && expression(call) === value && call !== value) {
    value = call;
    call = state.evidence.parent(call);
  }
  const callee = call?.type === "CallExpression" ? expression(call.callee) : undefined;
  if (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    ITERATION_METHODS.has(callee.property?.name) &&
    call.arguments?.[0] === value
  )
    return callee.object;
}

// `[{ name: "a" }, { name: "b" }]` or `[["a", 1], ["b", 2]]`: every element spells `field` as a
// literal.
function literalField(
  state: InheritedKeyState,
  list: AnyNode,
  field: string | number,
  depth = 0,
): boolean {
  const value = expression(list, true);
  if (value?.type === "Identifier" && depth < 3) {
    const binding = state.evidence.binding(value);
    return (
      binding?.kind === "const" &&
      !binding.written &&
      literalField(state, binding.init, field, depth + 1)
    );
  }
  return (
    value?.type === "ArrayExpression" &&
    value.elements.length > 0 &&
    value.elements.every((element: AnyNode) => {
      const item =
        typeof field === "number"
          ? element?.type === "ArrayExpression"
            ? element.elements[field]
            : undefined
          : element?.type === "ObjectExpression"
            ? element.properties.find(
                (property: AnyNode) =>
                  property.type === "Property" &&
                  !property.computed &&
                  (property.key?.name ?? property.key?.value) === field,
              )?.value
            : undefined;
      return (
        item?.type === "Literal" &&
        typeof item.value === "string" &&
        !PROTOTYPE_NAMES.includes(item.value)
      );
    })
  );
}

function boundKey(
  state: InheritedKeyState,
  binding: AnyNode,
  record: AnyNode,
  depth: number,
): KeyKind {
  const declarator = state.evidence.parent(binding.node);
  const pattern = declarator?.type === "ArrayPattern" ? declarator : binding.node;
  const holder = state.evidence.parent(pattern);
  if (holder?.type === "VariableDeclarator") {
    const declaration = state.evidence.parent(holder);
    const loop = state.evidence.parent(declaration);
    if (loop?.left !== declaration) return "unknown";
    if (loop.type === "ForOfStatement" && tupleKey(state, loop.right, pattern, binding.node))
      return "safe";
    if (firstKey(pattern, binding.node.name)) {
      if (loop.type === "ForInStatement")
        return record && sameRecord(state, loop.right, record) ? "safe" : "broad";
      if (loop.type === "ForOfStatement") return iteratedKeys(state, loop.right, record, depth);
    }
    return "unknown";
  }
  if (binding.kind !== "parameter") return "unknown";
  const fn = binding.owner;
  const collection = iteratedBy(state, fn);
  if (!collection) {
    const passed = callerArguments(state, binding);
    return passed &&
      !passed.rest &&
      passed.arguments.every(
        (argument) => keyKind(state, argument, undefined, depth + 1) === "safe",
      )
      ? "safe"
      : "unknown";
  }
  const objectPattern =
    declarator?.type === "Property" ? state.evidence.parent(declarator) : undefined;
  if (objectPattern?.type === "ObjectPattern" && fn.params?.[0] === objectPattern) {
    const field = declarator.key?.name ?? declarator.key?.value;
    return !declarator.computed && literalField(state, collection, field) ? "safe" : "unknown";
  }
  if (
    declarator?.type === "ArrayPattern" &&
    fn.params?.[0] === declarator &&
    tupleKey(state, collection, declarator, binding.node)
  )
    return "safe";
  if (!firstKey(fn.params?.[0], binding.node.name)) return "unknown";
  return iteratedKeys(state, collection, record, depth);
}

function tupleKey(
  state: InheritedKeyState,
  list: AnyNode,
  pattern: AnyNode,
  name: AnyNode,
): boolean {
  if (pattern?.type !== "ArrayPattern") return false;
  const index = pattern.elements.indexOf(name);
  return index >= 0 && literalField(state, list, index);
}

export function keyKind(
  state: InheritedKeyState,
  node: AnyNode,
  record: AnyNode,
  depth = 0,
): KeyKind {
  const value = expression(node);
  if (!value || depth > 6) return "unknown";
  if (value.type === "TSAsExpression" || value.type === "TSTypeAssertion")
    return keyKind(state, value.expression, record, depth + 1);
  if (value.type === "Literal" || value.type === "PrivateIdentifier") return "safe";
  if (value.type === "TemplateLiteral") return templateCanBeInherited(value) ? "broad" : "safe";
  if (symbolCall(state, value)) return "safe";
  if (numeric(state, value)) return "safe";
  if (regexGroupKey(state, value)) return "safe";
  if (dateText(state, value) || enumMember(state, value) || i18nLocale(state, value)) return "safe";
  if (record && (definedKey(state, record, value) || keyOfDeclaredType(state, record, value)))
    return "safe";
  const typed = refValueKey(state, value);
  if (typed) return typed;
  const picked = pickedKey(state, value, record, depth);
  if (picked) return picked;
  if (value.type !== "Identifier") return "unknown";
  const binding = state.evidence.binding(value);
  if (!binding || binding.kind === "ambiguous") return "unknown";
  // Imports and declarations are named constants, such as an env variable name or a symbol.
  if (binding.kind === "other") return "safe";
  const annotation = binding.annotation;
  if (annotation) {
    // A `string` annotation is an upper bound; the values that reach a parameter can be narrower.
    const declared = annotatedKey(state, annotation);
    if (declared === "safe" || binding.kind !== "parameter") return declared;
    return boundKey(state, binding, record, depth) === "safe" ? "safe" : declared;
  }
  if (
    (binding.kind === "const" || (binding.kind === "let" && !binding.written)) &&
    binding.init &&
    binding.node.start < value.start
  )
    return keyKind(state, binding.init, record, depth + 1);
  return boundKey(state, binding, record, depth);
}

// `keys[0]`, `keys.at(-1)` or `keys.find(...)`: one element of a key list.
function pickedKey(
  state: InheritedKeyState,
  node: AnyNode,
  record: AnyNode,
  depth: number,
): KeyKind | undefined {
  let list: AnyNode;
  if (node.type === "MemberExpression" && node.computed && numeric(state, node.property)) {
    list = node.object;
  } else if (node.type === "CallExpression") {
    const callee = expression(node.callee);
    if (callee?.type !== "MemberExpression" || callee.computed) return;
    if (!PICK_METHODS.has(callee.property?.name)) return;
    list = callee.object;
  } else return;
  return iteratedKeys(state, list, record, depth + 1);
}

function stableFindRecord(state: InheritedKeyState, node: AnyNode): boolean {
  const record = expression(node, true);
  if (record?.type === "Identifier") return !!stableBinding(state, record);
  if (record?.type !== "MemberExpression" || record.computed || record.optional) return false;
  const binding = stableBinding(state, record.object);
  if (binding?.kind !== "const" || binding.owner.type === "Program") return false;
  const init = expression(binding.init, true);
  if (init?.type !== "ObjectExpression") return false;
  const name = record.property.name;
  if (name === "__proto__") return false;
  if (
    init.properties.some((property: AnyNode) => property.type !== "Property" || property.computed)
  )
    return false;
  const properties = init.properties.filter(
    (property: AnyNode) => (property.key.name ?? property.key.value) === name,
  );
  if (properties.length !== 1 || properties[0].kind !== "init" || properties[0].method)
    return false;
  return state.evidence.references(binding.node).every((reference) => {
    const member = state.evidence.parent(reference);
    if (
      member?.type !== "MemberExpression" ||
      member.object !== reference ||
      member.computed ||
      member.optional ||
      member.property.name !== name
    )
      return false;
    const use = state.evidence.parent(member);
    return (
      (use?.type === "MemberExpression" && use.object === member) ||
      (use?.type === "BinaryExpression" && use.operator === "in" && use.right === member) ||
      ownGuard(state, use)?.record === member
    );
  });
}

export function findGuards(state: InheritedKeyState, node: AnyNode, record: AnyNode): boolean {
  const pick = expression(node, true);
  if (pick?.type !== "CallExpression") return false;
  const callee = expression(pick.callee, true);
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    ["find", "findLast"].includes(callee.property?.name) &&
    state.evidence.isArray(callee.object) &&
    callbackGuards(state, expression(pick.arguments[0]), record, pick) &&
    stableFindRecord(state, record)
  );
}

// `candidates.find((candidate) => Object.hasOwn(record, candidate))`
function callbackGuards(
  state: InheritedKeyState,
  callback: AnyNode,
  record: AnyNode,
  pick: AnyNode,
): boolean {
  if (
    !["ArrowFunctionExpression", "FunctionExpression"].includes(callback?.type) ||
    callback.async ||
    callback.generator
  )
    return false;
  const parameter = callback.params?.[0];
  if (parameter?.type !== "Identifier") return false;
  const body = callback.body;
  const result =
    body.type === "BlockStatement" &&
    body.body.length === 1 &&
    body.body[0].type === "ReturnStatement"
      ? body.body[0].argument
      : body;
  const guard = ownGuard(state, expression(result));
  return (
    !!guard &&
    state.evidence.owner(record) === state.evidence.owner(pick) &&
    sameStableValue(state, guard.record, record) &&
    sameStableValue(state, guard.key, parameter)
  );
}
