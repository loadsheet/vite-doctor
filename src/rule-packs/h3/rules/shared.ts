import type { Expression, Program } from "oxc-parser";
import {
  codeForRuleId,
  diagnosticForCode,
  type DoctorSeverity,
  type RuleContext,
} from "../../../core/index.js";
import {
  isNode,
  memberName,
  parentOf,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
  type WrapperSet,
  type WrapperType,
} from "../../../core/ast.js";
import { nearestFunctionOrProgram as coreNearestFunctionOrProgram } from "../../../core/rule-authoring.js";
import { doctorInternalDiagnostics } from "../../../core/internal-diagnostic-handles.js";
import {
  fileScriptScope,
  perFile,
  type ScopeReference,
  type ScopeVariable,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import {
  isNitroMiddlewareFile,
  isNitroRouteFile,
  isNitroServerFile,
} from "../../../core/internal/server-files.js";
import { diagnosticCodesByRuleId, diagnostics } from "../diagnostics.js";

export type { FunctionNode };

export { createRule } from "../../../core/index.js";
export { sourceForNode, walkScriptLocal } from "../../../core/rule-authoring.js";
// oxlint-disable-next-line no-restricted-imports -- tests/rule-packs/h3/shared-resolvers.test.ts imports `AnyNode` from here; no h3 source uses it.
export type { AnyNode } from "../../../core/rule-authoring.js";
export { isNitroRouteFile, isNitroServerFile };

type Definition = ScopeVariable["defs"][number];

export function report(
  ctx: RuleContext,
  node: Node,
  ruleId: string,
  severity: DoctorSeverity,
  category: string,
  message: string,
  suggestion: string,
) {
  const code = codeForRuleId(diagnosticCodesByRuleId, ruleId);
  if (!code) throw doctorInternalDiagnostics.DOC0013({ ruleId });
  const diagnostic = diagnosticForCode(diagnostics, code);
  if (!diagnostic) throw doctorInternalDiagnostics.DOC0013({ ruleId, code });
  ctx.helpers.report(ctx, node, diagnostic({ why: message, fix: suggestion }), {
    ruleId,
    severity,
    category,
  });
}

// The wrappers h3 rules look through. Local: core's TYPE_PARENS_CHAIN also unwraps
// TSTypeAssertion (`<T>x`), which these rules never did.
export const H3_WRAPPERS: WrapperSet = new Set<WrapperType>([
  "ParenthesizedExpression",
  "TSNonNullExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "ChainExpression",
]);
// Local: the same wrappers plus AwaitExpression, and still no TSTypeAssertion.
const H3_WRAPPERS_AWAITED: WrapperSet = new Set<WrapperType>([...H3_WRAPPERS, "AwaitExpression"]);

export function unwrap<T extends Node | null | undefined>(node: T) {
  return unwrapExpression(node, H3_WRAPPERS);
}

/** Like `unwrap`, and `await x` gives `x`. */
export function unwrapAwaited<T extends Node | null | undefined>(node: T) {
  return unwrapExpression(node, H3_WRAPPERS_AWAITED);
}

export function isFunctionNode(node: Node | null | undefined): node is FunctionNode {
  return (
    node?.type === "ArrowFunctionExpression" ||
    node?.type === "FunctionExpression" ||
    node?.type === "FunctionDeclaration"
  );
}

// Core's nearestFunctionOrProgram returns `any`; this gives its result the node types.
export function nearestFunctionOrProgram(node: Node): FunctionNode | Program | null {
  const found: FunctionNode | Program | null = coreNearestFunctionOrProgram(node);
  return found;
}

/**
 * A property's static key: an identifier, or any literal, as in `{ 1: x }`. Local: core
 * propertyKey reads template literal keys and no number keys, which h3 rules do the other way.
 */
export function propertyKey(property: Node | null | undefined): string | null {
  if (property?.type !== "Property") return null;
  if (!property.computed && property.key.type === "Identifier") return property.key.name;
  return property.key.type === "Literal" ? String(property.key.value) : null;
}

/**
 * Scope analysis runs over the file's oxc AST, but scope-manager types its nodes as TSESTree
 * nodes. Both are the same objects, so this only picks the type the caller expects.
 */
export function scopeNode<T>(node: object): T {
  // Boundary: TSESTree and oxc node types differ, the objects do not.
  return node as T;
}

export function soleDefinition(variable: ScopeVariable | null | undefined): Definition | undefined {
  return variable?.defs.length === 1 ? variable.defs[0] : undefined;
}

/** The child nodes of `node`, in the visitor-key order scope analysis visits them. */
export function scopeChildren(scope: ScriptScope, node: Node): Node[] {
  const children: Node[] = [];
  for (const key of scope.visitorKeys[node.type] ?? []) {
    const child: unknown = Reflect.get(node, key);
    if (Array.isArray(child)) {
      for (const item of child) if (isNode(item)) children.push(item);
    } else if (isNode(child)) children.push(child);
  }
  return children;
}

// h3's runtime entry points all export the same API; `h3/tracing` and `h3/rules` are other modules.
const h3Sources = new Set([
  "h3",
  "nitro/h3",
  "h3/node",
  "h3/bun",
  "h3/deno",
  "h3/cloudflare",
  "h3/service-worker",
  "h3/generic",
]);
const h3SourcePattern = /["'](?:h3|nitro\/h3|h3\/[\w-]+)["']/;

/** Whether an import source is one of h3's entry points, including Nitro's `nitro/h3`. */
export function isH3Source(source: unknown): boolean {
  return typeof source === "string" && h3Sources.has(source);
}

export interface H3ImportBindings {
  /** Local name → the h3 export it binds, for value imports. A default import maps to `default`. */
  named: ReadonlyMap<string, string>;
  /** Local names of `import * as h3 from "h3"` value imports. */
  namespaces: ReadonlySet<string>;
}

const noBindings: H3ImportBindings = { named: new Map(), namespaces: new Set() };

/** The file's value imports from h3. Type-only imports and type-only specifiers are left out. */
export function h3ImportBindings(ctx: RuleContext): H3ImportBindings {
  return perFile(ctx, "h3:import-bindings", () => {
    if (!h3SourcePattern.test(ctx.file.text)) return noBindings;
    const ast: Program | undefined = fileScriptScope(ctx)?.ast;
    if (!ast) return noBindings;
    const named = new Map<string, string>();
    const namespaces = new Set<string>();
    for (const statement of ast.body) {
      if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
      if (!isH3Source(statement.source.value)) continue;
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
        if (specifier.type === "ImportNamespaceSpecifier") namespaces.add(specifier.local.name);
        else named.set(specifier.local.name, importedName(specifier));
      }
    }
    return named.size || namespaces.size ? { named, namespaces } : noBindings;
  });
}

/**
 * Files whose code runs as h3 handlers: Nitro and Nuxt server files, where h3 utilities are
 * auto-imported, and other files with a value import from h3. Doctor leaves test files out of
 * Rules that do not declare `includeTestFiles`.
 */
export function isH3HandlerFile(ctx: RuleContext): boolean {
  if (autoImportsH3(ctx)) return true;
  const bindings = h3ImportBindings(ctx);
  return bindings.named.size > 0 || bindings.namespaces.size > 0;
}

/**
 * The h3 export an expression refers to: an identifier bound by a value import from h3, a member
 * of an h3 namespace import, or, in Nitro and Nuxt server files where h3 utilities are
 * auto-imported, a free identifier. A locally declared name never resolves.
 */
export function h3ExportName(ctx: RuleContext, node: Node | null | undefined): string | null {
  const expression = unwrap(node);
  if (expression?.type === "Identifier") return resolveIdentifier(ctx, expression);
  if (expression?.type !== "MemberExpression") return null;
  const property = memberName(expression);
  const object = unwrap(expression.object);
  if (!property || object.type !== "Identifier") return null;
  if (!h3ImportBindings(ctx).namespaces.has(object.name)) return null;
  const variable = resolveVariable(ctx, object);
  return variable && h3Import(variable) === namespaceImport ? property : null;
}

export function canUseNativeH3Source(ctx: RuleContext, source: unknown): boolean {
  return !ctx.project.runtimeGraph?.nuxtH3MayBeShimmed || source === "nitro/h3";
}

export function canUseNativeH3(
  ctx: RuleContext,
  node: Node | null | undefined,
  includeTypes = false,
): boolean {
  const graph = ctx.project.runtimeGraph;
  if (!graph?.nuxtH3MayBeShimmed && graph?.nuxtServerAutoImports === undefined) return true;
  const expression = unwrap(node);
  const identifier =
    expression?.type === "MemberExpression" ? unwrap(expression.object) : expression;
  if (identifier?.type !== "Identifier") return false;
  const variable = resolveVariable(ctx, identifier);
  if (!variable) return false;
  const definition = variable.defs.find(
    (definition) =>
      definition.type === "ImportBinding" &&
      definition.parent.type === "ImportDeclaration" &&
      (includeTypes ||
        (definition.parent.importKind !== "type" &&
          (definition.node.type !== "ImportSpecifier" || definition.node.importKind !== "type"))),
  );
  return (
    definition?.type === "ImportBinding" &&
    definition.parent.type === "ImportDeclaration" &&
    canUseNativeH3Source(ctx, definition.parent.source.value)
  );
}

/** Whether `node` is a call of one of the named h3 exports, as `h3ExportName` resolves them. */
export function isH3Call(
  ctx: RuleContext,
  node: Node | null | undefined,
  exportNames: readonly string[] | ReadonlySet<string>,
): boolean {
  if (node?.type !== "CallExpression") return false;
  const name = h3ExportName(ctx, node.callee);
  if (!name) return false;
  return "has" in exportNames ? exportNames.has(name) : exportNames.includes(name);
}

export const appFactories = new Set(["createApp", "createRouter"]);
export const appClasses = new Set(["H3", "H3Core"]);
const appRouteMethods = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "connect",
  "trace",
  "all",
  "on",
  "use",
]);
const appChainMethods = new Set([...appRouteMethods, "mount", "register"]);

/**
 * Whether an expression refers to an h3 app or router: `new H3()`, `createApp()`,
 * `createRouter()`, a chain of app methods on one, a binding initialized from one and never
 * reassigned, a parameter typed `H3`, or a `this.app` class field whose every initializer and
 * assignment in the class is one of these.
 */
export function isH3AppReceiver(
  ctx: RuleContext,
  node: Node | null | undefined,
  nativeOnly = false,
  depth = 0,
): boolean {
  const expression = unwrap(node);
  if (!expression || depth > 16) return false;
  if (expression.type === "NewExpression")
    return (
      appClasses.has(h3ExportName(ctx, expression.callee) ?? "") &&
      (!nativeOnly || canUseNativeH3(ctx, expression.callee))
    );
  if (expression.type === "CallExpression") {
    if (appFactories.has(h3ExportName(ctx, expression.callee) ?? ""))
      return !nativeOnly || canUseNativeH3(ctx, expression.callee);
    const callee = unwrap(expression.callee);
    return (
      callee.type === "MemberExpression" &&
      appChainMethods.has(memberName(callee) ?? "") &&
      isH3AppReceiver(ctx, callee.object, nativeOnly, depth + 1)
    );
  }
  if (expression.type === "MemberExpression")
    return isH3AppField(ctx, expression, nativeOnly, depth);
  if (expression.type !== "Identifier") return false;
  const variable = resolveVariable(ctx, expression);
  const init = constantInit(variable);
  if (init) return isH3AppReceiver(ctx, init, nativeOnly, depth + 1);
  return isH3AppParameter(ctx, variable, nativeOnly);
}

function isH3AppParameter(
  ctx: RuleContext,
  variable: ScopeVariable | null,
  nativeOnly: boolean,
): boolean {
  const definition = soleDefinition(variable);
  if (!variable || definition?.type !== "Parameter") return false;
  if (variable.references.some((reference) => reference.isWrite())) return false;
  const annotation = definition.name.typeAnnotation;
  return isH3AppType(ctx, annotation && scopeNode(annotation), nativeOnly);
}

/** Whether a type annotation names h3's `H3` or `H3Core` class, imported as a value or a type. */
function isH3AppType(
  ctx: RuleContext,
  annotation: Node | null | undefined,
  nativeOnly: boolean,
): boolean {
  const type = annotation?.type === "TSTypeAnnotation" ? annotation.typeAnnotation : annotation;
  if (type?.type !== "TSTypeReference") return false;
  const name = type.typeName;
  const root = name.type === "TSQualifiedName" ? name.left : name;
  if (nativeOnly && !canUseNativeH3(ctx, root, true)) return false;
  if (name.type === "Identifier") {
    const variable = resolveVariable(ctx, name);
    const imported = variable && h3Import(variable, true);
    return typeof imported === "string" && appClasses.has(imported);
  }
  if (name.type !== "TSQualifiedName" || name.left.type !== "Identifier") return false;
  const namespace = resolveVariable(ctx, name.left);
  return (
    appClasses.has(name.right.name) && !!namespace && h3Import(namespace, true) === namespaceImport
  );
}

type FieldSource = { init: Node | null } | { type: Node };

interface ClassFields {
  start: number;
  end: number;
  fields: Map<string, FieldSource[]>;
}

function isH3AppField(
  ctx: RuleContext,
  member: NodeOf<"MemberExpression">,
  nativeOnly: boolean,
  depth: number,
): boolean {
  if (unwrap(member.object).type !== "ThisExpression") return false;
  const name = fieldName(member);
  if (!name) return false;
  let owner: ClassFields | undefined;
  for (const item of classFields(ctx))
    if (
      item.start <= member.start &&
      member.start < item.end &&
      (!owner || item.start > owner.start)
    )
      owner = item;
  const sources = owner?.fields.get(name);
  if (!sources?.length) return false;
  return sources.every((source) =>
    "init" in source
      ? isH3AppReceiver(ctx, source.init, nativeOnly, depth + 1)
      : isH3AppType(ctx, source.type, nativeOnly),
  );
}

/** Each class's fields: their initializers, type annotations, and `this.field = value` writes. */
function classFields(ctx: RuleContext): readonly ClassFields[] {
  return perFile(ctx, "h3:class-fields", () => {
    const classes: ClassFields[] = [];
    const scope = fileScriptScope(ctx);
    if (!scope) return classes;
    const add = (owner: ClassFields | undefined, name: string | undefined, source: FieldSource) => {
      if (!owner || !name) return;
      const sources = owner.fields.get(name) ?? [];
      sources.push(source);
      owner.fields.set(name, sources);
    };
    const visit = (node: Node, owner: ClassFields | undefined) => {
      if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
        owner = { start: node.start, end: node.end, fields: new Map() };
        classes.push(owner);
      } else if (node.type === "PropertyDefinition" && !node.computed) {
        const name = fieldKey(node.key);
        if (node.value) add(owner, name, { init: node.value });
        if (node.typeAnnotation) add(owner, name, { type: node.typeAnnotation });
      } else if (node.type === "TSParameterProperty") {
        const parameter =
          node.parameter.type === "AssignmentPattern" ? node.parameter.left : node.parameter;
        if (parameter.type === "Identifier") {
          if (parameter.typeAnnotation)
            add(owner, parameter.name, { type: parameter.typeAnnotation });
          if (node.parameter.type === "AssignmentPattern")
            add(owner, parameter.name, { init: node.parameter.right });
        }
      } else if (
        node.type === "AssignmentExpression" &&
        node.left.type === "MemberExpression" &&
        node.left.object.type === "ThisExpression"
      ) {
        add(
          owner,
          fieldName(node.left),
          node.operator === "=" ? { init: node.right } : { init: null },
        );
      }
      for (const child of scopeChildren(scope, node)) visit(child, owner);
    };
    try {
      visit(scope.ast, undefined);
    } catch {
      // A very deep AST overflows the stack; no class fields are better than a crashed Rule.
      return [];
    }
    return classes;
  });
}

function fieldKey(key: Node): string | undefined {
  if (key.type === "PrivateIdentifier") return `#${key.name}`;
  return key.type === "Identifier" ? key.name : undefined;
}

function fieldName(member: NodeOf<"MemberExpression">): string | undefined {
  return member.property.type === "PrivateIdentifier"
    ? `#${member.property.name}`
    : memberName(member);
}

export interface H3Handler {
  /** The handler function node, from the file's scope analysis. */
  node: FunctionNode;
  /** The local name of the handler's event parameter, when it is a plain identifier. */
  event?: string;
  bodyless?: boolean;
  native: boolean;
  awaitsResult: boolean;
}

const handlerDefiners = new Set([
  "defineEventHandler",
  "defineHandler",
  "eventHandler",
  "defineMiddleware",
  "defineValidatedHandler",
]);

/**
 * The file's h3 handler functions, keyed by start offset: functions passed to an h3 handler
 * definer (directly or as `{ handler }`), to app and router methods, and functions default-exported
 * from Nitro and Nuxt server files.
 */
export function handlerFunctions(ctx: RuleContext): ReadonlyMap<number, H3Handler> {
  return perFile(ctx, "h3:handler-functions", () => {
    const handlers = new Map<number, H3Handler>();
    const scope = fileScriptScope(ctx);
    if (!scope) return handlers;
    const add = (
      candidate: Node | null | undefined,
      bodyless = false,
      native = canUseNativeH3Source(ctx, undefined),
      awaitsResult = true,
    ) => {
      const fn = handlerFunctionNode(ctx, candidate);
      if (!fn) return;
      const existing = handlers.get(fn.start);
      if (existing) {
        existing.bodyless &&= bodyless;
        existing.native &&= native;
        existing.awaitsResult ||= awaitsResult;
        return;
      }
      const param = fn.params.at(0);
      handlers.set(fn.start, {
        node: fn,
        bodyless,
        native,
        awaitsResult,
        event: param?.type === "Identifier" ? param.name : undefined,
      });
    };
    const nitroServerFile = autoImportsH3(ctx);
    const fileHandler = isNitroRouteFile(ctx) || isNitroMiddlewareFile(ctx);
    try {
      const visit = (node: Node) => {
        if (node.type === "CallExpression") collectHandlers(ctx, node, add);
        else if (node.type === "ExportDefaultDeclaration" && nitroServerFile)
          add(node.declaration, false, undefined, fileHandler);
        for (const child of scopeChildren(scope, node)) visit(child);
      };
      visit(scope.ast);
    } catch {
      // A very deep AST overflows the stack; keep the handlers found so far.
      return handlers;
    }
    return handlers;
  });
}

/** The h3 handler that `fn` is, from `handlerFunctions`, if it is one. */
export function handlerFor(ctx: RuleContext, fn: Node | null | undefined): H3Handler | undefined {
  return fn ? handlerFunctions(ctx).get(fn.start) : undefined;
}

/** Whether `fn` is an h3 handler function, as `handlerFunctions` collects them. */
export function isHandlerFunction(ctx: RuleContext, fn: Node | null | undefined): boolean {
  return handlerFor(ctx, fn) !== undefined;
}

/**
 * The binding of `fn`'s event parameter, when `fn` is an h3 handler, as `handlerFunctions` collects
 * them, whose first parameter is a plain identifier.
 */
export function handlerEventParam(
  ctx: RuleContext,
  fn: Node | null | undefined,
): ScopeVariable | null {
  const handler = handlerFor(ctx, fn);
  const param = handler?.node.params.at(0);
  if (!handler || param?.type !== "Identifier") return null;
  try {
    const declared =
      fileScriptScope(ctx)?.scopeManager.getDeclaredVariables(scopeNode(handler.node)) ?? [];
    const parameter: object = param;
    return (
      declared.find((variable) => variable.defs.some((item) => item.name === parameter)) ?? null
    );
  } catch {
    // Scope analysis runs on first use and can throw; the parameter then has no binding.
    return null;
  }
}

/**
 * Whether `node` is an identifier bound to the event parameter of the h3 handler that declares
 * it. A local variable that shadows the name, or another function's parameter, is not.
 */
export function isHandlerEvent(ctx: RuleContext, node: Node | null | undefined): boolean {
  const expression = unwrap(node);
  if (expression?.type !== "Identifier") return false;
  const variable = resolveVariable(ctx, expression);
  const definition = soleDefinition(variable);
  if (definition?.type !== "Parameter") return false;
  return handlerEventParam(ctx, scopeNode(definition.node)) === variable;
}

const transparentParents = new Set([
  "AwaitExpression",
  "ParenthesizedExpression",
  "ChainExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
]);

/**
 * Whether the value of `node`, a node of the Rule's visitor AST, is dropped: it is an expression
 * statement, a `void` operand, or a sequence item other than the last, directly or through
 * `await`, parentheses, the right side of `&&`/`||`/`??`, or a branch of a conditional.
 */
export function isDiscardedExpression(node: Node): boolean {
  let current = node;
  for (let parent = parentOf(current); parent; current = parent, parent = parentOf(current)) {
    if (parent.type === "ExpressionStatement") return true;
    if (parent.type === "UnaryExpression") return parent.operator === "void";
    if (parent.type === "SequenceExpression") {
      if (parent.expressions.at(-1) !== current) return true;
    } else if (parent.type === "LogicalExpression") {
      if (parent.right !== current) return false;
    } else if (parent.type === "ConditionalExpression") {
      if (parent.test === current) return false;
    } else if (!transparentParents.has(parent.type)) return false;
  }
  return false;
}

/** The h3 runtime major version the file's package runs, when Doctor resolved it. */
export function h3Major(ctx: RuleContext, binding?: Node): number | undefined {
  const graph = ctx.project.runtimeGraph;
  if (!canUseNativeH3(ctx, binding)) return undefined;
  const major = Number.parseInt(graph?.packages.h3?.version ?? "", 10);
  if (
    graph?.directH3 &&
    (graph.directH3.state !== "resolved" ||
      Number.parseInt(graph.directH3.version ?? "", 10) !== major)
  )
    return undefined;
  return Number.isFinite(major) ? major : undefined;
}

function collectHandlers(
  ctx: RuleContext,
  call: NodeOf<"CallExpression">,
  add: (node: Node | null | undefined, bodyless?: boolean, native?: boolean) => void,
) {
  const name = h3ExportName(ctx, call.callee);
  if (name && handlerDefiners.has(name)) {
    const native = canUseNativeH3(ctx, call.callee);
    const input = unwrap(call.arguments.at(0));
    if (input?.type === "ObjectExpression") {
      for (const property of input.properties) {
        if (property.type === "Property" && propertyKey(property) === "handler")
          add(property.value, false, native);
      }
    } else add(input, false, native);
    return;
  }
  const callee = unwrap(call.callee);
  if (
    callee.type !== "MemberExpression" ||
    !appRouteMethods.has(memberName(callee) ?? "") ||
    !isH3AppReceiver(ctx, callee.object)
  )
    return;
  const method = memberName(callee);
  for (const argument of call.arguments) {
    add(
      argument,
      isFunctionNode(unwrap(argument)) && (method === "get" || method === "head"),
      canUseNativeH3Source(ctx, undefined) || isH3AppReceiver(ctx, callee.object, true),
    );
  }
}

function handlerFunctionNode(ctx: RuleContext, candidate: Node | null | undefined) {
  const node = unwrap(candidate);
  if (isFunctionNode(node)) return node;
  if (node?.type !== "Identifier") return null;
  const variable = resolveVariable(ctx, node);
  const definition = soleDefinition(variable);
  // A FunctionName definition is a function declaration or a named function expression.
  if (definition?.type === "FunctionName") return scopeNode<FunctionNode>(definition.node);
  const init = unwrap(constantInit(variable));
  return isFunctionNode(init) ? init : null;
}

const namespaceImport = Symbol("h3 namespace import");

function h3Import(
  variable: ScopeVariable,
  includeTypes = false,
): string | typeof namespaceImport | null {
  for (const definition of variable.defs) {
    if (definition.type !== "ImportBinding") continue;
    const declaration = definition.parent;
    const specifier = definition.node;
    if (declaration.type !== "ImportDeclaration" || specifier.type === "TSImportEqualsDeclaration")
      continue;
    const typeOnly =
      declaration.importKind === "type" ||
      (specifier.type === "ImportSpecifier" && specifier.importKind === "type");
    if ((!includeTypes && typeOnly) || !isH3Source(declaration.source.value)) continue;
    return specifier.type === "ImportNamespaceSpecifier"
      ? namespaceImport
      : importedName(scopeNode(specifier));
  }
  return null;
}

// Nitro and Nuxt auto-import h3 utilities into their server files.
export function autoImportsH3(ctx: RuleContext): boolean {
  return perFile(ctx, "h3:auto-imports", () => isNitroServerFile(ctx));
}

function resolveIdentifier(ctx: RuleContext, identifier: NodeOf<"Identifier">): string | null {
  const nuxtImports = ctx.project.runtimeGraph?.nuxtServerAutoImports;
  const autoImports =
    (nuxtImports === undefined || nuxtImports === "enabled") && autoImportsH3(ctx);
  if (!autoImports && !h3ImportBindings(ctx).named.has(identifier.name)) return null;
  const references = referencesByOffset(ctx);
  if (!references) return autoImports ? identifier.name : null;
  const reference = references.get(identifier.start);
  if (!reference) return null;
  if (!reference.resolved) return autoImports ? identifier.name : null;
  const imported = h3Import(reference.resolved);
  return typeof imported === "string" ? imported : null;
}

/** The variable an identifier of the Rule's AST resolves to in the file's scope analysis. */
export function resolveVariable(
  ctx: RuleContext,
  identifier: Node | null | undefined,
): ScopeVariable | null {
  if (identifier?.type !== "Identifier") return null;
  return referencesByOffset(ctx)?.get(identifier.start)?.resolved ?? null;
}

/** The scope reference of each identifier of the file's scope analysis, by start offset. */
export function referencesByOffset(ctx: RuleContext): Map<number, ScopeReference> | null {
  return perFile(ctx, "h3:references", () => {
    const scope = fileScriptScope(ctx);
    if (!scope) return null;
    try {
      const result = new Map<number, ScopeReference>();
      for (const reference of scope.references.values())
        result.set(reference.identifier.range[0], reference);
      return result;
    } catch {
      // Scope analysis runs on first use and can throw; no identifier then resolves.
      return null;
    }
  });
}

/** The initializer of a `const`-like binding with a single definition and no later writes. */
function constantInit(variable: ScopeVariable | null): Expression | null {
  const definition = soleDefinition(variable);
  if (!variable || definition?.type !== "Variable" || definition.node.id.type !== "Identifier")
    return null;
  const init = definition.node.init;
  if (!init) return null;
  const writes = variable.references.filter((reference) => reference.isWrite());
  return writes.length <= 1 ? scopeNode<Expression & Node>(init) : null;
}

/** The h3 export an import specifier names: `default` for a default import. */
export function importedName(specifier: NodeOf<"ImportSpecifier" | "ImportDefaultSpecifier">) {
  if (specifier.type === "ImportDefaultSpecifier") return "default";
  return specifier.imported.type === "Identifier"
    ? specifier.imported.name
    : specifier.imported.value;
}
