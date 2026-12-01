import type { RuleContext } from "../../../../core/index.js";
import { analyzeScript, scopeDialect } from "../../../../core/internal/script-scope.js";
import type { AnyNode } from "./shared.js";
import {
  isInside,
  layerFor,
  resolveSpecifier,
  type BoundaryFile,
  type LayerDirs,
} from "./import-boundaries.js";
import { existingModule } from "./app-only-evidence.js";

const MAX_LOOKUPS = 200;
const VALUE_DECLARATIONS = new Set([
  "VariableDeclaration",
  "FunctionDeclaration",
  "TSDeclareFunction",
  "ClassDeclaration",
]);
const AST_SKIPPED_KEYS = new Set(["loc", "range", "parent", "__doctorParent"]);

interface Lookup {
  ctx: RuleContext;
  layers: LayerDirs[];
  /** Finished lookups, and `null` for one in progress, which a cycle reads as hand-written. */
  results: Map<string, boolean | undefined | null>;
}

/**
 * Whether every type a type-only import names is computed from server values (`typeof` a router,
 * an auth instance, a schema), so moving its declaration to shared/ would still import the server.
 */
export function importsInferredServerTypes(
  ctx: RuleContext,
  node: AnyNode,
  resolved: string,
  importer: BoundaryFile,
): boolean {
  const names = importedNames(node);
  if (!names?.length) return false;
  const lookup: Lookup = { ctx, layers: importer.layers, results: new Map() };
  return names.every((name) => exportInferred(lookup, resolved, name) === true);
}

function importedNames(node: AnyNode): string[] | undefined {
  if (node.type === "ExportAllDeclaration") return;
  const names: string[] = [];
  for (const specifier of node.specifiers ?? []) {
    if (specifier.type === "ImportSpecifier") names.push(nameOf(specifier.imported));
    else if (specifier.type === "ImportDefaultSpecifier") names.push("default");
    else if (specifier.type === "ExportSpecifier") names.push(nameOf(specifier.local));
    else return;
  }
  return names;
}

/**
 * `true` or `false` once the export is found, nothing when Doctor cannot follow it. Types outside
 * server directories (app, shared, packages) can already be imported from shared/.
 */
function exportInferred(lookup: Lookup, path: string, name: string): boolean | undefined {
  const file = existingModule(lookup.ctx, path);
  if (!file || file.endsWith(".vue")) return;
  const layer = layerFor(lookup.ctx, file, lookup.layers);
  if (!layer.serverDirs.some((dir) => isInside(file, dir))) return false;
  const module = serverModule(lookup.ctx, file);
  if (!module) return;
  const key = `${module.file}#${name}`;
  if (lookup.results.has(key)) return lookup.results.get(key) ?? false;
  if (lookup.results.size > MAX_LOOKUPS) return;
  lookup.results.set(key, null);
  const inferred = moduleExportInferred(lookup, module, name);
  lookup.results.set(key, inferred);
  return inferred;
}

function moduleExportInferred(
  lookup: Lookup,
  module: ServerModule,
  name: string,
): boolean | undefined {
  const reExports: string[] = [];
  for (const statement of module.body) {
    if (statement.type === "ExportAllDeclaration") {
      if (!statement.exported) reExports.push(statement.source.value);
      continue;
    }
    if (statement.type === "ExportDefaultDeclaration" && name === "default") {
      const declaration = statement.declaration;
      return declaration.type === "Identifier"
        ? localInferred(lookup, module, declaration.name)
        : declarationInferred(lookup, module, declaration);
    }
    if (statement.type !== "ExportNamedDeclaration") continue;
    if (statement.declaration && declaredNames(statement.declaration).includes(name))
      return declarationInferred(lookup, module, statement.declaration);
    for (const specifier of statement.specifiers ?? []) {
      if (nameOf(specifier.exported) !== name) continue;
      const local = nameOf(specifier.local);
      if (!statement.source) return localInferred(lookup, module, local);
      const target = resolveFrom(lookup, module.file, statement.source.value);
      return target ? exportInferred(lookup, target, local) : false;
    }
  }
  for (const source of reExports) {
    const target = resolveFrom(lookup, module.file, source);
    if (!target) continue;
    const inferred = exportInferred(lookup, target, name);
    if (inferred !== undefined) return inferred;
  }
}

function localInferred(lookup: Lookup, module: ServerModule, name: string): boolean | undefined {
  for (const statement of module.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration && declaredNames(declaration).includes(name))
      return declarationInferred(lookup, module, declaration);
    if (statement.type !== "ImportDeclaration") continue;
    for (const specifier of statement.specifiers ?? []) {
      if (specifier.local?.name !== name) continue;
      if (specifier.type === "ImportNamespaceSpecifier") return;
      const target = resolveFrom(lookup, module.file, statement.source.value);
      const imported =
        specifier.type === "ImportDefaultSpecifier" ? "default" : nameOf(specifier.imported);
      return target ? exportInferred(lookup, target, imported) : false;
    }
  }
}

function declarationInferred(
  lookup: Lookup,
  module: ServerModule,
  declaration: AnyNode,
): boolean | undefined {
  if (VALUE_DECLARATIONS.has(declaration.type)) return true;
  if (
    declaration.type !== "TSTypeAliasDeclaration" &&
    declaration.type !== "TSInterfaceDeclaration"
  )
    return false;
  const { queries, references, bound } = typeReferences(declaration);
  if (queries) return true;
  let unknown = false;
  for (const name of references) {
    if (bound.has(name)) continue;
    // A name declared nowhere in the module is a global such as Omit or Record.
    const inferred = localInferred(lookup, module, name);
    if (inferred) return true;
    if (inferred === undefined && declaresOrImports(module, name)) unknown = true;
  }
  return unknown ? undefined : false;
}

function typeReferences(declaration: AnyNode) {
  const references = new Set<string>();
  const bound = new Set<string>();
  let queries = false;
  walk(declaration, (node) => {
    if (node.type === "TSTypeQuery") queries = true;
    else if (node.type === "TSTypeParameter") bound.add(nameOf(node.name));
    else if (node.type === "TSMappedType" && node.key) bound.add(nameOf(node.key));
    else if (node.type === "TSTypeReference") references.add(leftmost(node.typeName));
    else if (node.type === "TSInterfaceHeritage" || node.type === "TSClassImplements")
      references.add(leftmost(node.expression));
  });
  return { queries, references, bound };
}

function declaresOrImports(module: ServerModule, name: string) {
  return module.body.some((statement) => {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration && declaredNames(declaration).includes(name)) return true;
    return (
      statement.type === "ImportDeclaration" &&
      statement.specifiers?.some((specifier: AnyNode) => specifier.local?.name === name)
    );
  });
}

function declaredNames(declaration: AnyNode): string[] {
  if (declaration.type === "VariableDeclaration")
    return declaration.declarations.flatMap((item: AnyNode) =>
      item.id?.type === "Identifier" ? [item.id.name] : [],
    );
  return declaration.id?.name ? [declaration.id.name] : [];
}

interface ServerModule {
  file: string;
  body: AnyNode[];
}

function serverModule(ctx: RuleContext, file: string): ServerModule | undefined {
  const key = `nuxt:server-type-module:${file}`;
  const cached = ctx.cache.get<{ module?: ServerModule }>(key);
  if (cached) return cached.module;
  const text = ctx.fs.readText(file);
  const scope = text === undefined ? null : analyzeScript(text, scopeDialect(file));
  const module = scope ? { file, body: scope.ast.body as AnyNode[] } : undefined;
  ctx.cache.set(key, { module });
  return module;
}

function resolveFrom(lookup: Lookup, file: string, specifier: string) {
  const { ctx, layers } = lookup;
  return resolveSpecifier(ctx, specifier, {
    file,
    layer: layerFor(ctx, file, layers),
    layers,
    side: "server",
  });
}

function nameOf(node: AnyNode): string {
  return node?.type === "Identifier" ? node.name : String(node?.value);
}

function leftmost(node: AnyNode): string {
  while (node?.type === "TSQualifiedName") node = node.left;
  return nameOf(node);
}

function walk(node: AnyNode, visit: (node: AnyNode) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node.type === "string") visit(node);
  for (const [key, value] of Object.entries(node))
    if (!AST_SKIPPED_KEYS.has(key) && value && typeof value === "object") walk(value, visit);
}
