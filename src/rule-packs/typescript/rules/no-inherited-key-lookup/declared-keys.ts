import type { TSType } from "oxc-parser";
import { propertyName, type Node, type NodeOf } from "../../../../core/ast.js";
import { expression } from "../local-evidence.js";
import { globalPath, onPath, sameStableValue, stableBinding } from "./guards.js";
import { literalList } from "./keys.js";
import { aliasOf, annotatedKey, globalReference } from "./records.js";
import {
  DATE_TEXT_METHODS,
  type InheritedKeyState,
  type KeyKind,
  PROTOTYPE_NAMES,
  REF_FACTORIES,
} from "./state.js";

type MaybeNode = Node | null | undefined;

// `table[a]?.[b]` where every entry at that depth of a local object literal is a literal key
// list. An inherited key yields a function or a string, not a list of keys; the lookup that
// reads it is reported on its own.
export function tableOfKeyLists(state: InheritedKeyState, node: MaybeNode): boolean {
  let value = expression(node, true);
  let levels = 0;
  while (value?.type === "MemberExpression" && value.computed) {
    levels++;
    value = expression(value.object, true);
  }
  return levels > 0 && keyListLeaves(state, value, levels);
}

function keyListLeaves(
  state: InheritedKeyState,
  node: MaybeNode,
  levels: number,
  depth = 0,
): boolean {
  const value = expression(node, true);
  if (value?.type === "Identifier") {
    const binding = stableBinding(state, value);
    return (
      binding?.kind === "const" &&
      depth < 3 &&
      keyListLeaves(state, binding.init, levels, depth + 1)
    );
  }
  return (
    value?.type === "ObjectExpression" &&
    value.properties.length > 0 &&
    value.properties.every(
      (property) =>
        property.type === "Property" &&
        property.kind === "init" &&
        !property.method &&
        (levels === 1
          ? literalList(state, property.value)
          : keyListLeaves(state, property.value, levels - 1, depth)),
    )
  );
}

export function dateText(state: InheritedKeyState, node: Node): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = expression(node.callee);
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    DATE_TEXT_METHODS.has(callee.property.name) &&
    dateInstance(state, callee.object)
  );
}

function dateInstance(state: InheritedKeyState, node: MaybeNode, depth = 0): boolean {
  const value = expression(node, true);
  if (value?.type === "NewExpression") return globalPath(state, value.callee, "Date");
  if (depth >= 4) return false;
  const binding = stableBinding(state, value);
  return binding?.kind === "const" && dateInstance(state, binding.init, depth + 1);
}

// `Mode.Dark` where `enum Mode` in this file gives every member a literal value.
export function enumMember(state: InheritedKeyState, node: Node): boolean {
  if (node.type !== "MemberExpression" || node.computed) return false;
  const owner = expression(node.object);
  const binding = owner.type === "Identifier" ? state.evidence.binding(owner) : undefined;
  const declaration = binding?.kind === "other" ? state.evidence.parent(binding.node) : undefined;
  if (declaration?.type !== "TSEnumDeclaration") return false;
  const member = declaration.body.members.find(
    (item) =>
      (item.id.type === "Identifier"
        ? item.id.name
        : item.id.type === "Literal"
          ? item.id.value
          : undefined) === node.property.name,
  );
  const initializer = member?.initializer;
  return (
    !!member &&
    (!initializer ||
      (initializer.type === "Literal" &&
        (typeof initializer.value === "number" ||
          (typeof initializer.value === "string" && !PROTOTYPE_NAMES.includes(initializer.value)))))
  );
}

// `table[Keys.STAR_6]` where the table literal itself defines `[Keys.STAR_6]`.
export function definedKey(state: InheritedKeyState, record: Node, key: Node): boolean {
  if (key.type !== "MemberExpression" || key.computed) return false;
  const owner = expression(key.object);
  if (owner.type !== "Identifier" || state.evidence.binding(owner)?.kind !== "other") return false;
  const binding = stableBinding(state, aliasOf(state, record));
  const init = binding?.kind === "const" ? expression(binding.init, true) : undefined;
  return (
    init?.type === "ObjectExpression" &&
    init.properties.some(
      (property) =>
        property.type === "Property" &&
        property.computed &&
        sameStableValue(state, property.key, key),
    )
  );
}

// `{ ... } as const satisfies Record<AppealFormError["code"], V>`: the key type the table lists.
function declaredKeyType(state: InheritedKeyState, record: Node): TSType | undefined {
  const binding = stableBinding(state, aliasOf(state, record));
  let value = binding?.kind === "const" ? binding.init : undefined;
  while (
    value?.type === "TSSatisfiesExpression" ||
    value?.type === "TSAsExpression" ||
    value?.type === "ParenthesizedExpression"
  ) {
    if (
      value.type === "TSSatisfiesExpression" &&
      value.typeAnnotation.type === "TSTypeReference" &&
      globalReference(state, value.typeAnnotation, ["Record"])
    )
      return value.typeAnnotation.typeArguments?.params[0];
    value = value.expression;
  }
}

// `error.code` after `error instanceof AppealFormError`, read from a table whose keys are
// declared as `AppealFormError["code"]`. TypeScript checks that the table lists that type.
export function keyOfDeclaredType(state: InheritedKeyState, record: Node, key: Node): boolean {
  if (key.type !== "MemberExpression" || key.computed) return false;
  const type = declaredKeyType(state, record);
  if (
    type?.type !== "TSIndexedAccessType" ||
    type.objectType.type !== "TSTypeReference" ||
    type.objectType.typeName.type !== "Identifier" ||
    type.indexType.type !== "TSLiteralType" ||
    type.indexType.literal.type !== "Literal" ||
    type.indexType.literal.value !== key.property.name
  )
    return false;
  const className = type.objectType.typeName.name;
  const subject = expression(key.object);
  const binding = stableBinding(state, subject);
  if (!binding) return false;
  const annotation = binding.annotation;
  if (
    annotation?.type === "TSTypeReference" &&
    annotation.typeName.type === "Identifier" &&
    annotation.typeName.name === className
  )
    return true;
  return onPath(state, key, (test, truth) => {
    const check = expression(test, true);
    if (
      !truth ||
      check.type !== "BinaryExpression" ||
      check.operator !== "instanceof" ||
      !sameStableValue(state, check.left, subject)
    )
      return false;
    const right = expression(check.right);
    return right.type === "Identifier" && right.name === className;
  });
}

function factoryCall(
  state: InheritedKeyState,
  node: MaybeNode,
  names: Set<string>,
): NodeOf<"CallExpression"> | undefined {
  const value = expression(node, true);
  if (value?.type !== "CallExpression") return;
  const callee = expression(value.callee);
  if (callee.type !== "Identifier" || !names.has(callee.name)) return;
  const binding = state.evidence.binding(callee);
  return !binding || binding.kind === "other" ? value : undefined;
}

// `language.value` where `language = ref<keyof typeof languages>(...)`.
export function refValueKey(state: InheritedKeyState, node: Node): KeyKind | undefined {
  if (node.type !== "MemberExpression" || node.computed || node.property.name !== "value") return;
  const binding = stableBinding(state, node.object);
  if (binding?.kind !== "const") return;
  const call = factoryCall(state, binding.init, REF_FACTORIES);
  const type = call?.typeArguments?.params[0];
  return type ? annotatedKey(state, type) : undefined;
}

// `locale.value` from `useI18n()`: Nuxt i18n only switches to a configured locale code.
export function i18nLocale(state: InheritedKeyState, node: Node): boolean {
  if (node.type !== "MemberExpression" || node.computed || node.property.name !== "value")
    return false;
  const locale = expression(node.object);
  if (locale.type === "MemberExpression" && !locale.computed) {
    const source = stableBinding(state, locale.object);
    return (
      locale.property.name === "locale" &&
      source?.kind === "const" &&
      !!factoryCall(state, source.init, new Set(["useI18n"]))
    );
  }
  const binding = stableBinding(state, locale);
  const property = binding?.kind === "const" ? state.evidence.parent(binding.node) : undefined;
  const pattern = property?.type === "Property" ? state.evidence.parent(property) : undefined;
  const declarator = pattern?.type === "ObjectPattern" ? state.evidence.parent(pattern) : undefined;
  return (
    property?.type === "Property" &&
    !property.computed &&
    propertyName(property) === "locale" &&
    declarator?.type === "VariableDeclarator" &&
    declarator.id === pattern &&
    !!factoryCall(state, declarator.init, new Set(["useI18n"]))
  );
}
