import { dirname, isAbsolute, resolve } from "pathe";
import type { AutoImportEntry, RuleContext } from "../../../../core/index.js";
import { hostImportResolvers } from "../../../../core/internal/host-imports.js";
import {
  nuxtForFile,
  nuxtForPackage,
  nuxtValueImport,
  packageRoot,
  type LocatedStore,
  type SetupStoreUseTarget,
  type StoreDefinition,
} from "../shared.js";
import { importResolutionEvidence, type EnvironmentResolution } from "./environment.js";
import { exported, program } from "./exports.js";
import { isRelativeImport, moduleFile, ordersFor } from "./files.js";
import type { NamesByStore, Registrations, ResolverState } from "./state.js";

export { importResolutionEvidence, type EnvironmentResolution } from "./environment.js";

/**
 * Resolves a `useXStore` reference in `file` to the store it calls: through imports, re-exports,
 * and Nuxt's auto-import registrations, or, with no import and no authoritative registrations, to
 * the only store exported under that name (`byName`), as `@pinia/nuxt` and `unplugin-auto-import`
 * would resolve it.
 */
export function storeResolver<S extends StoreDefinition>(
  ctx: RuleContext,
  stores: LocatedStore<S>[],
  host?: EnvironmentResolution,
  useHostImports = false,
) {
  const vite = ctx.project.runtimeEvidence?.vite;
  const state: ResolverState<S> = {
    ctx,
    useHostImports,
    byFile: new Map(),
    programs: new Map(),
    companionExtensions: new Map(),
    resolutions: host ? [host] : importResolutionEvidence(vite),
    resolveImport: vite && typeof vite === "object" ? hostImportResolvers.get(vite) : undefined,
    resolvedImports: new Map(),
    frameworks: new Map(
      ctx.project.workspacePackages?.map((item) => [
        resolve(ctx.project.root, item.root),
        item.framework,
      ]),
    ),
    inventories: new Map(),
    packageIndexes: new Map(),
    directoryIndexes: new Map(),
  };
  for (const store of stores) {
    const file = store.module.file;
    const local = state.byFile.get(file) ?? [];
    local.push(store);
    state.byFile.set(file, local);
    state.programs.set(file, store.module.program);
  }

  return {
    resolveUse: (file: string, target: SetupStoreUseTarget) => resolveUse(state, file, target),
    registeredNames: (file: string, store: LocatedStore<S>) => registeredNames(state, file, store),
    prepareUse: (from: string, target: SetupStoreUseTarget) => prepareUse(state, from, target),
  };
}

async function prepareUse<S extends StoreDefinition>(
  state: ResolverState<S>,
  from: string,
  target: SetupStoreUseTarget,
): Promise<void> {
  if (!state.resolveImport || target.kind === "local" || !ordersFor(state, from).length) return;
  const nuxt = nuxtForFile(state.ctx, from);
  const source =
    target.kind === "import" && target.source !== "#imports"
      ? target.source
      : nuxt?.autoImportsAuthoritative
        ? nuxtValueImport(nuxt, target.name)?.from
        : undefined;
  if (!source) return;
  const pending = [{ from, source }];
  for (let edge = pending.pop(); edge; edge = pending.pop()) {
    const key = JSON.stringify([edge.from, edge.source]);
    if (state.resolvedImports.has(key)) continue;
    const id = await state.resolveImport(edge.source, edge.from).catch(() => undefined);
    const file = id && isAbsolute(id) && !/[?#\0]/.test(id) ? resolve(id) : undefined;
    state.resolvedImports.set(key, file);
    if (!file || !ordersFor(state, file).length || file.split("/").includes("node_modules"))
      continue;
    for (const statement of program(state, file)?.body ?? []) {
      if (
        statement.type !== "ExportNamedDeclaration" &&
        statement.type !== "ExportAllDeclaration" &&
        statement.type !== "ImportDeclaration"
      )
        continue;
      const kind =
        statement.type === "ImportDeclaration" ? statement.importKind : statement.exportKind;
      if (kind !== "type" && statement.source)
        pending.push({ from: file, source: statement.source.value });
    }
  }
}

function resolveUse<S extends StoreDefinition>(
  state: ResolverState<S>,
  file: string,
  target: SetupStoreUseTarget,
): { store: LocatedStore<S>; byName: boolean } | undefined {
  const ownPackage = packageRoot(state.ctx, file);
  const nuxt = nuxtForFile(state.ctx, file);
  if (target.kind === "local") {
    const store = state.byFile
      .get(file)
      ?.find((item) => item.store.binding?.start === target.start);
    return store && { store, byName: false };
  }
  if (target.kind === "import" && target.source !== "#imports") {
    const imported = moduleFile(state, file, target.source);
    const store = imported && exported(state, imported, target.name);
    return store ? { store, byName: false } : undefined;
  }
  if (target.kind === "auto-import" && nuxt?.autoImportEnabled === false) return undefined;
  if (nuxt?.autoImportsAuthoritative) {
    const registration = nuxtValueImport(nuxt, target.name);
    const store = registration && registeredStore(state, file, registration);
    return store ? { store, byName: false } : undefined;
  }
  if (target.kind === "import" || nuxt?.autoImports.has(target.name)) return undefined;
  const named = [
    ...new Set(
      [...state.byFile.keys()].flatMap(
        (candidate) => exported(state, candidate, target.name) ?? [],
      ),
    ),
  ];
  const samePackage = named.filter(
    (store) => packageRoot(state.ctx, store.module.file) === ownPackage,
  );
  const candidates = samePackage.length ? samePackage : named;
  return candidates.length === 1 ? { store: candidates[0], byName: true } : undefined;
}

function registeredStore<S extends StoreDefinition>(
  state: ResolverState<S>,
  file: string,
  registration: AutoImportEntry,
) {
  const imported = moduleFile(state, file, registration.from);
  return imported ? exported(state, imported, registration.name) : undefined;
}

function indexRegistrations<S extends StoreDefinition>(
  state: ResolverState<S>,
  file: string,
  entries: Registrations,
): NamesByStore<S> {
  const index: NamesByStore<S> = new Map();
  for (const [name, entry] of entries) {
    const store = registeredStore(state, file, entry);
    if (!store) continue;
    let names = index.get(store);
    if (!names) index.set(store, (names = []));
    names.push(name);
  }
  return index;
}

function registeredNames<S extends StoreDefinition>(
  state: ResolverState<S>,
  file: string,
  store: LocatedStore<S>,
): string[] | undefined {
  const ownPackage = packageRoot(state.ctx, file);
  const nuxt = nuxtForPackage(state.ctx, ownPackage);
  if (!nuxt?.autoImportsAuthoritative) return undefined;
  let inventory = state.inventories.get(nuxt);
  if (!inventory) {
    inventory = { shared: [], relative: [] };
    state.inventories.set(nuxt, inventory);
    for (const [name, entry] of nuxt.autoImports) {
      if (entry.type) continue;
      (isRelativeImport(entry.from) ? inventory.relative : inventory.shared).push([name, entry]);
    }
  }
  const packageKey = ordersFor(state, file).length ? `${ownPackage}\0resolved` : ownPackage;
  let shared = state.packageIndexes.get(packageKey);
  if (!shared)
    state.packageIndexes.set(
      packageKey,
      (shared = indexRegistrations(state, file, inventory.shared)),
    );
  const names = shared.get(store) ?? [];
  if (!inventory.relative.length) return names;
  const directory = dirname(file);
  let local = state.directoryIndexes.get(directory);
  if (!local)
    state.directoryIndexes.set(
      directory,
      (local = indexRegistrations(state, file, inventory.relative)),
    );
  return [...names, ...(local.get(store) ?? [])];
}
