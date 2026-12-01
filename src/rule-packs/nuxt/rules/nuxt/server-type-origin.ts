import type { RuleContext } from "../../../../core/index.js";
import {
  analyzeScript,
  scopeDialect,
  type ScriptScope,
} from "../../../../core/internal/script-scope.js";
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
const TS_EXTENSIONS: Record<string, string[]> = {
  ".js": [".ts", ".tsx", ".d.ts"],
  ".jsx": [".tsx", ".ts", ".d.ts"],
  ".mjs": [".mts", ".d.mts"],
  ".cjs": [".cts", ".d.cts"],
};

type Origin = "value" | "inferred" | "other";

interface Lookup {
  ctx: RuleContext;
  layers: LayerDirs[];
  active: Set<string>;
  remaining: number;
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
  const lookup: Lookup = {
    ctx,
    layers: importer.layers,
    active: new Set(),
    remaining: MAX_LOOKUPS,
  };
  return names.every((name) => isInferred(exportOrigin(lookup, resolved, name)));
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

function isInferred(origin: Origin | undefined): boolean {
  return origin === "value" || origin === "inferred";
}

function boundedLookup(lookup: Lookup, key: string, resolve: () => Origin | undefined) {
  if (lookup.remaining <= 0 || lookup.active.has(key)) return;
  lookup.remaining--;
  lookup.active.add(key);
  try {
    return resolve();
  } finally {
    lookup.active.delete(key);
  }
}

function typeModuleFile(ctx: RuleContext, path: string) {
  const extension = /\.[cm]?jsx?$/.exec(path)?.[0];
  if (extension) {
    const stem = path.slice(0, -extension.length);
    for (const substitution of TS_EXTENSIONS[extension] ?? []) {
      const candidate = `${stem}${substitution}`;
      if (ctx.fs.stat(candidate)?.isFile()) return candidate;
    }
  }
  return existingModule(ctx, path);
}

/** An unmatched or cyclic star branch has no origin; a found export can have origin `other`. */
function exportOrigin(lookup: Lookup, path: string, name: string): Origin | undefined {
  const file = typeModuleFile(lookup.ctx, path);
  if (!file || file.endsWith(".vue")) return;
  return boundedLookup(lookup, `export:${file}#${name}`, () => {
    const module = loadModule(lookup.ctx, file);
    if (!module) return;
    const layer = layerFor(lookup.ctx, file, lookup.layers);
    const server = layer.serverDirs.some((dir) => isInside(file, dir));
    const origin = moduleExportOrigin(lookup, module, name, server);
    return origin && !server ? "other" : origin;
  });
}

function moduleExportOrigin(
  lookup: Lookup,
  module: TypeModule,
  name: string,
  server: boolean,
): Origin | undefined {
  const reExports: string[] = [];
  for (const statement of module.body) {
    if (statement.type === "ExportAllDeclaration") {
      if (!statement.exported) reExports.push(statement.source.value);
      else if (nameOf(statement.exported) === name) return "other";
      continue;
    }
    if (statement.type === "ExportDefaultDeclaration" && name === "default") {
      if (!server) return "other";
      const declaration = statement.declaration;
      if (declaration.type === "Identifier")
        return localOrigin(lookup, module, declaration.name) ?? "other";
      return declaration.type.endsWith("Declaration")
        ? declarationOrigin(lookup, module, declaration)
        : "value";
    }
    if (statement.type !== "ExportNamedDeclaration") continue;
    if (statement.declaration && declaredNames(statement.declaration).includes(name))
      return server ? (localOrigin(lookup, module, name) ?? "other") : "other";
    for (const specifier of statement.specifiers ?? []) {
      if (nameOf(specifier.exported) !== name) continue;
      if (!server) return "other";
      const local = nameOf(specifier.local);
      if (!statement.source) return localOrigin(lookup, module, local) ?? "other";
      const target = resolveFrom(lookup, module.file, statement.source.value);
      return (target && exportOrigin(lookup, target, local)) || "other";
    }
  }
  if (name === "default") return;
  for (const source of reExports) {
    const target = resolveFrom(lookup, module.file, source);
    if (!target) continue;
    const origin = exportOrigin(lookup, target, name);
    if (origin) return origin;
  }
}

function localOrigin(
  lookup: Lookup,
  module: TypeModule,
  name: string,
  member?: string,
): Origin | undefined {
  return boundedLookup(lookup, `local:${module.file}#${name}:${member ?? ""}`, () => {
    for (const statement of module.body) {
      const declaration =
        statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
          ? statement.declaration
          : statement;
      if (declaration && declaredNames(declaration).includes(name))
        return declarationOrigin(lookup, module, declaration);
      if (statement.type !== "ImportDeclaration") continue;
      for (const specifier of statement.specifiers ?? []) {
        if (specifier.local?.name !== name) continue;
        const imported =
          specifier.type === "ImportNamespaceSpecifier"
            ? member
            : specifier.type === "ImportDefaultSpecifier"
              ? "default"
              : nameOf(specifier.imported);
        if (!imported) return;
        const target = resolveFrom(lookup, module.file, statement.source.value);
        return target ? exportOrigin(lookup, target, imported) : undefined;
      }
    }
  });
}

function declarationOrigin(lookup: Lookup, module: TypeModule, declaration: AnyNode): Origin {
  if (VALUE_DECLARATIONS.has(declaration.type)) return "value";
  if (
    declaration.type !== "TSTypeAliasDeclaration" &&
    declaration.type !== "TSInterfaceDeclaration"
  )
    return "other";
  return walk(declaration, (node) => {
    if (node.type === "TSTypeQuery") return queryOrigin(lookup, module, node.exprName) === "value";
    if (node.type === "TSTypeReference")
      return isInferred(bindingOrigin(lookup, module, node.typeName));
    if (node.type === "TSInterfaceHeritage")
      return isInferred(bindingOrigin(lookup, module, node.expression));
    return false;
  })
    ? "inferred"
    : "other";
}

function queryOrigin(lookup: Lookup, module: TypeModule, operand: AnyNode) {
  if (operand.type !== "TSImportType") return bindingOrigin(lookup, module, operand);
  if (!operand.qualifier || typeof operand.source?.value !== "string") return;
  const target = resolveFrom(lookup, module.file, operand.source.value);
  return target ? exportOrigin(lookup, target, nameOf(leftmost(operand.qualifier))) : undefined;
}

function bindingOrigin(lookup: Lookup, module: TypeModule, operand: AnyNode) {
  let member: string | undefined;
  while (operand?.type === "TSQualifiedName") {
    member = nameOf(operand.right);
    operand = operand.left;
  }
  if (module.scope.references.get(operand)?.resolved?.scope.type === "module")
    return localOrigin(lookup, module, nameOf(operand), member);
}

function declaredNames(declaration: AnyNode): string[] {
  if (declaration.type === "VariableDeclaration")
    return declaration.declarations.flatMap((item: AnyNode) =>
      item.id?.type === "Identifier" ? [item.id.name] : [],
    );
  return declaration.id?.name ? [declaration.id.name] : [];
}

interface TypeModule {
  file: string;
  body: AnyNode[];
  scope: ScriptScope;
}

function loadModule(ctx: RuleContext, file: string): TypeModule | undefined {
  const key = `nuxt:server-type-module:${file}`;
  const cached = ctx.cache.get<{ module?: TypeModule }>(key);
  if (cached) return cached.module;
  const text = ctx.fs.readText(file);
  const scope = text === undefined ? null : analyzeScript(text, scopeDialect(file));
  const module = scope ? { file, body: scope.ast.body as AnyNode[], scope } : undefined;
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

function leftmost(node: AnyNode): AnyNode {
  while (node?.type === "TSQualifiedName") node = node.left;
  return node;
}

function walk(node: AnyNode, visit: (node: AnyNode) => boolean): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((child) => walk(child, visit));
  if (typeof node.type === "string" && visit(node)) return true;
  for (const [key, value] of Object.entries(node))
    if (!AST_SKIPPED_KEYS.has(key) && walk(value, visit)) return true;
  return false;
}
