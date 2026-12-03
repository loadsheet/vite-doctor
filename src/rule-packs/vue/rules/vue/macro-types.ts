import type { AnyNode } from "../../../../core/rule-authoring.js";

export function typeMembers(
  type: AnyNode,
  types: Map<string, AnyNode[]>,
  seen: Set<string>,
): AnyNode[] | undefined {
  if (type?.type === "TSTypeLiteral") return type.members ?? [];
  if (type?.type === "TSIntersectionType") {
    const members: AnyNode[] = [];
    for (const part of type.types ?? []) {
      const partMembers = typeMembers(part, types, seen);
      if (!partMembers) return undefined;
      members.push(...partMembers);
    }
    return members;
  }
  if (type?.type !== "TSTypeReference" || type.typeName?.type !== "Identifier") return undefined;
  if (type.typeArguments ?? type.typeParameters) return undefined;
  const name = type.typeName.name as string;
  const declarations = types.get(name);
  if (!declarations || seen.has(name)) return undefined;
  seen.add(name);
  const members: AnyNode[] = [];
  // Interfaces with the same name merge, so every declaration contributes members.
  for (const declaration of declarations) {
    if (declaration.typeParameters) return undefined;
    if (declaration.type === "TSTypeAliasDeclaration") {
      const aliased = typeMembers(declaration.typeAnnotation, types, seen);
      if (!aliased) return undefined;
      members.push(...aliased);
      continue;
    }
    members.push(...(declaration.body?.body ?? []));
    for (const heritage of declaration.extends ?? []) {
      const parent = typeMembers(
        {
          type: "TSTypeReference",
          typeName: heritage.expression,
          typeArguments: heritage.typeArguments,
        },
        types,
        seen,
      );
      if (!parent) return undefined;
      members.push(...parent);
    }
  }
  return members;
}

/** Top-level interfaces and type aliases from both script blocks, or `undefined` when a name is declared ambiguously. */
export function localTypes(statements: AnyNode[]): Map<string, AnyNode[]> | undefined {
  const types = new Map<string, AnyNode[]>();
  for (const statement of statements) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (
      !declaration?.id?.name ||
      (declaration.type !== "TSInterfaceDeclaration" &&
        declaration.type !== "TSTypeAliasDeclaration")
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

export function literalStrings(type: AnyNode): string[] | undefined {
  if (type?.type === "TSLiteralType") {
    const value = type.literal?.value;
    return typeof value === "string" ? [value] : undefined;
  }
  if (type?.type !== "TSUnionType") return undefined;
  const values: string[] = [];
  for (const part of type.types ?? []) {
    const literal = literalStrings(part);
    if (!literal) return undefined;
    values.push(...literal);
  }
  return values;
}

export function propertyKey(property: AnyNode): string | undefined {
  if (!property || property.computed) return undefined;
  if (property.type !== "Property" && !property.type?.startsWith("TS")) return undefined;
  const key = property.key;
  if (key?.type === "Identifier") return key.name;
  if (key?.type === "Literal" && typeof key.value === "string") return key.value;
  return undefined;
}
