import { parseScript } from "../../../../core/internal/script.js";
import type { AnyNode } from "../../../../core/rule-authoring.js";
import { unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";
import {
  readStoreId,
  type LocatedStore,
  type StoreDefinition,
  type StoreModule,
} from "../shared.js";
import { moduleFile } from "./files.js";
import type { ResolverState } from "./state.js";

export function program<S extends StoreDefinition>(state: ResolverState<S>, file: string) {
  if (!state.programs.has(file)) {
    const text = state.ctx.fs.readText(file);
    state.programs.set(file, text && !file.endsWith(".vue") ? parseScript(file, text) : undefined);
  }
  return state.programs.get(file);
}

function declarationStore<S extends StoreDefinition>(
  state: ResolverState<S>,
  file: string,
  declaration: StoreModule["program"],
  name: string,
) {
  const binding = declaration?.declarations?.find(
    (entry: StoreModule["program"]) => entry.id?.type === "Identifier" && entry.id.name === name,
  )?.id;
  return (
    binding &&
    state.byFile.get(file)?.find((candidate) => candidate.store.binding?.start === binding.start)
  );
}

function localExport<S extends StoreDefinition>(
  state: ResolverState<S>,

  file: string,
  body: AnyNode[],
  local: string,
  seen: Set<string>,
  immutable = false,
) {
  for (const statement of body) {
    const declaration = statement.declaration ?? statement;
    if (!immutable || declaration.kind === "const") {
      const store = declarationStore(state, file, declaration, local);
      if (store) return store;
    }
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const imported = statement.specifiers.find((entry: AnyNode) => entry.local.name === local);
    const name =
      imported?.type === "ImportDefaultSpecifier"
        ? "default"
        : imported?.type === "ImportSpecifier" && imported.importKind !== "type"
          ? exportName(imported.imported)
          : undefined;
    if (!name) continue;
    const target = moduleFile(state, file, statement.source.value);
    return (target && exported(state, target, name, seen)) || null;
  }
  return null;
}

// `null` means the export might exist but cannot be proven to be a store; `undefined` means absent.
export function exported<S extends StoreDefinition>(
  state: ResolverState<S>,

  file: string,
  name: string,
  seen = new Set<string>(),
): LocatedStore<S> | null | undefined {
  const key = `${file}\0${name}`;
  if (seen.has(key)) return undefined;
  const body = program(state, file)?.body;
  if (!body) return null;
  const path = new Set(seen).add(key);
  for (const statement of body) {
    if (name === "default" && statement.type === "ExportDefaultDeclaration") {
      const declaration = unwrapExpression(statement.declaration, TYPE_AND_PARENS);
      if (declaration?.type === "Identifier")
        return localExport(state, file, body, declaration.name, path, true);
      const id = declaration?.type === "CallExpression" ? readStoreId(declaration) : undefined;
      return (
        (id && state.byFile.get(file)?.find((entry) => entry.store.idStart === id.idStart)) || null
      );
    }
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    const declaration = statement.declaration;
    if (declaration?.id?.name === name) return null;
    if (declaration?.type === "VariableDeclaration") {
      const store = declarationStore(state, file, declaration, name);
      if (store) return store;
      if (
        declaration.declarations.some((entry: StoreModule["program"]) => bindsName(entry.id, name))
      )
        return null;
    }
    for (const item of statement.specifiers ?? []) {
      if (item.exportKind === "type" || exportName(item.exported) !== name) continue;
      const local = exportName(item.local);
      if (!local) return null;
      if (statement.source) {
        const target = moduleFile(state, file, statement.source.value);
        return (target && exported(state, target, local, path)) || null;
      }
      return localExport(state, file, body, local, path);
    }
  }
  if (name === "default") return undefined;
  let match: LocatedStore<S> | undefined;
  for (const statement of body) {
    if (statement.type !== "ExportAllDeclaration" || statement.exportKind === "type") continue;
    if (statement.exported) {
      if (exportName(statement.exported) === name) return null;
      continue;
    }
    const target = moduleFile(state, file, statement.source.value);
    if (!target) return null;
    const store = exported(state, target, name, path);
    if (store === null || (store && match && match !== store)) return null;
    match ??= store;
  }
  return match;
}

function exportName(node: StoreModule["program"]): string {
  return node?.name ?? node?.value;
}

function bindsName(pattern: StoreModule["program"], name: string): boolean {
  switch (pattern?.type) {
    case "Identifier":
      return pattern.name === name;
    case "RestElement":
      return bindsName(pattern.argument, name);
    case "AssignmentPattern":
      return bindsName(pattern.left, name);
    case "ArrayPattern":
      return pattern.elements.some((element: StoreModule["program"]) => bindsName(element, name));
    case "ObjectPattern":
      return pattern.properties.some((property: StoreModule["program"]) =>
        bindsName(property.value ?? property.argument, name),
      );
    default:
      return false;
  }
}
