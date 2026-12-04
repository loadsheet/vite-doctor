import type { RuleContext } from "../../../../../core/index.js";
import { parseScriptResult } from "../../../../../core/internal/script.js";
import {
  CHAIN,
  TYPE_AND_PARENS,
  isFunctionNode,
  isNode,
  parentOf,
  patternNames,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
  type WrapperSet,
} from "../../../../../core/ast.js";
import type { ModuleExportName, Program } from "oxc-parser";

interface ExportedFunction {
  name: string;
  nameNode: Node;
  fn: FunctionNode;
  isDefault: boolean;
}

export type Lexical = ReturnType<typeof lexicalBindings>;

const SCRIPT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cjs", ".cts"];

/** Type syntax, including `f<T>` instantiations, and parentheses. */
const VALUE_WRAPPERS: WrapperSet = new Set([...TYPE_AND_PARENS, "TSInstantiationExpression"]);
const VALUE_AND_CHAIN_WRAPPERS: WrapperSet = new Set([...VALUE_WRAPPERS, ...CHAIN]);
const TS_VALUE_NODES: ReadonlySet<string> = VALUE_WRAPPERS;
const SKIPPED_KEYS = new Set([
  "__doctorParent",
  "typeAnnotation",
  "returnType",
  "typeArguments",
  "typeParameters",
]);
const SCOPE_NODES = new Set([
  "BlockStatement",
  "CatchClause",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
  "ClassBody",
]);

export function exportedFunctions(program: Program): ExportedFunction[] {
  const locals = new Map<string, FunctionNode>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id && declaration.body)
      locals.set(declaration.id.name, declaration);
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        const init = stripTypeSyntax(declarator.init);
        if (declarator.id.type === "Identifier" && isFunctionNode(init))
          locals.set(declarator.id.name, init);
      }
    }
  }

  const exported: ExportedFunction[] = [];
  for (const statement of program.body) {
    if (statement.type === "ExportDefaultDeclaration") {
      const declaration = stripTypeSyntax(statement.declaration);
      const fn = isFunctionNode(declaration)
        ? declaration
        : declaration.type === "Identifier"
          ? locals.get(declaration.name)
          : undefined;
      if (fn?.body)
        exported.push({
          name: fn.id?.name ?? "default",
          nameNode: fn.id ?? statement,
          fn,
          isDefault: true,
        });
      continue;
    }
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    const declaration = statement.declaration;
    if (declaration?.type === "FunctionDeclaration" && declaration.id && declaration.body) {
      exported.push({
        name: declaration.id.name,
        nameNode: declaration.id,
        fn: declaration,
        isDefault: false,
      });
    } else if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        const init = stripTypeSyntax(declarator.init);
        if (declarator.id.type === "Identifier" && isFunctionNode(init))
          exported.push({
            name: declarator.id.name,
            nameNode: declarator.id,
            fn: init,
            isDefault: false,
          });
      }
    } else if (!declaration && !statement.source) {
      for (const specifier of statement.specifiers) {
        if (specifier.exportKind === "type") continue;
        const local = specifier.local.type === "Identifier" ? specifier.local.name : undefined;
        const name = moduleExportName(specifier.exported);
        const fn = local ? locals.get(local) : undefined;
        if (!fn || !name) continue;
        exported.push({
          name,
          nameNode: localNameNode(fn) ?? specifier.exported,
          fn,
          isDefault: name === "default",
        });
      }
    }
  }
  return exported;
}

/** The import source of each value binding `program` imports. */
export function importSources(program: Program): Map<string, string> {
  const sources = new Map<string, string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
      sources.set(specifier.local.name, statement.source.value);
    }
  }
  return sources;
}

/** `a` for `a` and `"a"`, the two ways an import or export specifier spells a name. */
export function moduleExportName(name: ModuleExportName): string {
  return name.type === "Literal" ? name.value : name.name;
}

/** The parsed program of a project script at `base`, which may omit its extension or name a directory. */
export function readProjectModule(
  ctx: RuleContext,
  base: string | undefined,
): { path: string; program: Program } | null {
  if (!base || base.split("/").includes("node_modules")) return null;
  const resolutionKey = `nuxt/setup-context-path:${base}`;
  let path = ctx.cache.get<string | null>(resolutionKey);
  if (path === undefined) {
    if (ctx.fs.stat(base)?.isFile()) {
      path = SCRIPT_EXTENSIONS.some((ext) => base.endsWith(ext)) ? base : null;
    } else {
      const candidates = [...SCRIPT_EXTENSIONS, ".json", ".vue"].flatMap((ext) => [
        `${base}${ext}`,
        `${base}/index${ext}`,
      ]);
      const matches = candidates.filter((candidate) => ctx.fs.stat(candidate)?.isFile());
      path =
        matches.length === 1 && SCRIPT_EXTENSIONS.some((ext) => matches[0].endsWith(ext))
          ? matches[0]
          : null;
    }
    ctx.cache.set(resolutionKey, path);
  }
  if (!path) return null;
  const key = `nuxt/setup-context-ast:${path}`;
  let program = ctx.cache.get<Program | null>(key);
  if (program === undefined) {
    const text = ctx.fs.readText(path);
    const parsed = text === undefined ? null : parseScriptResult(path, text);
    program = parsed && !parsed.errors.length ? parsed.ast : null;
    ctx.cache.set(key, program);
  }
  return program ? { path, program } : null;
}

interface LexicalScope {
  parent?: LexicalScope;
  bindings: Map<string, Node>;
  functionScope: boolean;
}

/** The declaration each name below `root` binds to, by scope, and every node's parent. */
export function lexicalBindings(root: Node) {
  const scopes = new Map<Node, LexicalScope>();
  const parents = new Map<Node, Node>();
  const outer: LexicalScope = { bindings: new Map(), functionScope: true };
  walk(root, { nested: true }, (node, parent) => {
    if (parent) parents.set(node, parent);
    const enclosing = (parent && scopes.get(parent)) ?? outer;
    const functionScope = isFunctionNode(node) || node.type === "Program";
    const scope =
      functionScope || SCOPE_NODES.has(node.type)
        ? { parent: enclosing, bindings: new Map<string, Node>(), functionScope }
        : enclosing;
    scopes.set(node, scope);
    const bind = (pattern: Node | null, target: LexicalScope, declaration: Node) => {
      for (const name of patternNames(pattern)) target.bindings.set(name, declaration);
    };
    if (isFunctionNode(node)) {
      if (node.id) bind(node.id, node.type === "FunctionDeclaration" ? enclosing : scope, node);
      for (const param of node.params) bind(param, scope, param);
    }
    if (node.type === "VariableDeclarator") {
      let target = scope;
      if (parent?.type === "VariableDeclaration" && parent.kind === "var")
        while (!target.functionScope && target.parent) target = target.parent;
      bind(node.id, target, node);
    }
    if (node.type === "CatchClause") bind(node.param, scope, node);
    if (node.type === "ClassDeclaration") bind(node.id, enclosing, node);
    if (
      node.type === "ImportSpecifier" ||
      node.type === "ImportDefaultSpecifier" ||
      node.type === "ImportNamespaceSpecifier"
    )
      bind(node.local, scope, node);
  });
  return {
    parents,
    resolve(node: Node, name: string): Node | undefined {
      for (let scope = scopes.get(node); scope; scope = scope.parent)
        if (scope.bindings.has(name)) return scope.bindings.get(name);
      return undefined;
    },
  };
}

/** Whether `node` is a declarator of a `const` declaration. */
export function isConstVariable(
  lexical: Lexical,
  node: Node | undefined,
): node is NodeOf<"VariableDeclarator"> {
  if (node?.type !== "VariableDeclarator") return false;
  const declaration = lexical.parents.get(node);
  return declaration?.type === "VariableDeclaration" && declaration.kind === "const";
}

/** Whether an identifier at `key` of `parent` reads a binding rather than naming a property or declaring one. */
export function isReference(parent: Node | undefined, key: string | undefined) {
  if (!parent) return true;
  if (parent.type === "MemberExpression" && key === "property" && !parent.computed) return false;
  if (
    (parent.type === "Property" || parent.type === "PropertyDefinition") &&
    key === "key" &&
    !parent.computed
  )
    return false;
  if (parent.type === "MethodDefinition" && key === "key" && !parent.computed) return false;
  if (key === "id" || key === "params" || key === "label") return false;
  if (parent.type === "VariableDeclarator" && key === "id") return false;
  return true;
}

/**
 * `f` for `f()` and `f<T>()?.()`. Unlike core's `calleeName`, a member callee has no name here.
 */
export function calleeName(call: NodeOf<"CallExpression">): string | null {
  const callee = stripTypeSyntax(call.callee);
  return callee.type === "Identifier" ? callee.name : null;
}

/** Strips type syntax, `f<T>` instantiations and parentheses, and optional chains unless `chain` is false. */
export function stripTypeSyntax<T extends Node | null | undefined>(node: T, chain = true) {
  return unwrapExpression(node, chain ? VALUE_AND_CHAIN_WRAPPERS : VALUE_WRAPPERS);
}

type Visit = (node: Node, parent: Node | undefined, key: string | undefined) => void;

/**
 * Visits every node in property order with its parent and the key that holds it, skipping type
 * annotations and TS-only nodes. Without `nested`, it does not enter functions and class bodies
 * below the node it started at.
 */
export function walk(
  node: unknown,
  options: { nested: boolean },
  visit: Visit,
  parent?: Node,
  key?: string,
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, options, visit, parent, key);
    return;
  }
  const current = isNode(node) ? node : undefined;
  if (current) {
    if (current.type.startsWith("TS") && !TS_VALUE_NODES.has(current.type)) return;
    visit(current, parent, key);
    if (!options.nested && parent && (isFunctionNode(current) || current.type === "ClassBody"))
      return;
  }
  for (const [childKey, value] of Object.entries(node)) {
    if (SKIPPED_KEYS.has(childKey)) continue;
    if (value && typeof value === "object")
      walk(value, options, visit, current ?? parent, childKey);
  }
}

/** Whether a statement returns or throws on every path. */
export function alwaysExits(node: Node | null | undefined): boolean {
  if (!node) return false;
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "BlockStatement") return node.body.some(alwaysExits);
  if (node.type === "IfStatement")
    return alwaysExits(node.consequent) && alwaysExits(node.alternate);
  return false;
}

function localNameNode(fn: FunctionNode): Node | null {
  if (fn.id) return fn.id;
  const parent = parentOf(fn);
  return parent?.type === "VariableDeclarator" ? parent.id : null;
}
