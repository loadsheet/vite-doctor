import type { Program, TSImportType, TSImportTypeQualifier, TSTypeName } from "oxc-parser";
import type { RuleContext } from "../../../../core/index.js";
import { isNode, type Node } from "../../../../core/ast.js";
import {
  analyzeScript,
  scopeDialect,
  type ScriptScope,
} from "../../../../core/internal/script-scope.js";
import {
  isInside,
  layerFor,
  resolveSpecifier,
  type BoundaryFile,
  type ImportNode,
  type LayerDirs,
} from "./import-boundaries.js";
import { existingModule } from "./app-only-evidence.js";
import { moduleExportName } from "./composable-analysis/syntax.js";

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
type Namespace = "type" | "value";

interface Lookup {
  ctx: RuleContext;
  layers: LayerDirs[];
  active: Set<string>;
  completed: Map<string, Origin | null>;
  remaining: number;
  cutoffs: number;
}

/**
 * Whether every type a type-only import names is computed from server values (`typeof` a router,
 * an auth instance, a schema), so moving its declaration to shared/ would still import the server.
 */
export function importsInferredServerTypes(
  ctx: RuleContext,
  node: ImportNode,
  resolved: string,
  importer: BoundaryFile,
): boolean {
  const names = importedNames(node);
  if (!names?.length) return false;
  const lookup: Lookup = {
    ctx,
    layers: importer.layers,
    active: new Set(),
    completed: new Map(),
    remaining: MAX_LOOKUPS,
    cutoffs: 0,
  };
  return names.every((name) =>
    isInferred(
      exportOrigin(lookup, resolved, name, "type") ?? exportOrigin(lookup, resolved, name, "value"),
    ),
  );
}

function importedNames(node: ImportNode): string[] | undefined {
  if (node.type === "ExportAllDeclaration" || node.type === "ImportExpression") return;
  if (node.type === "ExportNamedDeclaration")
    return node.specifiers.map((specifier) => moduleExportName(specifier.local));
  const names: string[] = [];
  for (const specifier of node.specifiers) {
    if (specifier.type === "ImportSpecifier") names.push(moduleExportName(specifier.imported));
    else if (specifier.type === "ImportDefaultSpecifier") names.push("default");
    else return;
  }
  return names;
}

function isInferred(origin: Origin | undefined): boolean {
  return origin === "value" || origin === "inferred";
}

function boundedLookup(lookup: Lookup, key: string, resolve: () => Origin | undefined) {
  const cached = lookup.completed.get(key);
  if (cached !== undefined) return cached ?? undefined;
  if (lookup.remaining <= 0 || lookup.active.has(key)) {
    lookup.cutoffs++;
    return;
  }
  lookup.remaining--;
  lookup.active.add(key);
  const cutoffs = lookup.cutoffs;
  try {
    const origin = resolve();
    if (lookup.cutoffs === cutoffs) lookup.completed.set(key, origin ?? null);
    return origin;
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
function exportOrigin(
  lookup: Lookup,
  path: string,
  name: string,
  namespace: Namespace,
): Origin | undefined {
  const file = typeModuleFile(lookup.ctx, path);
  if (!file || file.endsWith(".vue")) return;
  return boundedLookup(lookup, `export:${namespace}:${file}#${name}`, () => {
    const module = loadModule(lookup.ctx, file);
    if (!module) return;
    const layer = layerFor(lookup.ctx, file, lookup.layers);
    const server = layer.serverDirs.some((dir) => isInside(file, dir));
    const origin = moduleExportOrigin(lookup, module, name, namespace, server);
    return origin && !server ? "other" : origin;
  });
}

function moduleExportOrigin(
  lookup: Lookup,
  module: TypeModule,
  name: string,
  namespace: Namespace,
  server: boolean,
): Origin | undefined {
  const reExports: string[] = [];
  let hasExplicitExport = false;
  for (const statement of module.body) {
    if (statement.type === "ExportAllDeclaration") {
      if (!statement.exported) reExports.push(statement.source.value);
      else if (moduleExportName(statement.exported) === name) return "other";
      continue;
    }
    if (statement.type === "ExportDefaultDeclaration" && name === "default") {
      const declaration = statement.declaration;
      if (declaration.type === "Identifier")
        return localOrigin(lookup, module, declaration.name, namespace);
      if (!declaration.type.endsWith("Declaration"))
        return namespace === "value" ? "value" : undefined;
      if (!matchesNamespace(declaration, namespace)) return;
      return server ? declarationOrigin(lookup, module, declaration) : "other";
    }
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration;
    if (declaration && declaredNames(declaration).includes(name)) {
      hasExplicitExport = true;
      if (matchesNamespace(declaration, namespace))
        return server ? declarationOrigin(lookup, module, declaration) : "other";
    }
    for (const specifier of statement.specifiers) {
      if (moduleExportName(specifier.exported) !== name) continue;
      const local = moduleExportName(specifier.local);
      if (!statement.source) return localOrigin(lookup, module, local, namespace);
      const target = resolveFrom(lookup, module.file, statement.source.value);
      return target ? exportOrigin(lookup, target, local, namespace) : "other";
    }
  }
  if (hasExplicitExport || name === "default") return;
  for (const source of reExports) {
    const target = resolveFrom(lookup, module.file, source);
    if (!target) continue;
    const origin = exportOrigin(lookup, target, name, namespace);
    if (origin) return origin;
  }
}

function localOrigin(
  lookup: Lookup,
  module: TypeModule,
  name: string,
  namespace: Namespace,
  member?: string,
): Origin | undefined {
  return boundedLookup(lookup, `local:${namespace}:${module.file}#${name}:${member ?? ""}`, () => {
    for (const statement of module.body) {
      const declaration =
        statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
          ? statement.declaration
          : statement;
      if (
        declaration &&
        matchesNamespace(declaration, namespace) &&
        declaredNames(declaration).includes(name)
      )
        return declarationOrigin(lookup, module, declaration);
      if (statement.type !== "ImportDeclaration") continue;
      for (const specifier of statement.specifiers) {
        if (specifier.local.name !== name) continue;
        const imported =
          specifier.type === "ImportNamespaceSpecifier"
            ? member
            : specifier.type === "ImportDefaultSpecifier"
              ? "default"
              : moduleExportName(specifier.imported);
        if (!imported) return;
        const target = resolveFrom(lookup, module.file, statement.source.value);
        return target ? exportOrigin(lookup, target, imported, namespace) : undefined;
      }
    }
  });
}

function matchesNamespace(declaration: Node, namespace: Namespace): boolean {
  switch (declaration.type) {
    case "ClassDeclaration":
    case "TSEnumDeclaration":
    case "TSModuleDeclaration":
      return true;
    case "TSTypeAliasDeclaration":
    case "TSInterfaceDeclaration":
      return namespace === "type";
    default:
      return namespace === "value" && VALUE_DECLARATIONS.has(declaration.type);
  }
}

function declarationOrigin(lookup: Lookup, module: TypeModule, declaration: Node): Origin {
  if (VALUE_DECLARATIONS.has(declaration.type)) return "value";
  if (
    declaration.type !== "TSTypeAliasDeclaration" &&
    declaration.type !== "TSInterfaceDeclaration"
  )
    return "other";
  return walk(declaration, (node) => {
    if (node.type === "TSTypeQuery") return queryOrigin(lookup, module, node.exprName) === "value";
    if (node.type === "TSTypeReference")
      return isInferred(bindingOrigin(lookup, module, node.typeName, "type"));
    if (node.type === "TSInterfaceHeritage")
      return isInferred(bindingOrigin(lookup, module, node.expression, "type"));
    return false;
  })
    ? "inferred"
    : "other";
}

function queryOrigin(lookup: Lookup, module: TypeModule, operand: TSImportType | TSTypeName) {
  if (operand.type !== "TSImportType") return bindingOrigin(lookup, module, operand, "value");
  if (!operand.qualifier) return;
  const target = resolveFrom(lookup, module.file, operand.source.value);
  return target ? exportOrigin(lookup, target, leftmost(operand.qualifier), "value") : undefined;
}

function bindingOrigin(lookup: Lookup, module: TypeModule, operand: Node, namespace: Namespace) {
  let member: string | undefined;
  while (operand.type === "TSQualifiedName") {
    member = operand.right.name;
    operand = operand.left;
  }
  // Only identifiers have scope references.
  if (
    operand.type === "Identifier" &&
    module.scope.references.get(operand)?.resolved?.scope.type === "module"
  )
    return localOrigin(lookup, module, operand.name, namespace, member);
}

function declaredNames(declaration: Node): string[] {
  if (declaration.type === "VariableDeclaration")
    return declaration.declarations.flatMap((item) =>
      item.id.type === "Identifier" ? [item.id.name] : [],
    );
  const id = "id" in declaration ? declaration.id : undefined;
  return id?.type === "Identifier" && id.name ? [id.name] : [];
}

interface TypeModule {
  file: string;
  body: Program["body"];
  scope: ScriptScope;
}

function loadModule(ctx: RuleContext, file: string): TypeModule | undefined {
  const key = `nuxt:server-type-module:${file}`;
  const cached = ctx.cache.get<{ module?: TypeModule }>(key);
  if (cached) return cached.module;
  const text = ctx.fs.readText(file);
  const scope = text === undefined ? null : analyzeScript(text, scopeDialect(file));
  const module = scope ? { file, body: scope.ast.body, scope } : undefined;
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

/** The first name of a qualifier: `a` in `import("x").a.b`. */
function leftmost(node: TSImportTypeQualifier): string {
  while (node.type === "TSQualifiedName") node = node.left;
  return node.name;
}

/** Whether `visit` holds for `node` or a node below it. */
function walk(node: Node, visit: (node: Node) => boolean): boolean {
  if (visit(node)) return true;
  for (const [key, value] of Object.entries(node)) {
    if (AST_SKIPPED_KEYS.has(key)) continue;
    const children: unknown[] = Array.isArray(value) ? value : [value];
    if (children.some((child) => isNode(child) && walk(child, visit))) return true;
  }
  return false;
}
