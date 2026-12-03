import type { Program, VariableDeclaration } from "oxc-parser";
import { parseScriptResult } from "../../../../core/internal/script.js";
import { patternNames, unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";
import {
  moduleExportName,
  readStoreId,
  type LocatedStore,
  type StoreDefinition,
} from "../shared.js";
import { moduleFile } from "./files.js";
import type { ResolverState } from "./state.js";

export function program<S extends StoreDefinition>(
  state: ResolverState<S>,
  file: string,
): Program | null | undefined {
  if (!state.programs.has(file)) {
    const text = state.ctx.fs.readText(file);
    const parsed = text && !file.endsWith(".vue") ? parseScriptResult(file, text).ast : undefined;
    state.programs.set(file, parsed);
  }
  return state.programs.get(file);
}

function declarationStore<S extends StoreDefinition>(
  state: ResolverState<S>,
  file: string,
  declaration: VariableDeclaration,
  name: string,
) {
  const binding = declaration.declarations.find(
    (entry) => entry.id.type === "Identifier" && entry.id.name === name,
  )?.id;
  return (
    binding &&
    state.byFile.get(file)?.find((candidate) => candidate.store.binding?.start === binding.start)
  );
}

function localExport<S extends StoreDefinition>(
  state: ResolverState<S>,
  file: string,
  body: Program["body"],
  local: string,
  seen: Set<string>,
  immutable = false,
) {
  for (const statement of body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (
      declaration?.type === "VariableDeclaration" &&
      (!immutable || declaration.kind === "const")
    ) {
      const store = declarationStore(state, file, declaration, local);
      if (store) return store;
    }
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const imported = statement.specifiers.find((entry) => entry.local.name === local);
    const name =
      imported?.type === "ImportDefaultSpecifier"
        ? "default"
        : imported?.type === "ImportSpecifier" && imported.importKind !== "type"
          ? moduleExportName(imported.imported)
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
      if (declaration.type === "Identifier")
        return localExport(state, file, body, declaration.name, path, true);
      const id = declaration.type === "CallExpression" ? readStoreId(declaration) : undefined;
      return (
        (id && state.byFile.get(file)?.find((entry) => entry.store.idStart === id.idStart)) || null
      );
    }
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    const declaration = statement.declaration;
    if (
      declaration &&
      "id" in declaration &&
      declaration.id?.type === "Identifier" &&
      declaration.id.name === name
    )
      return null;
    if (declaration?.type === "VariableDeclaration") {
      const store = declarationStore(state, file, declaration, name);
      if (store) return store;
      if (declaration.declarations.some((entry) => patternNames(entry.id).includes(name)))
        return null;
    }
    for (const item of statement.specifiers) {
      if (item.exportKind === "type" || moduleExportName(item.exported) !== name) continue;
      const local = moduleExportName(item.local);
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
      if (moduleExportName(statement.exported) === name) return null;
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
