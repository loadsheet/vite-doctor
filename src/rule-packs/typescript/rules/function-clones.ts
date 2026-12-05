import { isBuiltin } from "node:module";
import { isNode, isNodeOf, type Node, type NodeOf } from "../../../core/ast.js";
import type { ImportGraphEdge } from "../../../core/file-facts.js";
import {
  analyzeScript,
  scopeDialect,
  type ScopeReference,
  type ScopeVariable,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";

/** A module-level function, with the digest two functions share when they are copies. */
export interface FunctionCandidate {
  /** Absolute path. */
  file: string;
  /** Path relative to the project root. */
  relativePath: string;
  name: string;
  /** The function, and the name the report points at. */
  start: number;
  end: number;
  nameStart: number;
  nameEnd: number;
  hoisted: boolean;
  exportNames: readonly string[];
  tokens: number;
  digest: string;
  text: string;
}

/** Bodies below this many tokens are too small for a copy to mean anything. */
const minimumCloneTokens = 12;

const sourceFile = /\.(?:[cm]?[jt]sx?)$/;
const declarationFile = /\.d\.[cm]?ts$/;
const ignoredKeys = new Set(["start", "end", "range", "loc", "parent", "raw", "__doctorParent"]);

/** Reads the module-level functions of one file. Files that do not parse have none. */
export function readFunctionCandidates(
  file: string,
  root: string,
  text: string,
  imports: readonly ImportGraphEdge[],
): FunctionCandidate[] {
  if (!sourceFile.test(file) || declarationFile.test(file)) return [];
  const scope = analyzeScript(text, scopeDialect(file, true));
  if (!scope) return [];
  const relativePath = file.slice(root.length + 1);
  const exportedNames = namesExportedFromFile(scope.ast.body);
  const declarations = scope.ast.body.map((statement) =>
    statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
      ? statement.declaration
      : statement,
  );
  const overloaded = new Set(
    declarations.flatMap((declaration) =>
      declaration?.type === "TSDeclareFunction" && declaration.id ? [declaration.id.name] : [],
    ),
  );
  const candidates: FunctionCandidate[] = [];
  for (const [index, declaration] of declarations.entries()) {
    if (!declaration) continue;
    for (const { fn, id, body } of declaredFunctions(declaration)) {
      if (overloaded.has(id.name)) continue;
      const tokens = tokenCount(text.slice(body.start, body.end));
      if (tokens < minimumCloneTokens) continue;
      const statement = scope.ast.body[index];
      const exportNames = new Set(exportedNames.get(id.name));
      if (statement.type === "ExportNamedDeclaration" && statement.exportKind !== "type")
        exportNames.add(id.name);
      if (statement.type === "ExportDefaultDeclaration") exportNames.add("default");
      candidates.push({
        file,
        relativePath,
        name: id.name,
        start: fn.start,
        end: fn.end,
        nameStart: id.start,
        nameEnd: id.end,
        hoisted: fn.type === "FunctionDeclaration",
        exportNames: [...exportNames],
        tokens,
        digest: digestFunction(scope, file, fn, id, imports),
        text,
      });
    }
  }
  return candidates;
}

function declaredFunctions(
  declaration: Node,
): Array<{ fn: Node; id: NodeOf<"Identifier">; body: Node }> {
  if (declaration.type === "FunctionDeclaration") {
    return declaration.id && declaration.body
      ? [{ fn: declaration, id: declaration.id, body: declaration.body }]
      : [];
  }
  if (declaration.type !== "VariableDeclaration" || declaration.kind !== "const") return [];
  return declaration.declarations.flatMap((declarator) => {
    const { id, init } = declarator;
    return id.type === "Identifier" &&
      !id.typeAnnotation &&
      (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") &&
      init.body
      ? [{ fn: init, id, body: init.body }]
      : [];
  });
}

function namesExportedFromFile(body: readonly Node[]): Map<string, Set<string>> {
  const names = new Map<string, Set<string>>();
  const add = (local: string, exported: string) => {
    const aliases = names.get(local) ?? new Set<string>();
    aliases.add(exported);
    names.set(local, aliases);
  };
  for (const statement of body) {
    if (
      statement.type === "ExportNamedDeclaration" &&
      !statement.source &&
      statement.exportKind !== "type"
    ) {
      for (const specifier of statement.specifiers) {
        if (specifier.exportKind !== "type" && specifier.local.type === "Identifier")
          add(specifier.local.name, exportName(specifier.exported));
      }
    } else if (
      statement.type === "ExportDefaultDeclaration" &&
      statement.declaration.type === "Identifier"
    ) {
      add(statement.declaration.name, "default");
    }
  }
  return names;
}

// Strings come first so a `//` inside one is not read as a comment.
const tokenPattern =
  /(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\p{L}\p{N}_$]+|\S/gu;

function tokenCount(code: string): number {
  let count = 0;
  for (const match of code.matchAll(tokenPattern)) if (!match[1]) count++;
  return count;
}

/**
 * A string that two functions share exactly when their bodies are equal, their signatures
 * match, and every name they read outside themselves resolves to the same binding. Names the
 * function declares are numbered, so renaming a local or the function itself changes nothing.
 */
function digestFunction(
  scope: ScriptScope,
  file: string,
  fn: Node,
  id: Node,
  imports: readonly ImportGraphEdge[],
): string {
  const locals = new Map<unknown, string>();
  let count = 0;
  for (const inner of scope.scopeManager.scopes) {
    const block = inner.block as { range: [number, number] };
    if (block.range[0] < fn.start || block.range[1] > fn.end) continue;
    for (const variable of inner.variables) {
      const name = `l${count++}`;
      for (const identifier of variable.identifiers) locals.set(identifier, name);
      for (const reference of variable.references) locals.set(reference.identifier, name);
    }
  }
  const parts: string[] = [];
  const write = (value: unknown): void => {
    if (Array.isArray(value)) {
      parts.push("[");
      for (const item of value) write(item);
      parts.push("]");
    } else if (isNode(value)) {
      writeNode(value);
    } else if (typeof value === "string") {
      parts.push(JSON.stringify(value));
    } else {
      parts.push(String(value));
    }
  };
  const writeNode = (node: Node): void => {
    if (node === id && node.type === "Identifier") {
      parts.push("self");
      return;
    }
    if (node.type === "Identifier") {
      const local = locals.get(node);
      const reference = scope.references.get(node);
      parts.push(
        local ? `#${local}` : reference ? bindingOf(reference, file, id, imports) : `.${node.name}`,
      );
      for (const key of ["optional", "typeAnnotation", "decorators"]) {
        write(Reflect.get(node, key));
      }
      return;
    }
    if (node.type === "TemplateElement") {
      parts.push(JSON.stringify([node.type, node.value.raw, node.value.cooked, node.tail]));
      return;
    }
    if (
      node.type === "MetaProperty" ||
      node.type === "ImportExpression" ||
      node.type === "TSImportType"
    ) {
      parts.push(JSON.stringify(file));
    }
    if (node.type === "Literal") {
      const regex = Reflect.get(node, "regex") as { pattern: string; flags: string } | undefined;
      parts.push(
        `L${typeof node.value}:${regex ? `/${regex.pattern}/${regex.flags}` : String(node.value)}`,
      );
      return;
    }
    parts.push(`(${node.type}`);
    for (const key of Object.keys(node)) {
      if (ignoredKeys.has(key) || key === "type") continue;
      const value: unknown = Reflect.get(node, key);
      if (value === undefined) continue;
      parts.push(`${key}=`);
      write(key === "id" && node === fn ? null : value);
    }
    parts.push(")");
  };
  writeNode(fn);
  return parts.join(" ");
}

const moduleGlobals = new Set(["require", "module", "exports", "__dirname", "__filename"]);

function bindingOf(
  reference: ScopeReference,
  file: string,
  self: Node,
  imports: readonly ImportGraphEdge[],
): string {
  const variable = reference.resolved;
  if (!variable || variable.defs.length === 0) {
    const name = reference.identifier.name;
    const autoImports = imports.filter(
      (edge) => edge.kind === "auto-import" && edge.specifier === name,
    );
    if (autoImports.length || moduleGlobals.has(name))
      return JSON.stringify(["module", file, name]);
    return `global:${name}`;
  }
  if (variable.identifiers.includes(self as never)) return "self";
  if (variable.defs[0].type === "ImportBinding") return importBinding(variable, file, imports);
  return JSON.stringify(["module", file, variable.name]);
}

function importBinding(
  variable: ScopeVariable,
  file: string,
  imports: readonly ImportGraphEdge[],
): string {
  const definition = variable.defs[0];
  const source = String(Reflect.get(Reflect.get(definition.parent as object, "source"), "value"));
  const specifier = definition.node as { type: string; imported?: Node };
  const imported =
    specifier.type === "ImportSpecifier" && specifier.imported && isNode(specifier.imported)
      ? exportName(specifier.imported)
      : specifier.type === "ImportDefaultSpecifier"
        ? "default"
        : "*";
  const target = resolvedSource(imports, "import", source);
  if (target) return JSON.stringify(["import", target, imported]);
  if (source.startsWith("node:") && isBuiltin(source))
    return JSON.stringify(["builtin", source, imported]);
  return JSON.stringify(["unresolved", file, source, imported]);
}

export function exportName(node: Node): string {
  if (isNodeOf(node, "Identifier")) return node.name;
  return String(Reflect.get(node, "value"));
}

export function resolvedSource(
  imports: readonly ImportGraphEdge[],
  kind: "import" | "re-export",
  source: string,
): string | undefined {
  const targets = new Set(
    imports
      .filter((edge) => edge.kind === kind && edge.specifier === source)
      .map((edge) => edge.to),
  );
  return targets.size === 1 ? targets.values().next().value : undefined;
}

/** Groups of two or more candidates with one digest, each in path order. */
export function cloneGroups(candidates: readonly FunctionCandidate[]): FunctionCandidate[][] {
  const byDigest = new Map<string, FunctionCandidate[]>();
  for (const candidate of candidates) {
    const group = byDigest.get(candidate.digest);
    if (group) group.push(candidate);
    else byDigest.set(candidate.digest, [candidate]);
  }
  return [...byDigest.values()]
    .filter((group) => group.length > 1)
    .map((group) =>
      group.toSorted((a, b) => a.relativePath.localeCompare(b.relativePath) || a.start - b.start),
    );
}
