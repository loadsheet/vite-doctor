import { dirname, normalize, relative, resolve } from "pathe";
import type {
  ArrowFunctionExpression,
  CallExpression,
  Expression,
  Function,
  FunctionBody,
  MemberExpression,
  ObjectExpression,
  VariableDeclarator,
} from "oxc-parser";
import {
  scopeProgram,
  propertyName,
  scopeNode,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  walk,
  type Node,
  type WrapperSet,
} from "../../../core/ast.js";
import type { RuleContext } from "../../../core/index.js";
import { projectWorkspacePackages } from "../../../core/internal/applicability.js";
import {
  analyzeScript,
  scopeDialect,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import { parseScriptResult } from "../../../core/internal/script.js";
import { isRecord } from "../../../core/internal/utils.js";
import { owningWorkspacePackage } from "../../../core/internal/workspace-packages.js";
import {
  isModuleReference,
  isPackageRuntimeSource,
  isTypeOnlyModuleReference,
  objectProperty,
  sourceFile,
  type OwningPackage,
} from "./nitro-package.js";

const SCRIPT_GLOB = "**/*.{ts,mts,cts,js,mjs,cjs,tsx,jsx}";
const SOURCE_EXCLUDE = ["**/node_modules/**", "**/dist/**", "**/.output/**", "**/.nitro/**"];
const FS_MODULES = /^(?:node:)?fs(?:\/promises)?$/;
const HOOKS = ["config", "configResolved"];
const INTERPOLATION = "__doctor_unknown_interpolation__";
const CONFIG_RUNTIME_KEYS = new Set(["nitro", "__proto__", "constructor", "prototype"]);
const CALLEE_WRAPPERS: WrapperSet = new Set([...TYPE_PARENS_CHAIN, "TSInstantiationExpression"]);

export function isViteServerRuntime(ctx: RuleContext, owner: OwningPackage): boolean {
  const key = `nitro:vite-server-runtime:${owner.dir}`;
  const cached = ctx.cache.get<Set<string>>(key);
  if (cached) return cached.has(ctx.file.path);

  const packages = projectWorkspacePackages(ctx.project);
  const isOwnedSource = (file: string) => {
    const path = relative(owner.dir, file);
    const root = owningWorkspacePackage(packages, relative(ctx.project.root, file));
    return (
      path !== ".." &&
      !path.startsWith("../") &&
      resolve(ctx.project.root, root) === owner.dir &&
      isPackageRuntimeSource({ ...owner, path })
    );
  };
  const runtime = new Set<string>();
  const pending: string[] = [];
  for (const file of ctx.fs.glob(SCRIPT_GLOB, { cwd: owner.dir, exclude: SOURCE_EXCLUDE })) {
    if (!isOwnedSource(file)) continue;
    const text = ctx.fs.readText(file);
    if (!text?.includes("handlers") || !text.includes(`${owner.manifest.name}/`)) continue;
    const scope = analyzeScript(text, scopeDialect(file));
    if (!scope) continue;
    for (const specifier of generatedHandlerImports(scope)) {
      const entry = selfExportSource(ctx, owner, specifier);
      if (entry) pending.push(entry);
    }
  }
  for (const file of pending) {
    if (runtime.has(file) || !isOwnedSource(file)) continue;
    runtime.add(file);
    const text = ctx.fs.readText(file);
    const ast = text ? parseScriptResult(file, text).ast : null;
    if (!ast) continue;
    for (const node of ast.body) {
      if (!isModuleReference(node) || isTypeOnlyModuleReference(node)) continue;
      const specifier = node.source?.value;
      if (specifier === undefined) continue;
      const next = specifier.startsWith(".")
        ? sourceFile(ctx, resolve(dirname(file), specifier))
        : selfExportSource(ctx, owner, specifier);
      if (next) pending.push(next);
    }
  }
  ctx.cache.set(key, runtime);
  return runtime.has(ctx.file.path);
}

type HandlerPath = string | object;
type ValueState = "unknown" | "nullish" | "falsy" | "truthy";
type References = ScriptScope["references"];
/** A function `trace` runs: a Vite hook, or a helper the hook calls. */
type TracedFunction = Function | ArrowFunctionExpression;

/** Member names from the outside in: `config.nitro` and `config.nitro.handlers`. */
const NITRO_PATH = ["nitro"];
const HANDLERS_PATH = ["handlers", "nitro"];

function valueState(node: Node | null | undefined): ValueState {
  switch (node?.type) {
    case "ObjectExpression":
    case "ArrayExpression":
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return "truthy";
    case "Literal":
      return node.value === null ? "nullish" : node.value ? "truthy" : "falsy";
    case "UnaryExpression":
      if (node.operator === "void") return "nullish";
  }
  return "unknown";
}

function logicalAssignment(operator: string, current: ValueState): boolean | undefined {
  if (current === "unknown") return;
  switch (operator) {
    case "??=":
      return current === "nullish";
    case "||=":
      return current !== "truthy";
    case "&&=":
      return current === "truthy";
  }
}

/** The file's scope and the module specifiers its generated handler files import. */
interface Analysis {
  references: References;
  imports: Set<string>;
}

/**
 * The modules that handler files written by a Vite plugin's `config` or `configResolved` hook
 * import, when the hook registers those files in `config.nitro.handlers`.
 */
function generatedHandlerImports(scope: ScriptScope): Set<string> {
  const program = scopeProgram(scope);
  const imports = new Set<string>();
  if (
    !program.body.some((node) => node.type === "ImportDeclaration" && node.source.value === "vite")
  )
    return imports;
  const analysis: Analysis = { references: scope.references, imports };
  walk(program, (node) => {
    if (node.type !== "ObjectExpression") return;
    for (const hook of HOOKS) {
      const callback = objectProperty(node, hook);
      if (callback?.type === "FunctionExpression" || callback?.type === "ArrowFunctionExpression")
        trace(analysis, callback, new Map(), new Map(), new Set(), hook);
    }
  });
  return imports;
}

/** The only definition of a binding that is never reassigned. */
function binding(references: References, node: Node | null | undefined) {
  const variable = references.get(node)?.resolved;
  if (variable?.defs.length === 1 && !variable.references.some((ref) => ref.isWrite() && !ref.init))
    return variable.defs[0];
}

function constant(
  references: References,
  node: Node | null | undefined,
): VariableDeclarator | undefined {
  const def = binding(references, node);
  if (def?.type !== "Variable" || def.parent.kind !== "const") return;
  const declarator = scopeNode(def.node);
  return declarator.type === "VariableDeclarator" && declarator.id.type === "Identifier"
    ? declarator
    : undefined;
}

/** A string the node spells, with `INTERPOLATION` for each template expression. */
function literal(references: References, node: Node | null | undefined): string | undefined {
  if (!node) return;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral")
    return node.quasis.map((part) => part.value.cooked ?? "").join(INTERPOLATION);
  const declaration = constant(references, node);
  if (declaration && declaration.start < node.start) return literal(references, declaration.init);
}

/** The `fs` function a callee names: `writeFileSync` or `fs.writeFile`. */
function fsFunction(references: References, callee: Expression): string | undefined {
  const def = binding(references, callee.type === "MemberExpression" ? callee.object : callee);
  if (
    def?.type !== "ImportBinding" ||
    def.parent.type !== "ImportDeclaration" ||
    def.parent.importKind === "type" ||
    !FS_MODULES.test(def.parent.source.value)
  )
    return;
  if (def.node.type === "ImportSpecifier" && callee.type === "Identifier")
    return def.node.importKind !== "type"
      ? def.node.imported.type === "Identifier"
        ? def.node.imported.name
        : def.node.imported.value
      : undefined;
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    (def.node.type === "ImportNamespaceSpecifier" || def.node.type === "ImportDefaultSpecifier")
  )
    return callee.property.name;
}

/** What one `trace` call models while it runs a hook or helper body. */
interface TraceState {
  analysis: Analysis;
  callback: TracedFunction;
  /** The hook `callback` is, or undefined for a helper. */
  hook: string | undefined;
  /** Contents written to each path, or undefined when not a static string. */
  writes: Map<HandlerPath, string | undefined>;
  /** The path each parameter or const holds. */
  values: Map<Node, HandlerPath>;
  /** Functions being traced, so recursion stops. */
  active: Set<Node>;
  /** Handler paths in `config.nitro.handlers`. */
  registered: Set<HandlerPath>;
  /** Handler paths in the `nitro.handlers` of the config the hook returns. */
  returned: Set<HandlerPath>;
  /** Config reads that the trace models, so they do not let the config escape. */
  modeledConfigReads: Set<Node>;
  /** The config reaches code the trace does not model. */
  configMayEscape: boolean;
  nitroState: ValueState;
  handlersState: ValueState;
}

/**
 * Runs a hook or helper body over the statements it models and returns the path its call
 * evaluates to. Adds the imports of each generated file the hook registers to `analysis.imports`.
 */
function trace(
  analysis: Analysis,
  callback: TracedFunction,
  writes: Map<HandlerPath, string | undefined>,
  values: Map<Node, HandlerPath>,
  active: Set<Node>,
  hook?: string,
): HandlerPath | undefined {
  if (!callback.body || callback.generator || active.has(callback)) return;
  active.add(callback);
  const state: TraceState = {
    analysis,
    callback,
    hook,
    writes,
    values,
    active,
    registered: new Set(),
    returned: new Set(),
    modeledConfigReads: new Set(),
    configMayEscape: false,
    nitroState: "unknown",
    handlersState: "unknown",
  };
  const value = run(state, callback.body);
  active.delete(callback);
  if (!state.configMayEscape) {
    for (const target of state.registered) state.returned.add(target);
  }
  addGeneratedImports(state);
  return value;
}

function addGeneratedImports(state: TraceState) {
  for (const target of state.returned) {
    const generated = state.writes.get(target);
    if (!generated) continue;
    const parsed = parseScriptResult("generated.ts", generated);
    const body = parsed.ast?.body;
    if (
      !body ||
      parsed.errors.length ||
      !body.some((node) => node.type === "ExportDefaultDeclaration")
    )
      continue;
    for (const node of body) {
      if (!isModuleReference(node) || isTypeOnlyModuleReference(node)) continue;
      const specifier = node.source?.value;
      if (specifier !== undefined && !specifier.includes(INTERPOLATION))
        state.analysis.imports.add(specifier);
    }
  }
}

function handlerPath(state: TraceState, node: Node | null | undefined): HandlerPath | undefined {
  const { references } = state.analysis;
  const def = binding(references, node);
  if (def?.type === "Parameter") return state.values.get(scopeNode(def.name));
  const declaration = constant(references, node);
  if (declaration && state.values.has(declaration.id)) return state.values.get(declaration.id);
  const text = literal(references, node);
  if (text !== undefined && !text.includes(INTERPOLATION) && text.length) return normalize(text);
}

function register(state: TraceState, handlers: readonly (Node | null)[], paths = state.registered) {
  for (const handler of handlers) {
    const target = handlerPath(state, objectProperty(handler, "handler"));
    if (target !== undefined) paths.add(target);
  }
}

function registerArray(state: TraceState, node: Node | undefined, paths = state.registered) {
  if (node?.type === "ArrayExpression") register(state, node.elements, paths);
}

function replaceHandlers(state: TraceState, node: Node | undefined, value = valueState(node)) {
  state.handlersState = value;
  state.registered.clear();
  registerArray(state, node);
}

function replaceNitroOptions(state: TraceState, node: Node | undefined) {
  state.nitroState = valueState(node);
  if (node?.type !== "ObjectExpression") {
    replaceHandlers(state, undefined);
    return;
  }
  const property = lastHandlersProperty(node);
  if (!property) replaceHandlers(state, undefined, "nullish");
  else if (
    property.type === "Property" &&
    !property.computed &&
    property.kind === "init" &&
    propertyName(property) === "handlers"
  )
    replaceHandlers(state, property.value);
  else replaceHandlers(state, undefined);
}

/** The last entry that may set `handlers`: a `handlers` or `__proto__` key, a spread or a computed key. */
function lastHandlersProperty(node: ObjectExpression) {
  return node.properties.findLast((entry) => {
    if (entry.type === "SpreadElement" || entry.computed) return true;
    const name = propertyName(entry);
    return name === "handlers" || name === "__proto__";
  });
}

/** Whether `node` reads the hook's first parameter, the Vite config. */
function isConfig(state: TraceState, node: Node | null | undefined): boolean {
  if (!state.hook) return false;
  const def = binding(state.analysis.references, node);
  return def?.type === "Parameter" && scopeNode(def.name) === state.callback.params.at(0);
}

/** The config node `node` reads `names` (outside in) from, as `config.nitro.handlers`. */
function configBase(
  state: TraceState,
  node: Node | null | undefined,
  names: readonly string[],
): Node | undefined {
  let current = node;
  for (const name of names) {
    if (!isMember(current, name)) return;
    current = current.object;
  }
  return current && isConfig(state, current) ? current : undefined;
}

function mutationTarget(node: Node) {
  if (node.type === "AssignmentExpression") return node.left;
  if (
    node.type === "UpdateExpression" ||
    (node.type === "UnaryExpression" && node.operator === "delete")
  )
    return node.argument;
}

/** Sets `configMayEscape` when the statement uses the config in a way the trace does not model. */
function checkConfigUses(state: TraceState, statement: Node | null | undefined) {
  if (!state.hook || state.configMayEscape || !statement) return;
  const { references } = state.analysis;
  walk(statement, (node) => {
    if (state.configMayEscape) return;
    if (isConfig(state, callReceiver(node))) {
      state.configMayEscape = true;
      return;
    }
    if (node.type === "MemberExpression") {
      const key = identifierOrStringKey(node.property, node.computed);
      if (key !== undefined && !CONFIG_RUNTIME_KEYS.has(key))
        state.modeledConfigReads.add(node.object);
    }
    if (
      node.type === "VariableDeclarator" &&
      node.init &&
      node.id.type === "ObjectPattern" &&
      node.id.properties.every((property) => {
        if (property.type !== "Property") return false;
        const key = identifierOrStringKey(property.key, property.computed);
        return key !== undefined && !CONFIG_RUNTIME_KEYS.has(key);
      })
    )
      state.modeledConfigReads.add(node.init);
    if (node.type !== "Identifier" || state.modeledConfigReads.has(node)) return;
    const defs = references.get(node)?.resolved?.defs;
    const firstParameter = state.callback.params.at(0);
    if (defs?.some((def) => def.type === "Parameter" && scopeNode(def.name) === firstParameter))
      state.configMayEscape = true;
  });
  state.modeledConfigReads.clear();
}

function traceExpression(
  state: TraceState,
  node: Node | null | undefined,
  awaited = false,
  discarded = false,
): HandlerPath | undefined {
  if (node?.type === "AwaitExpression")
    return traceExpression(state, node.argument, true, discarded);
  if (node?.type === "CallExpression") {
    if (!recordWriteOrRegistration(state, node, awaited)) {
      const helper = calledHelper(state, node, awaited);
      if (helper) return traceHelper(state, node, helper);
    }
  } else if (discarded && node && !applyConfigMutation(state, node)) return;
  return handlerPath(state, node);
}

/** Records an `fs` write or a `config.nitro.handlers.push(...)`; false for any other call. */
function recordWriteOrRegistration(
  state: TraceState,
  node: CallExpression,
  awaited: boolean,
): boolean {
  const { references } = state.analysis;
  const method = fsFunction(references, node.callee);
  if (method === "writeFileSync" || (method === "writeFile" && awaited)) {
    const dest = handlerPath(state, node.arguments.at(0));
    if (dest !== undefined) state.writes.set(dest, literal(references, node.arguments.at(1)));
    return true;
  }
  const callee = node.callee;
  const config =
    isMember(callee, "push") || isMember(callee, "unshift")
      ? configBase(state, callee.object, HANDLERS_PATH)
      : undefined;
  if (!config) return false;
  state.modeledConfigReads.add(config);
  register(state, node.arguments);
  return true;
}

/** The function a call runs, when the trace can follow it. */
function calledHelper(
  state: TraceState,
  node: CallExpression,
  awaited: boolean,
): TracedFunction | undefined {
  const { references } = state.analysis;
  const def = binding(references, node.callee);
  const helper =
    def?.type === "FunctionName" ? scopeNode(def.node) : constant(references, node.callee)?.init;
  if (
    (helper?.type === "FunctionDeclaration" ||
      helper?.type === "FunctionExpression" ||
      helper?.type === "ArrowFunctionExpression") &&
    (!helper.async || awaited)
  )
    return helper;
}

function traceHelper(state: TraceState, node: CallExpression, helper: TracedFunction) {
  const args = new Map(state.values);
  for (const [index, parameter] of helper.params.entries()) {
    const value = handlerPath(state, node.arguments.at(index));
    if (parameter.type === "Identifier" && value !== undefined) args.set(parameter, value);
  }
  return trace(state.analysis, helper, state.writes, args, state.active);
}

/**
 * Applies an assignment, update or `delete` of `config.nitro` or `config.nitro.handlers`.
 * False when a logical assignment is known to be skipped.
 */
function applyConfigMutation(state: TraceState, node: Node): boolean {
  if (state.configMayEscape) return true;
  const target = mutationTarget(node);
  const nitroConfig = configBase(state, target, NITRO_PATH);
  const config = nitroConfig ?? configBase(state, target, HANDLERS_PATH);
  if (!config) return true;
  state.modeledConfigReads.add(config);
  let replacement: Expression | undefined;
  if (node.type === "AssignmentExpression") {
    const taken =
      node.operator === "="
        ? true
        : logicalAssignment(node.operator, nitroConfig ? state.nitroState : state.handlersState);
    if (taken === false) return false;
    if (taken) replacement = node.right;
  }
  if (nitroConfig) replaceNitroOptions(state, replacement);
  else replaceHandlers(state, replacement);
  return true;
}

function result(state: TraceState, node: Expression | null) {
  if (state.hook === "config")
    registerArray(state, objectProperty(objectProperty(node, "nitro"), "handlers"), state.returned);
  const value = traceExpression(state, node);
  checkConfigUses(state, node);
  return value;
}

function run(state: TraceState, body: FunctionBody | Expression): HandlerPath | undefined {
  if (body.type !== "BlockStatement") return result(state, body);
  for (const statement of body.body) {
    if (statement.type === "ReturnStatement") return result(state, statement.argument);
    if (statement.type === "ExpressionStatement")
      traceExpression(state, statement.expression, false, true);
    if (statement.type === "VariableDeclaration") {
      for (const declaration of statement.declarations) {
        const value = traceExpression(state, declaration.init);
        if (statement.kind === "const" && declaration.id.type === "Identifier")
          state.values.set(declaration.id, value ?? {});
      }
    }
    checkConfigUses(state, statement);
  }
}

function isMember(node: Node | null | undefined, name: string): node is MemberExpression {
  return (
    node?.type === "MemberExpression" &&
    identifierOrStringKey(node.property, node.computed) === name
  );
}

function callReceiver(node: Node): Expression | undefined {
  const callee =
    node.type === "CallExpression"
      ? node.callee
      : node.type === "TaggedTemplateExpression"
        ? node.tag
        : undefined;
  const unwrapped = unwrapExpression(callee, CALLEE_WRAPPERS);
  return unwrapped?.type === "MemberExpression" ? unwrapped.object : undefined;
}

// Unlike core `propertyKey`, a computed template literal (`` [`nitro`] ``) is no static key here.
function identifierOrStringKey(node: Node, computed: boolean): string | undefined {
  if (!computed && node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
}

function esmExportTarget(target: unknown): string | null | undefined {
  if (typeof target === "string" || target === null) return target;
  if (!target || typeof target !== "object" || Array.isArray(target)) return null;
  for (const [condition, branch] of Object.entries(target)) {
    if (condition === "types" || condition.startsWith("types@") || condition === "require")
      continue;
    if (condition !== "import" && condition !== "default") return null;
    const selected = esmExportTarget(branch);
    if (selected !== undefined) return selected;
  }
}

function selfExportSource(
  ctx: RuleContext,
  owner: OwningPackage,
  specifier: string,
): string | undefined {
  const prefix = `${owner.manifest.name}/`;
  if (!specifier.startsWith(prefix)) return;
  const exports = owner.manifest.exports;
  if (!isRecord(exports)) return;
  const target = esmExportTarget(exports[`./${specifier.slice(prefix.length)}`]);
  if (typeof target !== "string" || !target.startsWith("./")) return;
  const built = target.match(/^\.\/dist\/(.+)\.[cm]?js$/)?.[1];
  return sourceFile(ctx, resolve(owner.dir, built ? `src/${built}.js` : target));
}
