import { propertyName, type Node, type NodeOf } from "../../../../core/ast.js";
import { expression } from "../local-evidence.js";
import { stableBinding } from "./guards.js";
import { literalKeys } from "./keys.js";
import { type InheritedKeyState, type KeyKind, PROTOTYPE_NAMES, type RecordKind } from "./state.js";

export function globalReference(
  state: InheritedKeyState,
  node: Node | null | undefined,
  names: string[],
): string | undefined {
  if (node?.type !== "TSTypeReference" || node.typeName.type !== "Identifier") return;
  const name = node.typeName.name;
  return names.includes(name) && state.evidence.globalType(node, name) ? name : undefined;
}

function localType(
  state: InheritedKeyState,
  node: Node | null | undefined,
): NodeOf<"TSTypeAliasDeclaration" | "TSInterfaceDeclaration"> | undefined {
  if (node?.type !== "TSTypeReference" || node.typeName.type !== "Identifier") return;
  const found = state.types.get(node.typeName.name);
  const declaration = found?.length === 1 ? found[0] : undefined;
  if (declaration?.typeParameters?.params.length) return;
  return declaration;
}

export function annotatedKey(
  state: InheritedKeyState,
  node: Node | null | undefined,
  depth = 0,
): KeyKind {
  if (!node || depth > 8) return "unknown";
  if (
    ["TSStringKeyword", "TSAnyKeyword", "TSUnknownKeyword"].includes(node.type) ||
    globalReference(state, node, ["PropertyKey"])
  )
    return "broad";
  if (
    [
      "TSNumberKeyword",
      "TSSymbolKeyword",
      "TSBigIntKeyword",
      "TSBooleanKeyword",
      "TSNullKeyword",
      "TSUndefinedKeyword",
      "TSNeverKeyword",
    ].includes(node.type)
  )
    return "safe";
  if (node.type === "TSLiteralType")
    return node.literal.type === "Literal" &&
      typeof node.literal.value === "string" &&
      PROTOTYPE_NAMES.includes(node.literal.value)
      ? "broad"
      : "safe";
  if (
    node.type === "TSParenthesizedType" ||
    (node.type === "TSTypeOperator" && node.operator === "unique")
  )
    return annotatedKey(state, node.typeAnnotation, depth + 1);
  if (node.type === "TSUnionType") {
    const parts = node.types.map((part) => annotatedKey(state, part, depth + 1));
    return parts.includes("broad")
      ? "broad"
      : parts.every((part) => part === "safe")
        ? "safe"
        : "unknown";
  }
  if (
    node.type === "TSTypeOperator" &&
    node.operator === "keyof" &&
    node.typeAnnotation.type === "TSTypeQuery"
  ) {
    const binding = stableBinding(state, node.typeAnnotation.exprName);
    if (isRecordType(state, binding?.annotation, depth + 1)) return "broad";
    if (binding?.kind === "const" && !binding.annotation && literalKeys(state, binding.init))
      return "safe";
  }
  const declaration = localType(state, node);
  return declaration?.type === "TSTypeAliasDeclaration"
    ? annotatedKey(state, declaration.typeAnnotation, depth + 1)
    : "unknown";
}

function stringKeyType(
  state: InheritedKeyState,
  node: Node | null | undefined,
  depth = 0,
): boolean {
  if (!node || depth > 8) return false;
  if (node.type === "TSStringKeyword" || globalReference(state, node, ["PropertyKey"])) return true;
  if (node.type === "TSUnionType")
    return node.types.some((part) => stringKeyType(state, part, depth + 1));
  if (node.type === "TSParenthesizedType")
    return stringKeyType(state, node.typeAnnotation, depth + 1);
  const declaration = localType(state, node);
  return (
    declaration?.type === "TSTypeAliasDeclaration" &&
    stringKeyType(state, declaration.typeAnnotation, depth + 1)
  );
}

function hasStringIndex(state: InheritedKeyState, members: Node[] | undefined): boolean {
  return !!members?.some(
    (member) =>
      member.type === "TSIndexSignature" &&
      stringKeyType(state, member.parameters[0]?.typeAnnotation.typeAnnotation),
  );
}

function isRecordType(state: InheritedKeyState, node: Node | null | undefined, depth = 0): boolean {
  if (!node || depth > 8) return false;
  if (node.type === "TSParenthesizedType")
    return isRecordType(state, node.typeAnnotation, depth + 1);
  if (node.type === "TSObjectKeyword") return true;
  if (node.type === "TSTypeLiteral") return hasStringIndex(state, node.members);
  if (node.type === "TSUnionType") {
    const parts = node.types.filter(
      (part) => !["TSNullKeyword", "TSUndefinedKeyword"].includes(part.type),
    );
    return parts.length > 0 && parts.every((part) => isRecordType(state, part, depth + 1));
  }
  if (node.type === "TSTypeReference" && globalReference(state, node, ["Record"])) {
    const [key] = node.typeArguments?.params ?? [];
    return stringKeyType(state, key);
  }
  if (
    node.type === "TSTypeReference" &&
    globalReference(state, node, ["Readonly", "Partial", "Required", "NonNullable"])
  )
    return isRecordType(state, node.typeArguments?.params[0], depth + 1);
  const declaration = localType(state, node);
  if (declaration?.type === "TSTypeAliasDeclaration")
    return isRecordType(state, declaration.typeAnnotation, depth + 1);
  if (declaration?.type === "TSInterfaceDeclaration")
    return hasStringIndex(state, declaration.body.body);
  return false;
}

function typeMembers(
  state: InheritedKeyState,
  node: Node | null | undefined,
  depth = 0,
): Node[] | undefined {
  if (!node || depth > 8) return;
  if (node.type === "TSParenthesizedType")
    return typeMembers(state, node.typeAnnotation, depth + 1);
  if (node.type === "TSTypeLiteral") return node.members;
  const declaration = localType(state, node);
  if (declaration?.type === "TSTypeAliasDeclaration")
    return typeMembers(state, declaration.typeAnnotation, depth + 1);
  if (declaration?.type === "TSInterfaceDeclaration") return declaration.body.body;
}

function nullPrototype(state: InheritedKeyState, node: Node | null | undefined): boolean {
  const value = expression(node, true);
  if (value?.type === "ObjectExpression")
    return value.properties.some(
      (property) =>
        property.type === "Property" &&
        !property.computed &&
        !property.shorthand &&
        propertyName(property) === "__proto__" &&
        property.value.type === "Literal" &&
        property.value.value === null,
    );
  if (value?.type !== "CallExpression") return false;
  const callee = expression(value.callee);
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Object" &&
    !state.evidence.binding(callee.object) &&
    ((callee.property.name === "create" &&
      value.arguments[0]?.type === "Literal" &&
      value.arguments[0].value === null) ||
      (callee.property.name === "assign" && nullPrototype(state, value.arguments[0])))
  );
}

export function recordKind(
  state: InheritedKeyState,
  node: Node | null | undefined,
  kind: "in" | "read",
): RecordKind | undefined {
  const value = expression(node);
  // `(value as Record<string, unknown>)[key]` is how a property reader reads any member of an
  // unknown value, inherited methods included, so only a membership test is reported there.
  if (value?.type === "TSAsExpression" || value?.type === "TSTypeAssertion")
    return kind === "in" && isRecordType(state, value.typeAnnotation) ? "record" : undefined;
  if (value?.type === "Identifier") {
    const binding = state.evidence.binding(value);
    if (!binding || binding.kind === "ambiguous" || binding.kind === "other") return;
    const init = binding.kind === "parameter" ? undefined : expression(binding.init);
    if (stableBinding(state, value) && (nullPrototype(state, init) || moduleLoad(init))) return;
    if (binding.annotation) {
      if (!isRecordType(state, binding.annotation)) return;
      return init?.type === "ObjectExpression" ? "literal" : "record";
    }
    if (!init) return;
    return initializerKind(state, init);
  }
  if (
    value?.type === "MemberExpression" &&
    !value.computed &&
    value.property.type === "Identifier"
  ) {
    const owner = expression(value.object);
    if (owner.type !== "Identifier") return;
    const binding = state.evidence.binding(owner);
    if (!binding?.annotation || binding.kind === "ambiguous") return;
    const name = value.property.name;
    const member = typeMembers(state, binding.annotation)?.find(
      (item): item is NodeOf<"TSPropertySignature"> =>
        item.type === "TSPropertySignature" && !item.computed && propertyName(item) === name,
    );
    return isRecordType(state, member?.typeAnnotation?.typeAnnotation) ? "record" : undefined;
  }
}

function initializerKind(
  state: InheritedKeyState,
  node: Node | null | undefined,
): RecordKind | undefined {
  const value = expression(node);
  if (value?.type === "ObjectExpression") return "literal";
  if (value?.type === "CallExpression" && value.callee.type === "Identifier") {
    const binding = state.evidence.binding(value.callee);
    const declaration = binding && state.evidence.parent(binding.node);
    if (binding && declaration?.type === "FunctionDeclaration" && declaration.id === binding.node)
      return isRecordType(state, declaration.returnType?.typeAnnotation) ? "record" : undefined;
  }
  if (value?.type === "TSAsExpression" || value?.type === "TSTypeAssertion") {
    const annotation = value.typeAnnotation;
    if (
      annotation.type === "TSTypeReference" &&
      annotation.typeName.type === "Identifier" &&
      annotation.typeName.name === "const"
    )
      return initializerKind(state, value.expression);
    return isRecordType(state, annotation) ? "record" : undefined;
  }
}

// A module namespace has a null prototype.
function moduleLoad(node: Node | null | undefined): boolean {
  const value = expression(node, true);
  return (
    value?.type === "AwaitExpression" &&
    expression(value.argument, true).type === "ImportExpression"
  );
}

export function describe(node: Node | null | undefined): string | undefined {
  const value = expression(node, true);
  if (value?.type === "Identifier") return value.name;
  if (value?.type === "ThisExpression") return "this";
  if (value?.type === "Literal" && typeof value.value === "string")
    return JSON.stringify(value.value);
  if (value?.type === "MemberExpression") {
    const object = describe(value.object);
    if (!object) return;
    if (!value.computed) return `${object}.${value.property.name}`;
    const property = describe(value.property);
    return property ? `${object}[${property}]` : undefined;
  }
}

// `const source = value as Record<string, unknown>` reads the same object as `value`.
export function aliasOf(
  state: InheritedKeyState,
  node: Node | null | undefined,
): Node | null | undefined {
  let value = expression(node, true);
  for (let depth = 0; depth < 4 && value?.type === "Identifier"; depth++) {
    const binding = state.evidence.binding(value);
    const init = binding?.kind === "const" ? expression(binding.init, true) : undefined;
    if (!init || !["Identifier", "MemberExpression"].includes(init.type)) break;
    value = init;
  }
  return value;
}

export function sameRecord(
  state: InheritedKeyState,
  node: Node | null | undefined,
  record: Node | null | undefined,
): boolean {
  const left = describe(node);
  if (left !== undefined && left === describe(record)) return true;
  const alias = describe(aliasOf(state, node));
  return alias !== undefined && alias === describe(aliasOf(state, record));
}
