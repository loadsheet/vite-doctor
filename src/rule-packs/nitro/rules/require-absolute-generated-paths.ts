import type {
  ArrayExpressionElement,
  ArrowFunctionExpression,
  CallExpression,
  Class,
  Expression,
  Function as FunctionNode,
} from "oxc-parser";
import { isAbsolute, relative, resolve } from "pathe";
import type { RuleContext } from "../../../core/index.js";
import {
  fileScriptScope,
  type ScopeReference,
  type ScopeVariable,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import { nitroServerFile } from "./server-layout.js";
import { readStaticConfigOptions, staticOptionValue } from "./nitro-static-config.js";
import { createRule, isNitroServerFile, report, sourceForNode } from "./shared.js";
import { isFunction } from "./nitro-handlers.js";
import {
  parentOf,
  propertyIdentifier,
  patternNames,
  propertyKey,
  scopeNode,
  staticString,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";

const RULE_ID = "nitro/config/require-absolute-generated-paths";
const NUXT_KIT_SOURCES = new Set(["@nuxt/kit", "nuxt/kit"]);

// Files that register Nitro handlers for someone else: Vite plugins, Nuxt modules, Nitro modules.
const INTEGRATION_SOURCE_RE =
  /^(?:vite|nitro|nitropack|@nuxt\/kit|nuxt\/kit|@nuxt\/schema)(?:\/|$)/;

const KIT_PLUGIN_METHODS = new Set(["addPlugin", "addServerPlugin"]);
const KIT_FACTORIES = new Set(["createNitroServerKit", "createNitroConfigKit"]);
const STRAIGHT_LINE_STATEMENTS = new Set([
  "VariableDeclaration",
  "ExpressionStatement",
  "FunctionDeclaration",
  "EmptyStatement",
]);
const PATH_MODULES = new Set(["node:path", "path", "pathe"]);
const FS_MODULES = new Set(["node:fs", "node:fs/promises", "fs", "fs/promises"]);
const HANDLER_SHAPE_KEYS = new Set(["route", "middleware", "method", "lazy"]);
const CONFIG_FILE_RE = /(?:^|\/)(?:nuxt|nitro|vite|vitest|app)\.config\.[cm]?[jt]s$/;
const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;
// App and server runtime directories, relative to the workspace package that owns the file.
const RUNTIME_DIR_RE =
  /^(?:app\/)?(?:api|components|composables|layouts|middleware|pages|plugins|routes|server)\//;

type Identifier = NodeOf<"Identifier">;
type FunctionLike = FunctionNode | ArrowFunctionExpression;
type ScopeDefinition = ScopeVariable["defs"][number];
interface Declaration {
  name: string;
  scope: Node | undefined;
}
interface StringBinding extends Declaration {
  value: Node;
}
/** An `addPlugin(path)` or `addServerPlugin(path)` call on a kit object. */
interface KitCall {
  call: CallExpression;
  receiver: Expression;
  path: CallExpression["arguments"][number];
}

export const requireAbsoluteGeneratedPaths = createRule({
  meta: {
    id: RULE_ID,
    title: "Register Nitro handlers and plugins with absolute paths",
    category: "modules",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nitro.build/config#handlers",
    requires: { script: true },
    activationScope: "workspace",
    prefilter: { names: ["handler", "plugins", "addPlugin", "addServerPlugin"] },
  },
  create(ctx) {
    const path = ctx.file.relativePath.replace(/\\/g, "/");
    if (CONFIG_FILE_RE.test(path) || TEST_FILE_RE.test(path)) return;
    if (isRuntimeFile(ctx, path)) return;
    let integration = false;
    const kitFunctions = new Set<string>();
    const kitNamespaces = new Set<string>();
    const strings: StringBinding[] = [];
    const declarations: Declaration[] = [];
    const kitCalls: KitCall[] = [];
    const calls: CallExpression[] = [];
    const declare = (name: string, node: Node) =>
      declarations.push({ name, scope: declarationScope(node) });
    const declareFunction = (node: FunctionNode | ArrowFunctionExpression) => {
      if (node.id?.name) declare(node.id.name, node);
      for (const parameter of node.params)
        for (const name of patternNames(parameter)) declare(name, parameter);
    };
    const candidates: Array<{ node: ArrayExpressionElement; kind: "handler" | "plugin" }> = [];
    const addPlugins = (elements: ArrayExpressionElement[]) => {
      for (const element of elements) candidates.push({ node: element, kind: "plugin" });
    };
    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (INTEGRATION_SOURCE_RE.test(source)) integration = true;
        if (!NUXT_KIT_SOURCES.has(source)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportSpecifier") kitFunctions.add(specifier.local.name);
          if (specifier.type === "ImportNamespaceSpecifier")
            kitNamespaces.add(specifier.local.name);
        }
      },
      VariableDeclarator(node) {
        for (const name of patternNames(node.id)) declare(name, node.id);
        const declaration = parentOf(node);
        if (
          node.id.type !== "Identifier" ||
          declaration?.type !== "VariableDeclaration" ||
          declaration.kind !== "const"
        )
          return;
        const value = unwrapExpression(node.init, TYPE_AND_PARENS);
        if (value && staticString(value) !== undefined)
          strings.push({ name: node.id.name, scope: lexicalScope(node), value });
      },
      FunctionDeclaration: declareFunction,
      FunctionExpression: declareFunction,
      ArrowFunctionExpression: declareFunction,
      // The visitor types this handler's node as never: oxc's Class covers both class node types.
      ClassDeclaration(node: Class) {
        if (node.id?.name) declare(node.id.name, node);
      },
      CatchClause(node) {
        if (node.param) for (const name of patternNames(node.param)) declare(name, node.param);
      },
      ObjectExpression(node) {
        const handler = node.properties.find((property) => propertyKeyName(property) === "handler");
        if (handler?.type !== "Property") return;
        if (
          !node.properties.some((property) =>
            HANDLER_SHAPE_KEYS.has(propertyKeyName(property) ?? ""),
          )
        )
          return;
        if (isKitHelperArgument(node, kitFunctions, kitNamespaces)) return;
        candidates.push({ node: handler.value, kind: "handler" });
      },
      CallExpression(node) {
        calls.push(node);
        const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
        if (callee.type !== "MemberExpression" || callee.computed) return;
        if (KIT_PLUGIN_METHODS.has(callee.property.name)) {
          const path = node.arguments.at(0);
          if (path)
            kitCalls.push({
              call: node,
              receiver: unwrapExpression(callee.object, TYPE_AND_PARENS),
              path,
            });
          return;
        }
        if (callee.property.name !== "push" && callee.property.name !== "unshift") return;
        const target = unwrapExpression(callee.object, TYPE_AND_PARENS);
        if (target.type !== "MemberExpression" || propertyIdentifier(target) !== "plugins") return;
        if (!isNitroOptions(target.object)) return;
        addPlugins(node.arguments);
      },
      AssignmentExpression(node) {
        const target = unwrapExpression(node.left, TYPE_AND_PARENS);
        const value = unwrapExpression(node.right, TYPE_AND_PARENS);
        if (target.type !== "MemberExpression" || target.computed) return;
        if (target.property.name !== "plugins" || value.type !== "ArrayExpression") return;
        if (!isNitroOptions(target.object)) return;
        addPlugins(value.elements);
      },
      Property(node) {
        const value = unwrapExpression(node.value, TYPE_AND_PARENS);
        if (propertyKeyName(node) !== "plugins" || value.type !== "ArrayExpression") return;
        // An array value rules out a pattern property, so the parent is an object literal.
        const object = parentOf(node);
        if (object?.type !== "ObjectExpression") return;
        const owner = parentOf(outerExpression(object));
        if (owner?.type !== "Property" || propertyKeyName(owner) !== "nitro") return;
        addPlugins(value.elements);
      },
      "Program:exit"() {
        if (!integration) return;
        if (kitCalls.length) reportKitPaths(ctx, kitCalls, calls);
        for (const { node, kind } of candidates) {
          const value = unwrapExpression(node, TYPE_AND_PARENS);
          // A name declared more than once may resolve to another scope's value, so skip it.
          const literal =
            value?.type === "Identifier"
              ? resolveBinding(value, strings, declarations)?.value
              : value;
          const text = staticString(literal);
          if (!value || text === undefined || !isRelativeFilePath(text)) continue;
          reportPath(ctx, value, text, kind);
        }
      },
    };
  },
});

function reportPath(ctx: RuleContext, node: Node, text: string, kind: "handler" | "plugin") {
  const raw = sourceForNode(node, ctx.file.text);
  const base =
    "Nitro resolves registered paths against its project root, not against this file or the directory the file was written to";
  report(
    ctx,
    node,
    RULE_ID,
    ctx.severity,
    "modules",
    `This Nitro ${kind} is registered with the relative path ${JSON.stringify(text)}. ${base}, so the path breaks when those differ.`,
    `Register an absolute path: resolve it from the same root you write the file to, such as resolve(root, ${raw}), or from this package with createResolver(import.meta.url).resolve(${raw}).`,
  );
}

/** Scope facts the kit check reads. Keys are start offsets, which scope and visitor nodes share. */
interface KitScope {
  /** Value references by identifier start. */
  references: Map<number, ScopeReference>;
  /** Call sites of each local helper, by the helper's start. */
  callers: Map<number, CallExpression[]>;
  /** Helpers whose every reference is a direct call or their declaration, by start. */
  trackedHelpers: Set<number>;
}

/** A `writeFile(resolve(root, path))` call, keyed by `path` in `collectWrites`. */
interface GeneratedWrite {
  root: Node | null | undefined;
  site: CallExpression;
  pathBinding: ScopeDefinition | undefined;
}

/**
 * Reports kit registrations of a path some write in this file put under another root than the
 * one Nitro loads it from.
 */
function reportKitPaths(ctx: RuleContext, kitCalls: KitCall[], calls: CallExpression[]) {
  const scope = fileScriptScope(ctx);
  if (!scope) return;
  const state = kitScope(scope, calls);
  const writes = collectWrites(state, calls);
  for (const kitCall of kitCalls) {
    const path = misplacedRegistration(state, kitCall, writes);
    if (path) reportPath(ctx, path.value, path.text, "plugin");
  }
}

function kitScope(scope: ScriptScope, calls: CallExpression[]): KitScope {
  const state: KitScope = { references: new Map(), callers: new Map(), trackedHelpers: new Set() };
  for (const reference of scope.references.values())
    if (reference.isValueReference) state.references.set(reference.identifier.range[0], reference);

  const directCalls = new Set<number>();
  for (const call of calls) {
    const callee = unwrapExpression(call.callee, TYPE_AND_PARENS);
    const helper = localHelper(definition(state, callee));
    if (!helper) continue;
    directCalls.add(callee.start);
    if (helper.generator && callExecution(call).statement?.type === "ExpressionStatement") continue;
    const sites = state.callers.get(helper.start) ?? [];
    sites.push(call);
    state.callers.set(helper.start, sites);
  }

  for (const variable of scope.scopeManager.variables) {
    const helper = variable.defs.length === 1 ? localHelper(variable.defs.at(0)) : undefined;
    if (
      helper &&
      variable.references.every(
        (reference) => reference.init || directCalls.has(reference.identifier.range[0]),
      )
    )
      state.trackedHelpers.add(helper.start);
  }
  return state;
}

/** The single definition of a name that is never reassigned. */
function definition(state: KitScope, node: Node | null | undefined): ScopeDefinition | undefined {
  if (node?.type !== "Identifier") return undefined;
  const variable = state.references.get(node.start)?.resolved;
  if (variable?.defs.length !== 1) return undefined;
  if (variable.references.some((reference) => reference.isWrite() && !reference.init))
    return undefined;
  return variable.defs.at(0);
}

/** The initializer of a `const` the node names, or the node itself. */
function constValue(state: KitScope, node: Node | null | undefined): Node | null | undefined {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  const def = definition(state, value);
  return def?.type === "Variable" &&
    def.parent.kind === "const" &&
    def.node.id.type === "Identifier"
    ? unwrapExpression(scopeNode(def.node.init), TYPE_AND_PARENS)
    : value;
}

function importedFunction(state: KitScope, node: Node) {
  const def = definition(state, unwrapExpression(node, TYPE_AND_PARENS));
  if (
    def?.type !== "ImportBinding" ||
    def.parent.type !== "ImportDeclaration" ||
    def.parent.importKind === "type" ||
    def.node.type !== "ImportSpecifier" ||
    def.node.importKind === "type"
  )
    return undefined;
  const { imported } = def.node;
  return {
    name: imported.type === "Identifier" ? imported.name : imported.value,
    source: def.parent.source.value,
  };
}

function isParameter(def: ScopeDefinition | undefined) {
  return def?.type === "Parameter" && def.node.params.includes(def.name);
}

/** The parameter a kit config is, directly or as the one spread of `c ? {} : { ...config }`. */
function configParameter(state: KitScope, config: Node | null | undefined) {
  const input =
    config?.type === "ConditionalExpression" ? conditionalSpread(state, config) : config;
  const def = definition(state, input);
  return isParameter(def) ? def : undefined;
}

function conditionalSpread(state: KitScope, config: NodeOf<"ConditionalExpression">) {
  const consequent = constValue(state, config.consequent);
  const alternate = constValue(state, config.alternate);
  if (consequent?.type !== "ObjectExpression" || alternate?.type !== "ObjectExpression")
    return undefined;
  const filled =
    consequent.properties.length === 0
      ? alternate
      : alternate.properties.length === 0
        ? consequent
        : undefined;
  const spread = filled?.properties.length === 1 ? filled.properties.at(0) : undefined;
  return spread?.type === "SpreadElement"
    ? unwrapExpression(spread.argument, TYPE_AND_PARENS)
    : undefined;
}

/** The function a local `function` declaration or `const` initializer defines. */
function localHelper(def: ScopeDefinition | undefined): FunctionLike | undefined {
  let helper: Node | null | undefined;
  if (def?.type === "FunctionName" && def.node.type === "FunctionDeclaration")
    helper = scopeNode(def.node);
  else if (
    def?.type === "Variable" &&
    def.parent.kind === "const" &&
    def.node.id.type === "Identifier"
  )
    helper = unwrapExpression(scopeNode(def.node.init), TYPE_AND_PARENS);
  return isFunction(helper) ? helper : undefined;
}

/**
 * Whether `writer` runs before `registration`: in the same function, or through tracked helper
 * calls. "unknown" when a call chain leaves what this file can follow.
 */
function writeRelationship(
  state: KitScope,
  writer: CallExpression,
  registration: CallExpression,
): "related" | "unrelated" | "unknown" {
  const registrationOwner = generationOwner(registration);
  const pending = [{ site: writer, proven: true }];
  const seen = new Map<Node, boolean>();
  let uncertain = false;
  for (const { site, proven } of pending) {
    if (seen.get(site) === true || (seen.has(site) && !proven)) continue;
    seen.set(site, proven);
    const direct = site === writer;
    const owner = generationOwner(site);
    if (owner === registrationOwner) {
      if (proven && finishesBefore(site, direct, registration)) return "related";
      uncertain = true;
      continue;
    }
    if (!isFunction(owner)) {
      uncertain = true;
      continue;
    }
    if (!state.trackedHelpers.has(owner.start) || helperIsExported(owner)) uncertain = true;
    const executes = proven && runsOnCall(owner, site, direct);
    for (const caller of state.callers.get(owner.start) ?? [])
      pending.push({ site: caller, proven: executes });
  }
  return uncertain ? "unknown" : "unrelated";
}

/** Whether `site` is a statement that completes before `registration` in an enclosing block. */
function finishesBefore(site: CallExpression, direct: boolean, registration: CallExpression) {
  const { statement, awaited } = callExecution(site);
  const block = parentOf(statement);
  return (
    (direct || awaited) &&
    statement?.type === "ExpressionStatement" &&
    (block?.type === "BlockStatement" || block?.type === "Program") &&
    site.start < registration.start &&
    isWithin(registration, block)
  );
}

/** Whether every call of `owner` completes `site`: the body, or a straight-line statement in it. */
function runsOnCall(owner: FunctionLike, site: CallExpression, direct: boolean) {
  if (owner.generator) return false;
  const { expression, statement, awaited } = callExecution(site);
  if (expression === owner.body) return true;
  const { body } = owner;
  if (!statement || body?.type !== "BlockStatement" || parentOf(statement) !== body) return false;
  if (!direct && !awaited && statement.type !== "ReturnStatement") return false;
  return body.body
    .slice(0, body.body.indexOf(statement))
    .every((previous) => STRAIGHT_LINE_STATEMENTS.has(previous.type));
}

/** File writes to `resolve(root, path)` with a relative static `path`, by that path. */
function collectWrites(state: KitScope, calls: CallExpression[]) {
  const writes = new Map<string, GeneratedWrite[]>();
  for (const call of calls) {
    const writer = importedFunction(state, call.callee);
    if (
      !writer ||
      !(
        (FS_MODULES.has(writer.source) && /^(?:writeFile|writeFileSync)$/.test(writer.name)) ||
        writer.name === "writeFileIfChanged"
      )
    )
      continue;
    const dest = constValue(state, call.arguments.at(0));
    if (dest?.type !== "CallExpression" || dest.arguments.length !== 2) continue;
    const resolver = importedFunction(state, dest.callee);
    if (resolver?.name !== "resolve" || !PATH_MODULES.has(resolver.source)) continue;
    const writtenPath = unwrapExpression(dest.arguments.at(1), TYPE_AND_PARENS);
    const text = staticString(constValue(state, writtenPath));
    if (text === undefined || !isRelativeFilePath(text)) continue;
    const matches = writes.get(text) ?? [];
    matches.push({
      root: constValue(state, dest.arguments.at(0)),
      site: call,
      pathBinding: definition(state, writtenPath),
    });
    writes.set(text, matches);
  }
  return writes;
}

/** The path a kit factory's `addPlugin` loads from another root than the one it was written to. */
function misplacedRegistration(
  state: KitScope,
  { call: registration, receiver, path }: KitCall,
  writes: Map<string, GeneratedWrite[]>,
) {
  if (receiver.type !== "Identifier") return undefined;
  const value = unwrapExpression(path, TYPE_AND_PARENS);
  const text = staticString(constValue(state, value));
  if (text === undefined) return undefined;
  const matches = writes.get(text);
  if (!matches) return undefined;

  const init = constValue(state, receiver);
  const call =
    init?.type === "AwaitExpression" ? unwrapExpression(init.argument, TYPE_AND_PARENS) : init;
  if (call?.type !== "CallExpression") return undefined;
  const factory = importedFunction(state, call.callee);
  if (!factory || NUXT_KIT_SOURCES.has(factory.source) || !KIT_FACTORIES.has(factory.name))
    return undefined;

  const config = constValue(state, call.arguments.at(0));
  const misplaced =
    config?.type === "ObjectExpression"
      ? writtenOutsideRootDir(state, config, text, matches, registration)
      : writtenUnderOtherParameter(state, config, value, matches, generationOwner(registration));
  return misplaced ? { value, text } : undefined;
}

/**
 * With `{ rootDir: "/abs" }`: a related write put the file under another absolute root, and no
 * write that may run first put it where Nitro looks.
 */
function writtenOutsideRootDir(
  state: KitScope,
  config: NodeOf<"ObjectExpression">,
  text: string,
  matches: GeneratedWrite[],
  registration: CallExpression,
) {
  if (config.properties.some((prop) => prop.type !== "Property" || prop.computed)) return false;
  const rootOptions = config.properties.filter((prop) => propertyKeyName(prop) === "rootDir");
  const rootOption = rootOptions.length === 1 ? rootOptions.at(0) : undefined;
  if (rootOption?.type !== "Property") return false;
  const nitroRoot = staticString(constValue(state, rootOption.value));
  if (!nitroRoot || !isAbsolute(nitroRoot)) return false;
  const loadedPath = resolve(nitroRoot, text);
  let related = false;
  for (const write of matches) {
    const relationship = writeRelationship(state, write.site, registration);
    if (relationship === "unrelated") continue;
    const writeRoot = staticString(write.root);
    if (!writeRoot || !isAbsolute(writeRoot) || resolve(writeRoot, text) === loadedPath)
      return false;
    if (relationship === "related") related = true;
  }
  return related;
}

/**
 * With a config parameter: every related write resolves from a root parameter (or its `.root`)
 * other than the config, which Nitro would take its root from.
 */
function writtenUnderOtherParameter(
  state: KitScope,
  config: Node | null | undefined,
  value: Node,
  matches: GeneratedWrite[],
  owner: Node,
) {
  const configDef = configParameter(state, config);
  if (!configDef) return false;
  const pathBinding = definition(state, value);
  const localWrites = matches.filter((write) => generationOwner(write.site) === owner);
  const related = localWrites.length
    ? localWrites
    : matches.filter((write) => pathBinding !== undefined && write.pathBinding === pathBinding);
  if (related.length === 0 || (localWrites.length === 0 && related.length !== 1)) return false;
  return related.every(({ root }) => {
    const input =
      root?.type === "MemberExpression" && !root.computed && root.property.name === "root"
        ? root.object
        : root;
    const rootDef = definition(state, input);
    return isParameter(rootDef) && rootDef !== configDef;
  });
}

function isRuntimeFile(ctx: RuleContext, path: string) {
  if (RUNTIME_DIR_RE.test(packageRelativePath(ctx, path)) || isNitroServerFile(ctx)) return true;
  if (ctx.project.framework !== "nuxt") return false;
  // Configured Nuxt serverDir, srcDir and appDir move runtime code away from the default paths.
  const file = resolve(ctx.project.root, ctx.file.path);
  if (nitroServerFile(ctx, file)) return true;
  const packageRoot = resolve(ctx.project.root, owningPackagePrefix(ctx, path));
  const srcDir = staticOptionValue(
    readStaticConfigOptions(ctx, "nuxt"),
    (option) => option.join(".") === "srcDir",
  );
  const appDirs = [
    ctx.project.nuxt?.appDir,
    typeof srcDir === "string" ? resolve(ctx.project.root, srcDir) : undefined,
  ];
  // An app directory that is the project or package root itself says nothing about the file.
  return appDirs.some(
    (dir) => dir && dir !== ctx.project.root && dir !== packageRoot && isInside(dir, file),
  );
}

function lexicalScope(node: Node): Node | undefined {
  let current = parentOf(node);
  while (current) {
    if (
      current.type === "Program" ||
      current.type === "BlockStatement" ||
      current.type === "FunctionDeclaration" ||
      current.type === "FunctionExpression" ||
      current.type === "ArrowFunctionExpression" ||
      current.type === "CatchClause" ||
      current.type === "ForStatement" ||
      current.type === "ForInStatement" ||
      current.type === "ForOfStatement"
    )
      return current;
    current = parentOf(current);
  }
  return undefined;
}

function declarationScope(node: Node): Node | undefined {
  // `var` bindings belong to the containing function or program, even when
  // declared inside a block or loop lexical environment.
  const declarator = node.type === "VariableDeclarator" ? node : parentOf(node);
  const declaration = parentOf(declarator);
  if (declaration?.type === "VariableDeclaration" && declaration.kind === "var")
    return functionScope(node);
  return lexicalScope(node);
}

function functionScope(node: Node): Node | undefined {
  let current = parentOf(node);
  while (current) {
    if (current.type === "Program" || isFunction(current)) return current;
    current = parentOf(current);
  }
  return undefined;
}

function scopeDepth(scope: Node | undefined) {
  let depth = 0;
  for (let current = scope; current; current = lexicalScope(current)) depth++;
  return depth;
}

function isScopeInside(scope: Node | undefined, ancestor: Node | undefined) {
  for (let current = scope; current; current = lexicalScope(current))
    if (current === ancestor) return true;
  return ancestor === undefined;
}

function callExecution(call: Node) {
  const inner = outerExpression(call);
  const wrapper = parentOf(inner);
  const awaited = wrapper?.type === "AwaitExpression";
  const expression = awaited ? outerExpression(wrapper) : inner;
  const parent = parentOf(expression);
  const statement =
    parent?.type === "ExpressionStatement" || parent?.type === "ReturnStatement"
      ? parent
      : undefined;
  return { expression, statement, awaited };
}

function isWithin(node: Node, ancestor: Node) {
  for (let current: Node | undefined = node; current; current = parentOf(current))
    if (current === ancestor) return true;
  return false;
}

function helperIsExported(node: Node) {
  const parent = parentOf(outerExpression(node));
  const declaration = parent?.type === "VariableDeclarator" ? parentOf(parentOf(parent)) : parent;
  return (
    declaration?.type === "ExportNamedDeclaration" ||
    declaration?.type === "ExportDefaultDeclaration"
  );
}

/** The function a node runs in, or the root (Program) outside any function. */
function generationOwner(node: Node): Node {
  let owner = node;
  for (let parent = parentOf(owner); parent && !isFunction(owner); parent = parentOf(owner))
    owner = parent;
  return owner;
}

function resolveBinding<T extends Declaration>(
  value: Identifier,
  bindings: T[],
  declarations: Declaration[],
): T | undefined {
  const scope = lexicalScope(value);
  const visible = declarations.filter(
    (item) => item.name === value.name && isScopeInside(scope, item.scope),
  );
  if (!visible.length) return undefined;
  const nearest = Math.max(...visible.map((item) => scopeDepth(item.scope)));
  if (visible.filter((item) => scopeDepth(item.scope) === nearest).length !== 1) return undefined;
  return bindings.find(
    (item) =>
      item.name === value.name &&
      item.scope &&
      scopeDepth(item.scope) === nearest &&
      isScopeInside(scope, item.scope),
  );
}

// Unlike nitro-config's copy, `..` (the parent of `directory`) counts as inside.
function isInside(directory: string, file: string) {
  const path = relative(directory, file);
  return Boolean(path) && !path.startsWith("../") && !isAbsolute(path);
}

function packageRelativePath(ctx: RuleContext, path: string) {
  return path.slice(owningPackagePrefix(ctx, path).length);
}

function owningPackagePrefix(ctx: RuleContext, path: string) {
  let owner = "";
  for (const item of ctx.project.workspacePackages ?? []) {
    const root = item.root === "." ? "" : `${item.root.replace(/\\/g, "/")}/`;
    if (root.length > owner.length && path.startsWith(root)) owner = root;
  }
  return owner;
}

function isRelativeFilePath(value: string) {
  if (value.startsWith("./handlers/") || value.startsWith("./plugins/")) return false;
  return value.startsWith("./") || value.startsWith("../") || /^\.[\w-]+[\\/]/.test(value);
}

const EXPRESSION_WRAPPERS: ReadonlySet<string> = TYPE_AND_PARENS;

/** The static key of a non-computed object property; a computed key has none. */
function propertyKeyName(property: Node): string | undefined {
  if (property.type !== "Property" || property.computed) return undefined;
  return propertyKey(property.key, false);
}

function isKitHelperArgument(node: Node, kitFunctions: Set<string>, kitNamespaces: Set<string>) {
  let parent = parentOf(outerExpression(node));
  if (parent?.type === "ArrayExpression") parent = parentOf(outerExpression(parent));
  if (parent?.type !== "CallExpression") return false;
  const callee = unwrapExpression(parent.callee, TYPE_AND_PARENS);
  if (callee.type === "Identifier") return kitFunctions.has(callee.name);
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    kitNamespaces.has(callee.object.name)
  );
}

// Unlike no-request-data-in-module-state's copy, climbs every type or paren wrapper above `node`.
function outerExpression(node: Node): Node {
  let current = node;
  for (
    let parent = parentOf(current);
    parent && EXPRESSION_WRAPPERS.has(parent.type);
    parent = parentOf(current)
  )
    current = parent;
  return current;
}

function isNitroOptions(node: Expression): boolean {
  let current = unwrapExpression(node, TYPE_AND_PARENS);
  for (;;) {
    const name =
      current.type === "MemberExpression"
        ? propertyIdentifier(current)
        : current.type === "Identifier"
          ? current.name
          : undefined;
    if (name && /nitro/i.test(name)) return true;
    if (current.type !== "MemberExpression") return isNitroConfigHookParameter(current);
    current = unwrapExpression(current.object, TYPE_AND_PARENS);
  }
}

function isNitroConfigHookParameter(identifier: Node): boolean {
  if (identifier.type !== "Identifier") return false;
  for (let current = parentOf(identifier); current; current = parentOf(current)) {
    const first =
      current.type === "ArrowFunctionExpression" || current.type === "FunctionExpression"
        ? current.params.at(0)
        : undefined;
    if (first?.type === "Identifier" && first.name === identifier.name) {
      const call = parentOf(current);
      return (
        call?.type === "CallExpression" &&
        call.arguments.at(1) === current &&
        staticString(call.arguments.at(0)) === "nitro:config"
      );
    }
  }
  return false;
}
