import { parseSync } from "oxc-parser";
import type { Program } from "oxc-parser";
import { moduleExportName, type Node, type NodeOf } from "../../../core/ast.js";
import type { RuleContext } from "../../../core/index.js";
import { resolveModule } from "./json-type-claims.js";
import { expression } from "./local-evidence.js";
import type { FunctionNode } from "./shared.js";

const maxHops = 4;

/** An exported function in a module Doctor read, with the file it lives in. */
export interface ResolvedFunction {
  file: string;
  node: FunctionNode;
}

/**
 * `unknown` or `any` when `fn` takes one value and returns it untouched while claiming that type,
 * so a caller can assert the result to any type without TypeScript checking the overlap.
 */
export function widenedTo(fn: FunctionNode): "unknown" | "any" | undefined {
  if (fn.async || fn.generator || fn.params.length !== 1) return undefined;
  const [param] = fn.params;
  if (param.type !== "Identifier") return undefined;
  const returned = returnedExpression(fn);
  if (returned?.type !== "Identifier" || returned.name !== param.name) return undefined;
  const claimed = fn.returnType?.typeAnnotation ?? param.typeAnnotation?.typeAnnotation;
  if (claimed?.type === "TSAnyKeyword") return "any";
  return claimed?.type === "TSUnknownKeyword" ? "unknown" : undefined;
}

function returnedExpression(fn: FunctionNode): Node | undefined {
  const body = fn.body;
  if (!body) return undefined;
  if (body.type !== "BlockStatement") return expression(body);
  if (body.body.length !== 1) return undefined;
  const [only] = body.body;
  return only.type === "ReturnStatement" && only.argument ? expression(only.argument) : undefined;
}

/**
 * The function `name` exported from `source`, read through relative paths, workspace packages
 * and re-exports. Returns `undefined` when any hop cannot be read or is ambiguous.
 */
export function resolveImportedFunction(
  ctx: RuleContext,
  importer: string,
  source: string,
  name: string,
): ResolvedFunction | undefined {
  return exportedFunction(ctx, importer, source, name, maxHops);
}

function exportedFunction(
  ctx: RuleContext,
  importer: string,
  source: string,
  name: string,
  hops: number,
): ResolvedFunction | undefined {
  const file = hops > 0 ? resolveModule(ctx, importer, source) : undefined;
  const program = file && readProgram(ctx, file);
  if (!file || !program) return undefined;
  const topLevel = topLevelFunctions(program);
  const overloaded = overloadedNames(program);
  const found = (exportedAs: string, node: FunctionNode | undefined) =>
    node && !overloaded.has(exportedAs) ? { file, node } : undefined;
  const stars: string[] = [];
  for (const statement of program.body) {
    if (statement.type === "ExportAllDeclaration") {
      if (!statement.exported) stars.push(statement.source.value);
      continue;
    }
    if (statement.type === "ExportDefaultDeclaration" && name === "default") {
      const declaration = statement.declaration;
      const local = declaration.type === "Identifier" ? topLevel.get(declaration.name) : undefined;
      return found(
        declaration.type === "Identifier" ? declaration.name : "default",
        local ?? (isFunction(declaration) ? declaration : undefined),
      );
    }
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declared = statement.declaration;
    if (declared?.type === "FunctionDeclaration" && declared.id?.name === name) {
      return found(name, declared);
    }
    if (declared?.type === "VariableDeclaration") {
      const declarator = declared.declarations.find(
        (candidate) => candidate.id.type === "Identifier" && candidate.id.name === name,
      );
      if (declarator)
        return found(name, declared.kind === "const" ? constFunction(declarator) : undefined);
    }
    for (const specifier of statement.specifiers) {
      if (moduleExportName(specifier.exported) !== name) continue;
      const local = moduleExportName(specifier.local);
      if (statement.source) {
        return exportedFunction(ctx, file, statement.source.value, local, hops - 1);
      }
      const imported = importedBindings(program).get(local);
      if (imported) return exportedFunction(ctx, file, imported.source, imported.name, hops - 1);
      return found(local, topLevel.get(local));
    }
  }
  for (const star of stars) {
    const resolved = exportedFunction(ctx, file, star, name, hops - 1);
    if (resolved) return resolved;
  }
  return undefined;
}

/** Value imports of a module by local name, so `import { a }; export { a }` can be followed. */
function importedBindings(program: Program): Map<string, { source: string; name: string }> {
  const bindings = new Map<string, { source: string; name: string }>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportNamespaceSpecifier") continue;
      if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
      bindings.set(specifier.local.name, {
        source: statement.source.value,
        name:
          specifier.type === "ImportDefaultSpecifier"
            ? "default"
            : moduleExportName(specifier.imported),
      });
    }
  }
  return bindings;
}

/** Names with overload signatures: callers see the signatures, not the implementation's. */
function overloadedNames(program: Program): Set<string> {
  const names = new Set<string>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "TSDeclareFunction" && declaration.id) names.add(declaration.id.name);
  }
  return names;
}

function isFunction(node: Node): node is FunctionNode {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

function constFunction(declarator: NodeOf<"VariableDeclarator">): FunctionNode | undefined {
  const init = expression(declarator.init);
  return init && isFunction(init) ? init : undefined;
}

/** Functions declared once at the top level of a module, by name. A name declared twice is dropped. */
function topLevelFunctions(program: Program): Map<string, FunctionNode> {
  const found = new Map<string, FunctionNode | null>();
  const add = (name: string, node: FunctionNode | undefined) =>
    found.set(name, found.has(name) || !node ? null : node);
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id) {
      add(declaration.id.name, declaration);
    } else if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        if (declarator.id.type !== "Identifier") continue;
        add(
          declarator.id.name,
          declaration.kind === "const" ? constFunction(declarator) : undefined,
        );
      }
    }
  }
  const functions = new Map<string, FunctionNode>();
  for (const [name, node] of found) if (node) functions.set(name, node);
  return functions;
}

function readProgram(ctx: RuleContext, file: string): Program | undefined {
  const key = `typescript:module-program:${file}`;
  const cached = ctx.cache.get<Program | null>(key);
  if (cached !== undefined) return cached ?? undefined;
  const text = ctx.fs.readText(file);
  const program =
    text === undefined
      ? null
      : parseSync(file, text, {
          lang: /\.d\.[cm]?ts$/.test(file) ? "dts" : file.endsWith(".tsx") ? "tsx" : "ts",
          sourceType: "module",
          astType: "ts",
        }).program;
  ctx.cache.set(key, program);
  return program ?? undefined;
}
