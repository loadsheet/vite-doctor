import { createRequire } from "node:module";
import type { ScopeManager } from "@typescript-eslint/scope-manager";
import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { Program } from "oxc-parser";
import { linkComputedKeys, markJoinedScripts } from "../ast.js";
import type { RuleContext, SourceFileHandle } from "../primitives.js";
import { parseScriptSync } from "./script.js";
import { createVueScriptForParsing } from "./sfc.js";

export type { ScopeManager };
export type ScopeReference = ScopeManager["scopes"][number]["references"][number];
export type ScopeVariable = ScopeManager["scopes"][number]["variables"][number];
type ScopeVisitorKeys = Readonly<Record<string, readonly string[] | undefined>>;

/**
 * The script dialects typescript-estree parses: TypeScript, TSX, and JavaScript with JSX, which is
 * how TypeScript reads `.js` files.
 */
export type ScopeDialect = "ts" | "tsx" | "jsx";

export interface ScriptScope {
  /** A TS-ESTree Program: nodes carry `range`, and parentheses produce no nodes. */
  ast: Program;
  readonly scopeManager: ScopeManager;
  readonly visitorKeys: ScopeVisitorKeys;
  /** The scope reference for each identifier node in `ast`. */
  readonly references: Map<unknown, ScopeReference>;
}

const require = createRequire(import.meta.url);
let scopeTools:
  | {
      analyze: typeof import("@typescript-eslint/scope-manager").analyze;
      visitorKeys: ScopeVisitorKeys;
    }
  | undefined;

// Deferred so that registering Rule Packs does not load scope analysis on every run.
function loadScopeTools() {
  if (scopeTools) return scopeTools;
  const scopeManager: typeof import("@typescript-eslint/scope-manager") = require("@typescript-eslint/scope-manager");
  const visitorKeys: typeof import("@typescript-eslint/visitor-keys") = require("@typescript-eslint/visitor-keys");
  return (scopeTools = { analyze: scopeManager.analyze, visitorKeys: visitorKeys.visitorKeys });
}

export function analyzeScriptProgram(
  program: Program,
  sourceType: "module" | "script",
): ScopeManager {
  return loadScopeTools().analyze(
    // Boundary: scope-manager types its input as a TS-ESTree Program. oxc parses with
    // `astType: "ts"` into that shape, but its own types do not say so.
    program as never,
    // Rules read an unresolved reference as a global. Since scope-manager 8.74, the default lib
    // declares value globals such as `JSON` and `Map`, so their references resolve instead.
    { sourceType, lib: [] },
  );
}

/** The dialect typescript-estree picks for `path`, falling back to `jsx` for other extensions. */
export function scopeDialect(path: string, jsx = false): ScopeDialect {
  if (/\.[cm]?jsx?$/.test(path)) return "jsx";
  if (path.endsWith(".tsx")) return "tsx";
  if (/\.[cm]?ts$/.test(path)) return "ts";
  return jsx ? "tsx" : "ts";
}

/**
 * Parses `source` with oxc into the TS-ESTree shape and lazily analyzes its scopes with
 * `@typescript-eslint/scope-manager`, matching what typescript-eslint's `parseForESLint` returns.
 * `sourceType` defaults to `script` as in ESLint. Throws on syntax errors.
 */
export function parseScriptScope(
  source: string,
  options: { dialect?: ScopeDialect; sourceType?: "module" | "script" } = {},
): ScriptScope {
  const dialect = options.dialect ?? "ts";
  const sourceType = options.sourceType ?? "script";
  let result = parseEstree(source, dialect);
  // TypeScript reads type syntax in JavaScript files without a parse error, so typescript-estree
  // accepted it there. Retrying as TSX keeps those files analyzed instead of silently skipped.
  if (dialect === "jsx" && firstError(result)) result = parseEstree(source, "tsx");
  const error = firstError(result);
  if (error) throw new SyntaxError(error.message);
  return scopeForProgram(result.program, sourceType);
}

function scopeForProgram(ast: Program, sourceType: "module" | "script"): ScriptScope {
  ast.sourceType = sourceType;
  // `propertyKey` walks up from a computed key to the const it names.
  linkComputedKeys(ast);
  let scopeManager: ScopeManager | undefined;
  let references: Map<unknown, ScopeReference> | undefined;
  return {
    ast,
    get scopeManager() {
      return (scopeManager ??= analyzeScriptProgram(ast, sourceType));
    },
    get visitorKeys() {
      return loadScopeTools().visitorKeys;
    },
    get references() {
      return (references ??= new Map(
        this.scopeManager.scopes.flatMap((scope) =>
          scope.references.map((reference) => [reference.identifier, reference] as const),
        ),
      ));
    },
  };
}

function parseEstree(source: string, dialect: ScopeDialect) {
  // Script-mode oxc rejects `import.meta` and other syntax the TypeScript parser accepts in
  // expression fragments, so parse as a module and apply the source type to scope analysis.
  return parseScriptSync(`source.${dialect}`, source, {
    lang: dialect,
    sourceType: "module",
    astType: "ts",
    range: true,
    preserveParens: false,
  });
}

function firstError(result: ReturnType<typeof parseScriptSync>) {
  return result.errors.find((item) => item.severity === "Error");
}

/** Parses a module with `parseScriptScope`, or returns null on syntax errors. Not shared. */
export function analyzeScript(text: string, dialect: ScopeDialect): ScriptScope | null {
  try {
    return parseScriptScope(text, { dialect, sourceType: "module" });
  } catch {
    return null;
  }
}

/** Analyzes an SFC with both blocks, keeping setup locals separate and imports hoisted. */
export function analyzeVueScriptBlocks(
  descriptor: SFCDescriptor,
  text: string,
): ScriptScope | null {
  const { script, scriptSetup } = descriptor;
  const combined = createVueScriptForParsing(descriptor, text);
  const dialect = scopeDialect("component.vue", combined.lang.endsWith("x"));
  if (!script || !scriptSetup) return analyzeScript(combined.text, dialect);

  const module = parseEstree(createVueScriptForParsing({ script }, text).text, dialect);
  const setup = parseEstree(createVueScriptForParsing({ script: scriptSetup }, text).text, dialect);
  if (firstError(module) || firstError(setup)) return null;

  const setupBody: Program["body"] = [];
  const moduleBody = [...module.program.body];
  for (const statement of setup.program.body) {
    (statement.type === "ImportDeclaration" ? moduleBody : setupBody).push(statement);
  }
  const { start, end } = scriptSetup.loc;
  const range: [number, number] = [start.offset, end.offset];
  const span = { start: start.offset, end: end.offset, range };
  moduleBody.push({
    type: "ExpressionStatement",
    expression: {
      type: "FunctionExpression",
      id: null,
      params: [],
      async: true,
      generator: false,
      expression: false,
      body: { type: "BlockStatement", body: setupBody, ...span },
      ...span,
    },
    ...span,
  });
  return scopeForProgram({ ...module.program, body: moduleBody }, "module");
}

interface FileMemo {
  file: SourceFileHandle;
  text: string;
  scopes: Map<ScopeDialect, Map<string, ScriptScope | null>>;
  values: Map<string, unknown>;
}

// File Rules run file by file, so one slot per Doctor Run shares the analyses between Rules
// without keeping every file's AST alive for the rest of the run. Keying the slot by the run's
// Project Inventory lets a long-lived Doctor process release the run once it ends.
const memos = new WeakMap<object, FileMemo>();

function fileMemo(file: SourceFileHandle): FileMemo {
  let memo = memos.get(file.project);
  if (memo?.file !== file || memo.text !== file.text) {
    memo = { file, text: file.text, scopes: new Map(), values: new Map() };
    memos.set(file.project, memo);
  }
  return memo;
}

export function perFile<T>(ctx: RuleContext, key: string, compute: () => T): T {
  const values = fileMemo(ctx.file).values;
  if (!values.has(key)) values.set(key, compute());
  // Each key is computed by one caller, so the stored value has that caller's type.
  return values.get(key) as T;
}

/**
 * Analyzes `text`, a module in the Rule's current file, once per file and dialect for all Rules.
 * The shared AST must not be mutated. Returns null on syntax errors.
 */
export function scriptScope(
  ctx: RuleContext,
  text: string,
  dialect: ScopeDialect,
): ScriptScope | null {
  const scopes = fileMemo(ctx.file).scopes;
  let byText = scopes.get(dialect);
  if (!byText) scopes.set(dialect, (byText = new Map()));
  let scope = byText.get(text);
  if (scope === undefined) {
    scope = analyzeScript(text, dialect);
    byText.set(text, scope);
  }
  return scope;
}

/** The scope of the whole file text, parsed as TypeScript, or TSX for `.jsx` and `.tsx` files. */
export function fileTextScope(ctx: RuleContext): ScriptScope | null {
  return scriptScope(ctx, ctx.file.text, /\.[jt]sx$/.test(ctx.file.relativePath) ? "tsx" : "ts");
}

/** The file's script source: the whole file, or an SFC's script blocks at their offsets. */
function fileScript(ctx: RuleContext): { text: string; dialect: ScopeDialect } {
  return perFile(ctx, "script", () => {
    if (!ctx.file.sfc) {
      return {
        text: ctx.file.text,
        dialect: /\.[jt]sx$/.test(ctx.file.relativePath) ? "tsx" : "ts",
      };
    }
    const script = createVueScriptForParsing(ctx.file.sfc.descriptor, ctx.file.text);
    return {
      text: script.text,
      dialect: script.lang === "jsx" || script.lang === "tsx" ? "tsx" : "ts",
    };
  });
}

/** The scope of the file's script: the whole file, or an SFC's script blocks at their offsets. */
export function fileScriptScope(ctx: RuleContext): ScriptScope | null {
  const script = fileScript(ctx);
  const scope = scriptScope(ctx, script.text, script.dialect);
  // SfcHandle types `descriptor` as unknown; the SFC loader stores a compiler-sfc descriptor there.
  const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
  if (scope && descriptor?.script && descriptor.scriptSetup) markJoinedScripts(scope.ast);
  return scope;
}

/** Whether the script source could spell a name matched by `pattern` (see `namePattern`). */
export function scriptMayName(ctx: RuleContext, pattern: RegExp): boolean {
  // SfcHandle types `descriptor` as unknown; the SFC loader stores a compiler-sfc descriptor there.
  const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
  if (!descriptor) return pattern.test(ctx.file.text);
  return [descriptor.script, descriptor.scriptSetup].some(
    (block) => !!block?.content && pattern.test(block.content),
  );
}

/** In Vue, setup locals cannot bind references in the normal script, but setup imports can. */
export function unresolvedScriptReferences(
  scope: ScriptScope,
  setup?: readonly [number, number],
): ScopeReference[] {
  const withinSetup = (offset: number) => setup && offset >= setup[0] && offset < setup[1];
  const references = [...(scope.scopeManager.globalScope?.through ?? [])];
  const moduleScope = scope.scopeManager.scopes.find((item) => item.type === "module");
  if (setup && moduleScope)
    for (const variable of moduleScope.variables) {
      const setupLocal =
        variable.defs.length > 0 &&
        variable.defs.every(
          (def) => def.type !== "ImportBinding" && withinSetup(def.name.range[0]),
        );
      if (!setupLocal) continue;
      for (const reference of variable.references)
        if (!withinSetup(reference.identifier.range[0])) references.push(reference);
    }
  return references;
}
