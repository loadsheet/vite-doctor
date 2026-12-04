import type { TSSignature } from "oxc-parser";
import { propertyName, type Node, type NodeOf } from "../../../../core/ast.js";
import { declarationOf } from "./list-item-state/nodes.js";

type TypeDeclaration = NodeOf<"TSInterfaceDeclaration" | "TSTypeAliasDeclaration">;
export type LocalTypes = Map<string, TypeDeclaration[]>;

export function typeMembers(
  type: Node | null | undefined,
  types: LocalTypes,
  seen: Set<string>,
): TSSignature[] | undefined {
  if (type?.type === "TSTypeLiteral") return type.members;
  if (type?.type === "TSIntersectionType") {
    const members: TSSignature[] = [];
    for (const part of type.types) {
      const partMembers = typeMembers(part, types, seen);
      if (!partMembers) return undefined;
      members.push(...partMembers);
    }
    return members;
  }
  if (type?.type !== "TSTypeReference" || type.typeName.type !== "Identifier") return undefined;
  if (type.typeArguments) return undefined;
  return declaredMembers(type.typeName.name, types, seen);
}

function declaredMembers(
  name: string,
  types: LocalTypes,
  seen: Set<string>,
): TSSignature[] | undefined {
  const declarations = types.get(name);
  if (!declarations || seen.has(name)) return undefined;
  seen.add(name);
  const members: TSSignature[] = [];
  // Interfaces with the same name merge, so every declaration contributes members.
  for (const declaration of declarations) {
    if (declaration.typeParameters) return undefined;
    if (declaration.type === "TSTypeAliasDeclaration") {
      const aliased = typeMembers(declaration.typeAnnotation, types, seen);
      if (!aliased) return undefined;
      members.push(...aliased);
      continue;
    }
    members.push(...declaration.body.body);
    for (const heritage of declaration.extends) {
      const parent =
        heritage.expression.type === "Identifier" && !heritage.typeArguments
          ? declaredMembers(heritage.expression.name, types, seen)
          : undefined;
      if (!parent) return undefined;
      members.push(...parent);
    }
  }
  return members;
}

/** Top-level interfaces and type aliases from both script blocks, or `undefined` when a name is declared ambiguously. */
export function localTypes(statements: readonly Node[]): LocalTypes | undefined {
  const types: LocalTypes = new Map();
  for (const statement of statements) {
    const declaration = declarationOf(statement);
    if (
      declaration?.type !== "TSInterfaceDeclaration" &&
      declaration?.type !== "TSTypeAliasDeclaration"
    )
      continue;
    const existing = types.get(declaration.id.name);
    if (!existing) {
      types.set(declaration.id.name, [declaration]);
      continue;
    }
    // Only interfaces merge; any other repeat is a TypeScript error Doctor does not resolve.
    if (
      declaration.type !== "TSInterfaceDeclaration" ||
      existing.some((other) => other.type !== "TSInterfaceDeclaration")
    )
      return undefined;
    existing.push(declaration);
  }
  return types;
}

export function literalStrings(type: Node | null | undefined): string[] | undefined {
  if (type?.type === "TSLiteralType") {
    const { literal } = type;
    return literal.type === "Literal" && typeof literal.value === "string"
      ? [literal.value]
      : undefined;
  }
  if (type?.type !== "TSUnionType") return undefined;
  const values: string[] = [];
  for (const part of type.types) {
    const literal = literalStrings(part);
    if (!literal) return undefined;
    values.push(...literal);
  }
  return values;
}

/**
 * The static name of an object property or a type member. Kept apart from core `propertyName`,
 * which also names class members and computed string keys such as `{ ["a"]: 1 }`.
 */
export function propertyKey(property: Node | null | undefined): string | undefined {
  if (!property || (property.type !== "Property" && !property.type.startsWith("TS")))
    return undefined;
  return "computed" in property && property.computed ? undefined : propertyName(property);
}
