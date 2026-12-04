import { lt, major, valid } from "semver";
import type { DiagnosticEvidence, RuleContext } from "../../../../core/index.js";
import { findFunctionVar, findStatementBinding } from "../../../../core/internal/script-index.js";
import { getAsyncDataCall, getObjectPropertyValue, isFalseLiteral } from "./async-data.js";
import { isNonReference, propertyName } from "./nuxt-config-ast.js";
import { createRule, sourceForNode, walkScriptLocal } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import {
  isFunctionNode,
  memberName,
  parentOf,
  staticString,
  unwrapExpression,
  walk,
  type FunctionNode,
  type Node,
  type NodeOf,
  type WrapperSet,
} from "../../../../core/ast.js";
import { patternBinds } from "./execution-evidence/bindings.js";

const RULE_ID = "nuxt/fetch/cached-data-respects-refresh";
const FACTORIES = new Map<string, DataCall["family"]>([
  ["createUseFetch", "useFetch"],
  ["createUseAsyncData", "useAsyncData"],
]);
// Unlike core TYPE_PARENS_CHAIN, `<T>x` type assertions are not stripped.
const WRAPPER_TYPES: WrapperSet = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "ParenthesizedExpression",
  "ChainExpression",
]);
const SKIPPED_PARENTS: ReadonlySet<string> = WRAPPER_TYPES;
// useFetch hashes these into its key, so a watch source that changes them also changes the key.
const FETCH_KEY_OPTIONS = ["key", "method", "baseURL", "query", "params", "body"];

interface Gate {
  source: "manifest" | "config" | "default";
  summary: string;
}

interface CachedRead {
  /** The function the getCachedData option resolves to. */
  fn: FunctionNode;
  /** Source text of the payload or static data read it can return. */
  read: string;
}

type CallNode = NodeOf<"CallExpression">;
type ObjectNode = NodeOf<"ObjectExpression">;
type PropertyNode = NodeOf<"Property">;

interface DataCall {
  node: CallNode;
  /** The composable as written at the call site, such as `useFetch` or a factory's name. */
  callee: string;
  family: "useFetch" | "useAsyncData";
  options: ObjectNode | null;
  /** Factory options that also feed a useFetch key. */
  factoryOptions?: ObjectNode | null;
}

export const cachedDataRespectsRefresh = createRule({
  meta: {
    id: RULE_ID,
    title: "Let getCachedData skip the cache when async data refreshes",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/guide/going-further/experimental-features#granularcacheddata",
    requires: { script: true, nuxt: true },
    prefilter: { names: ["getCachedData"] },
  },
  create(ctx) {
    const gate = granularCachedDataGate(ctx);
    if (!gate) return;
    const reported = new Set<Node>();
    const check = (call: DataCall, option: PropertyNode, owner: string, subject: string) => {
      if (reported.has(option.value)) return;
      const cached = cachedRead(ctx, option);
      if (!cached) return;
      const refresh = refreshEvidence(ctx, call);
      if (!refresh) return;
      reported.add(option.value);
      ctx.report(
        diagnostics.NUXT0092({
          why: `getCachedData on ${owner} can return ${cached.read} without reading ctx.cause or nuxtApp.isHydrating. With experimental.granularCachedData, Nuxt also calls getCachedData for refresh(), execute(), refreshNuxtData() and watch, and uses any value it returns instead of running the handler. ${subject} ${refresh.summary}, so that refetch resolves with the cached value and never reaches the server while the key stays the same.`,
          fix: "Return cached data only for the first load or hydration, and undefined otherwise: getCachedData(key, nuxtApp, ctx) { if (ctx.cause !== 'initial' && !nuxtApp.isHydrating) return undefined; return nuxtApp.payload.data[key] ?? nuxtApp.static.data[key] }. Or remove getCachedData to use Nuxt's default, which already skips the cache on refresh.",
        }),
        {
          ruleId: RULE_ID,
          severity: ctx.severity,
          category: "fetching",
          file: ctx.file.path,
          range: ctx.range(option.value),
          confidence: gate.source === "manifest" ? "manifest-backed" : "heuristic-high",
          evidence: [
            { kind: gate.source === "manifest" ? "manifest" : "facts", summary: gate.summary },
            {
              kind: "ast",
              summary: `getCachedData returns ${cached.read} and never reads its third argument or nuxtApp.isHydrating.`,
              file: ctx.file.path,
              range: ctx.range(cached.fn),
            },
            {
              kind: "ast",
              summary: refresh.evidence,
              file: ctx.file.path,
              range: ctx.range(refresh.node),
            },
          ] satisfies DiagnosticEvidence[],
        },
      );
    };
    return {
      CallExpression(node) {
        const factory = factoryCall(ctx, node);
        if (factory) {
          const option = cachedDataOption(factory.options);
          if (!option || !factory.binding) return;
          const { declarator, name } = factory.binding;
          for (const call of factoryCalls(ctx, declarator, name, factory.family)) {
            // A caller's own getCachedData replaces a default-mode factory option.
            if (!factory.overrides && cachedDataOption(call.options)) continue;
            check(
              { ...call, factoryOptions: factory.options },
              option,
              `the ${name}() composable created by ${factory.callee}()`,
              `The ${name}() call on line ${ctx.range(call.node)?.line ?? "?"}`,
            );
          }
          return;
        }
        const call = getAsyncDataCall(ctx, node);
        if (!call) return;
        const option = cachedDataOption(call.options);
        if (!option) return;
        check(
          {
            node,
            callee: call.name,
            family: call.name.endsWith("Fetch") ? "useFetch" : "useAsyncData",
            options: call.options,
          },
          option,
          `this ${call.name}() call`,
          "This call",
        );
      },
    };
  },
});

function granularCachedDataGate(ctx: RuleContext): Gate | null {
  const flag = ctx.project.nuxt?.granularCachedData;
  if (flag === null) return null;
  if (flag?.source === "manifest") {
    return flag.enabled
      ? {
          source: "manifest",
          summary: "The resolved Nuxt config enables experimental.granularCachedData.",
        }
      : null;
  }
  const nuxt = ctx.project.runtimeGraph?.packages.nuxt;
  const version = nuxt?.state === "resolved" && valid(nuxt.version) ? nuxt.version! : undefined;
  // Nuxt 3.17 added the flag; before it, getCachedData only ran for the first load.
  if (version && lt(version, "3.17.0")) return null;
  if (flag) {
    return flag.enabled
      ? { source: "config", summary: "nuxt.config sets experimental.granularCachedData to true." }
      : null;
  }
  if (!version) return null;
  if (major(version) >= 4) {
    return {
      source: "default",
      summary: `Nuxt ${version} enables experimental.granularCachedData by default and nuxt.config does not turn it off.`,
    };
  }
  // Nuxt 3 turns the flag on only for compatibilityVersion 4, and Doctor's own default assumes 4.
  const compatibility = ctx.project.nuxtCompatibility;
  if (
    compatibility?.state !== "resolved" ||
    compatibility.provenance === "default" ||
    compatibility.version !== 4
  )
    return null;
  return {
    source: "default",
    summary: `Nuxt ${version} with future.compatibilityVersion 4 enables experimental.granularCachedData by default.`,
  };
}

function factoryCall(ctx: RuleContext, node: CallNode) {
  const callee = ctx.helpers.getCalleeName(node);
  const family = callee ? FACTORIES.get(callee) : undefined;
  if (!callee || !family) return null;
  const declarator = parentSkipping(node);
  const binding =
    declarator?.type === "VariableDeclarator" && declarator.id.type === "Identifier"
      ? { declarator, name: declarator.id.name }
      : undefined;
  const argument = unwrapExpression(node.arguments.at(0), WRAPPER_TYPES);
  // A function argument is override mode: its options win over the caller's.
  if (isFunctionNode(argument)) {
    return { callee, binding, family, options: returnedObject(argument), overrides: true };
  }
  return {
    callee,
    binding,
    family,
    options: argument?.type === "ObjectExpression" ? argument : null,
    overrides: false,
  };
}

function returnedObject(fn: FunctionNode): ObjectNode | null {
  const body = unwrapExpression(fn.body, WRAPPER_TYPES);
  if (body?.type === "ObjectExpression") return body;
  if (body?.type !== "BlockStatement") return null;
  const returns = body.body.filter((statement) => statement.type === "ReturnStatement");
  const only = returns.length === 1 ? returns.at(0) : undefined;
  const value =
    only?.type === "ReturnStatement" ? unwrapExpression(only.argument, WRAPPER_TYPES) : null;
  return value?.type === "ObjectExpression" ? value : null;
}

function factoryCalls(
  ctx: RuleContext,
  binding: Node,
  name: string,
  family: DataCall["family"],
): DataCall[] {
  const calls: DataCall[] = [];
  walkScriptLocal(ctx.file.scriptAst, (node) => {
    if (node.type !== "CallExpression" || node.callee.type !== "Identifier") return;
    if (node.callee.name !== name || resolveBinding(node.callee) !== binding) return;
    calls.push({ node, callee: name, family, options: dataCallOptions(family, node) });
  });
  return calls;
}

function dataCallOptions(family: DataCall["family"], call: CallNode): ObjectNode | null {
  const args = call.arguments;
  const second = unwrapExpression(args.at(1), WRAPPER_TYPES);
  const index =
    family === "useFetch"
      ? second?.type === "Literal" && typeof second.value === "string"
        ? 2
        : 1
      : args.length < 3 &&
          (resolveFunction(args.at(0), call) || second?.type === "ObjectExpression")
        ? 1
        : 2;
  const options = unwrapExpression(args.at(index), WRAPPER_TYPES);
  return options?.type === "ObjectExpression" ? options : null;
}

/** The getCachedData property that wins in an options object, unless a later spread can replace it. */
function cachedDataOption(options: ObjectNode | null): PropertyNode | null {
  let option: PropertyNode | null = null;
  for (const property of options?.properties ?? []) {
    if (property.type === "SpreadElement") option = null;
    else if (propertyName(property) === "getCachedData") option = property;
    else if (property.computed) option = null;
  }
  return option;
}

/** Whether the body reads `isHydrating`, `arguments` or the third (context) parameter. */
function readsHydrationState(body: FunctionNode["body"], context: Node | undefined): boolean {
  let guarded = false;
  walkScriptLocal(body, (node) => {
    if (guarded || node.type !== "Identifier") return;
    if (node.name === "isHydrating" || node.name === "arguments") guarded = true;
    else if (patternBinds(context, node.name) && !isNonReference(node)) guarded = true;
  });
  return guarded;
}

function cachedRead(ctx: RuleContext, option: PropertyNode): CachedRead | null {
  const fn = resolveFunction(option.value, option);
  if (!fn) return null;
  const params = fn.params;
  if (params.some((param) => param.type === "RestElement")) return null;
  if (readsHydrationState(fn.body, params.at(2))) return null;
  const app = params.at(1);
  const nuxtApp = app?.type === "Identifier" ? app.name : undefined;
  const locals = localConsts(fn);
  const visited = new Set<Node>();
  for (const returned of returnedValues(fn)) {
    for (const value of possibleValues(returned, locals, visited)) {
      if (isCachedDataRead(value, nuxtApp, locals)) {
        return { fn, read: compact(sourceForNode(value, ctx.file.text)) };
      }
    }
  }
  return null;
}

function resolveFunction(value: Node | null | undefined, from: Node): FunctionNode | null {
  const node = unwrapExpression(value, WRAPPER_TYPES);
  if (isFunctionNode(node)) return node;
  if (node?.type !== "Identifier") return null;
  const binding = resolveBinding(node, from);
  if (binding?.type === "FunctionDeclaration") return binding;
  const declaration = parentOf(binding);
  if (
    binding?.type !== "VariableDeclarator" ||
    declaration?.type !== "VariableDeclaration" ||
    declaration.kind !== "const"
  )
    return null;
  const init = unwrapExpression(binding.init, WRAPPER_TYPES);
  return isFunctionNode(init) ? init : null;
}

/** Resolve lexical identity, including bindings that shadow a result or factory. */
function resolveBinding(node: NodeOf<"Identifier">, from: Node = node): Node | null {
  for (let scope = parentOf(from); scope; scope = parentOf(scope)) {
    if (isFunctionNode(scope)) {
      const param = scope.params.find((param) => patternBinds(param, node.name));
      if (param) return param;
      if (scope.id?.name === node.name) return scope;
      const variable = findFunctionVar(scope.body, node.name);
      if (variable) return variable;
    }
    if (scope.type === "CatchClause" && patternBinds(scope.param, node.name)) return scope.param;
    const binding = findStatementBinding(scope, node.name);
    if (binding) return binding;
  }
  return null;
}

/** Values the function returns, without entering nested functions. */
function returnedValues(fn: FunctionNode): (Node | null)[] {
  if (fn.body?.type !== "BlockStatement") return [fn.body];
  const values: Node[] = [];
  visitOwnBody(fn.body, (node) => {
    if (node.type === "ReturnStatement" && node.argument) values.push(node.argument);
  });
  return values;
}

function localConsts(fn: FunctionNode): Map<string, Node | null> {
  const locals = new Map<string, Node | null>();
  if (fn.body?.type !== "BlockStatement") return locals;
  visitOwnBody(fn.body, (node) => {
    if (node.type !== "VariableDeclaration" || node.kind !== "const") return;
    for (const declarator of node.declarations) {
      if (declarator.id.type === "Identifier" && !locals.has(declarator.id.name))
        locals.set(declarator.id.name, declarator.init);
    }
  });
  return locals;
}

function visitOwnBody(body: Node, visit: (node: Node) => void) {
  walk(body, (node) => {
    if (isFunctionNode(node)) return false;
    visit(node);
  });
}

function possibleValues(
  node: Node | null | undefined,
  locals: Map<string, Node | null>,
  visited: Set<Node>,
): Node[] {
  const value = unwrapExpression(node, WRAPPER_TYPES);
  if (!value || visited.has(value)) return [];
  visited.add(value);
  if (value.type === "LogicalExpression") {
    const right = possibleValues(value.right, locals, visited);
    return value.operator === "&&"
      ? right
      : [...possibleValues(value.left, locals, visited), ...right];
  }
  if (value.type === "ConditionalExpression") {
    return [
      ...possibleValues(value.consequent, locals, visited),
      ...possibleValues(value.alternate, locals, visited),
    ];
  }
  if (value.type === "SequenceExpression") {
    return possibleValues(value.expressions.at(-1), locals, visited);
  }
  if (value.type === "Identifier" && locals.has(value.name)) {
    return possibleValues(locals.get(value.name), locals, visited);
  }
  return [value];
}

// Matches `<nuxtApp>.payload.data[...]` and `<nuxtApp>.static.data[...]`.
function isCachedDataRead(
  node: Node,
  nuxtApp: string | undefined,
  locals: Map<string, Node | null>,
): boolean {
  if (node.type !== "MemberExpression") return false;
  const data = unwrapExpression(node.object, WRAPPER_TYPES);
  if (data.type !== "MemberExpression" || memberName(data) !== "data") return false;
  const store = unwrapExpression(data.object, WRAPPER_TYPES);
  if (store.type !== "MemberExpression") return false;
  if (memberName(store) !== "payload" && memberName(store) !== "static") return false;
  return isNuxtApp(unwrapExpression(store.object, WRAPPER_TYPES), nuxtApp, locals);
}

function isNuxtApp(
  node: Node | null,
  nuxtApp: string | undefined,
  locals: Map<string, Node | null>,
): boolean {
  if (node?.type === "CallExpression") {
    return node.callee.type === "Identifier" && node.callee.name === "useNuxtApp";
  }
  if (node?.type !== "Identifier") return false;
  if (node.name === nuxtApp) return true;
  const local = unwrapExpression(locals.get(node.name), WRAPPER_TYPES);
  return local?.type === "CallExpression" && isNuxtApp(local, undefined, new Map());
}

function refreshEvidence(
  ctx: RuleContext,
  call: DataCall,
): { summary: string; evidence: string; node: Node } | null {
  const command = refreshCommand(ctx, call.node);
  if (command) {
    return {
      summary: `exposes ${command.name}()`,
      evidence: `The ${call.callee}() result's ${command.name} is read, so the data is refreshed on demand.`,
      node: command.node,
    };
  }
  const key = fixedDataKey(call);
  const watch = getObjectPropertyValue(call.options, "watch");
  const watched = unwrapExpression(watch, WRAPPER_TYPES);
  if (
    watch &&
    !isFalseLiteral(watch) &&
    !(watched?.type === "ArrayExpression" && watched.elements.length === 0) &&
    key !== undefined
  ) {
    return {
      summary: "passes watch, and its key does not change when the watched sources do",
      evidence: `${call.callee}() passes watch with a static key, so a watch trigger refetches the same key.`,
      node: watch,
    };
  }
  const refresh = refreshNuxtDataCall(ctx, key ?? undefined);
  if (refresh) {
    const target = compact(sourceForNode(refresh, ctx.file.text));
    return {
      summary: `is refreshed by ${target} in this file`,
      evidence: `${target} in this file refreshes the ${call.callee}() data.`,
      node: refresh,
    };
  }
  return null;
}

/** `refresh` or `execute` read from the call's result. */
function refreshCommand(ctx: RuleContext, call: CallNode): { name: string; node: Node } | null {
  const declarator = parentSkipping(call, "AwaitExpression");
  if (declarator?.type !== "VariableDeclarator") return null;
  if (declarator.id.type === "ObjectPattern") {
    for (const property of declarator.id.properties) {
      const name = property.type === "Property" ? propertyName(property) : null;
      if (name === "refresh" || name === "execute") return { name, node: property };
    }
    return null;
  }
  if (declarator.id.type !== "Identifier") return null;
  const result = declarator.id.name;
  let found: { name: string; node: Node } | null = null;
  walkScriptLocal(ctx.file.scriptAst, (node) => {
    if (found || node.type !== "MemberExpression") return;
    const object = unwrapExpression(node.object, WRAPPER_TYPES);
    if (object.type !== "Identifier" || object.name !== result) return;
    if (resolveBinding(object) !== declarator) return;
    const name = memberName(node);
    if (name === "refresh" || name === "execute") found = { name, node };
  });
  return found;
}

/** The call's key when Doctor can prove it never changes; `null` for a static but unknown key. */
function fixedDataKey(call: DataCall): string | null | undefined {
  const args = call.node.arguments;
  if (call.family === "useAsyncData") {
    const first = unwrapExpression(args.at(0), WRAPPER_TYPES);
    // Nuxt injects a fixed key for the call site when the handler comes first.
    if (isFunctionNode(first)) return null;
    return staticString(first, WRAPPER_TYPES);
  }
  const sources = [call.factoryOptions, call.options].filter((options) => !!options);
  if (
    sources.some((options) =>
      options.properties.some((property) => property.type !== "Property" || property.computed),
    )
  )
    return undefined;
  const key =
    getObjectPropertyValue(call.options, "key") ??
    getObjectPropertyValue(call.factoryOptions, "key");
  if (key) return staticString(key, WRAPPER_TYPES);
  if (staticString(args.at(0), WRAPPER_TYPES) === undefined) return undefined;
  if (!sources.every((options) => staticOptions(options, FETCH_KEY_OPTIONS))) return undefined;
  return null;
}

function staticOptions(options: ObjectNode, names: string[]): boolean {
  return names.every((name) => {
    const value = getObjectPropertyValue(options, name);
    return !value || isStaticValue(value);
  });
}

function isStaticValue(node: Node): boolean {
  const value = unwrapExpression(node, WRAPPER_TYPES);
  if (value.type === "Literal") return true;
  if (value.type === "TemplateLiteral") return value.expressions.length === 0;
  if (value.type === "UnaryExpression") return isStaticValue(value.argument);
  if (value.type === "ArrayExpression")
    return value.elements.every((element) => element !== null && isStaticValue(element));
  if (value.type === "ObjectExpression") {
    return value.properties.every(
      (property) =>
        property.type === "Property" && !property.computed && isStaticValue(property.value),
    );
  }
  return false;
}

/** A `refreshNuxtData()` call that refreshes every key, or one that names `key`. */
function refreshNuxtDataCall(ctx: RuleContext, key: string | undefined): Node | null {
  let found: Node | null = null;
  walkScriptLocal(ctx.file.scriptAst, (node) => {
    if (found || node.type !== "CallExpression" || !ctx.helpers.isCall(node, "refreshNuxtData"))
      return;
    const first = unwrapExpression(node.arguments.at(0), WRAPPER_TYPES);
    if (!first) found = node;
    else if (key === undefined) return;
    else if (staticString(first, WRAPPER_TYPES) === key) found = node;
    else if (
      first.type === "ArrayExpression" &&
      first.elements.some((element) => staticString(element, WRAPPER_TYPES) === key)
    )
      found = node;
  });
  return found;
}

function parentSkipping(node: Node, ...types: string[]): Node | undefined {
  let parent = parentOf(node);
  while (parent && (SKIPPED_PARENTS.has(parent.type) || types.includes(parent.type)))
    parent = parentOf(parent);
  return parent;
}

function compact(source: string): string {
  const text = source.replace(/\s+/g, " ").trim();
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}
