import { dirname, resolve } from "pathe";
import { isNode, isNodeOf, type Node, type NodeOf } from "../../../core/ast.js";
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
  /** Declared with `export`, or listed in an `export { name }` of its own file. */
  exported: boolean;
  tokens: number;
  digest: string;
  text: string;
}

/** Bodies below this many tokens are too small for a copy to mean anything. */
const minimumCloneTokens = 12;

const sourceFile = /\.(?:[cm]?[jt]sx?)$/;
const declarationFile = /\.d\.[cm]?ts$/;
const ignoredKeys = new Set(["start", "end", "range", "loc", "parent", "raw", "__doctorParent"]);
const scriptExtension = /\.[cm]?[jt]sx?$/;

/** Reads the module-level functions of one file. Files that do not parse have none. */
export function readFunctionCandidates(
  file: string,
  root: string,
  text: string,
): FunctionCandidate[] {
  if (!sourceFile.test(file) || declarationFile.test(file)) return [];
  const scope = analyzeScript(text, scopeDialect(file, true));
  if (!scope) return [];
  const relativePath = file.slice(root.length + 1);
  const exportedNames = namesExportedFromFile(scope.ast.body);
  const candidates: FunctionCandidate[] = [];
  for (const statement of scope.ast.body) {
    const exported =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration";
    const declaration = exported && "declaration" in statement ? statement.declaration : statement;
    if (!declaration) continue;
    for (const { fn, id, body } of declaredFunctions(declaration)) {
      const tokens = tokenCount(text.slice(body.start, body.end));
      if (tokens < minimumCloneTokens) continue;
      candidates.push({
        file,
        relativePath,
        name: id.name,
        start: fn.start,
        end: fn.end,
        nameStart: id.start,
        nameEnd: id.end,
        exported: exported || exportedNames.has(id.name),
        tokens,
        digest: digestFunction(scope, file, fn, id),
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
  if (declaration.type !== "VariableDeclaration") return [];
  return declaration.declarations.flatMap((declarator) => {
    const { id, init } = declarator;
    return id.type === "Identifier" &&
      (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") &&
      init.body
      ? [{ fn: init, id, body: init.body }]
      : [];
  });
}

function namesExportedFromFile(body: readonly Node[]): Set<string> {
  const names = new Set<string>();
  for (const statement of body) {
    if (statement.type === "ExportNamedDeclaration" && !statement.source) {
      for (const specifier of statement.specifiers) {
        if (specifier.local.type === "Identifier") names.add(specifier.local.name);
      }
    } else if (
      statement.type === "ExportDefaultDeclaration" &&
      statement.declaration.type === "Identifier"
    ) {
      names.add(statement.declaration.name);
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
function digestFunction(scope: ScriptScope, file: string, fn: Node, id: Node): string {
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
        local ? `#${local}` : reference ? bindingOf(reference, file, id) : `.${node.name}`,
      );
      for (const key of ["optional", "typeAnnotation", "decorators"]) {
        write(Reflect.get(node, key));
      }
      return;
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

function bindingOf(reference: ScopeReference, file: string, self: Node): string {
  const variable = reference.resolved;
  if (!variable) return `global:${reference.identifier.name}`;
  if (variable.identifiers.includes(self as never)) return "self";
  if (variable.defs.length === 0) return `global:${variable.name}`;
  if (variable.defs[0].type === "ImportBinding") return importBinding(variable, file);
  return `module:${file}#${variable.name}`;
}

function importBinding(variable: ScopeVariable, file: string): string {
  const definition = variable.defs[0];
  const source = String(Reflect.get(Reflect.get(definition.parent as object, "source"), "value"));
  const specifier = definition.node as { type: string; imported?: Node };
  const imported =
    specifier.type === "ImportSpecifier" && specifier.imported && isNode(specifier.imported)
      ? importedName(specifier.imported)
      : specifier.type === "ImportDefaultSpecifier"
        ? "default"
        : "*";
  return `import:${resolveSource(source, file)}:${imported}`;
}

function importedName(node: Node): string {
  if (isNodeOf(node, "Identifier")) return node.name;
  return String(Reflect.get(node, "value"));
}

export function resolveSource(source: string, file: string): string {
  if (!source.startsWith(".")) return source;
  return resolve(dirname(file), source)
    .replace(scriptExtension, "")
    .replace(/\/index$/, "");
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
