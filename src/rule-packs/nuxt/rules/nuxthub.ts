import {
  createRule,
  defineRulePack,
  type DoctorRule,
  type RuleContext,
} from "../../../core/index.js";
import type {
  Argument,
  ArrayExpression,
  CallExpression,
  Expression,
  MemberExpression,
  ObjectProperty,
  Program,
} from "oxc-parser";
import {
  holdsRequestValue,
  requestImportName,
  resolveLexicalBinding,
  staticRequestString,
  type RequestValueSources,
} from "../../../core/internal/request-values.js";
import {
  handlerRouteRules,
  hasNitroRouteCoverage,
  hasRouteRulesEvidence,
  recordRouteRulesGap,
} from "../../../core/internal/route-rules.js";
import { getNodeVisitorKeys } from "../../../core/internal/visitor-keys.js";
import { walkScriptLocal } from "../../../core/rule-authoring.js";
import {
  h3Name,
  eventMemberDependency,
  eventReaderDependency,
  type EventRequestRead,
  routeMethodSuffix,
  variesOnHeaders,
} from "../../nitro/rules/request-helpers.js";
import { nitroFileRoutePath, nitroRouteFile } from "../../nitro/rules/server-layout.js";
import { readStaticConfigOptions } from "../../nitro/rules/nitro-static-config.js";
import { diagnostics } from "../diagnostics.js";
import {
  isFunctionNode,
  isNode,
  parentOf,
  unwrapExpression,
  TYPE_AND_PARENS,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";

type MaybeNode = Node | null | undefined;
type PersonalRead = EventRequestRead & { label: string };

function propertyName(property: ObjectProperty) {
  if (!property.computed && property.key.type === "Identifier") return property.key.name;
  if (property.key.type === "Literal" && typeof property.key.value === "string")
    return property.key.value;
  return undefined;
}

function isFunctionValue(
  node: MaybeNode,
): node is NodeOf<"ArrowFunctionExpression" | "FunctionExpression"> {
  return node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression";
}

function hasMeaningfulCacheControl(node: CallExpression, read: EventRequestRead) {
  const options = unwrapExpression(node.arguments.at(1), TYPE_AND_PARENS);
  if (options?.type !== "ObjectExpression") return false;
  const controls = new Map<string, Expression | undefined>();
  const collect = (input: MaybeNode) => {
    const value = unwrapExpression(input, TYPE_AND_PARENS);
    if (value?.type !== "ObjectExpression") {
      controls.clear();
      return;
    }
    for (const property of value.properties) {
      if (property.type === "SpreadElement") {
        collect(property.argument);
        continue;
      }
      const name = propertyName(property);
      if (name === undefined) controls.clear();
      else {
        const value =
          property.kind === "init" ? unwrapExpression(property.value, TYPE_AND_PARENS) : undefined;
        if (isUndefinedOption(value)) controls.delete(name);
        else controls.set(name, value);
      }
    }
  };
  collect(options);
  const allowCookies = controls.get("allowCookies");
  if (read.kind === "headers") {
    const varies = controls.get("varies");
    if (
      (!controls.has("getKey") || usesDefaultKey(controls.get("getKey"))) &&
      varies?.type === "ArrayExpression" &&
      variesOnHeaders(knownVariesHeaders(varies), read.headers)
    )
      return true;
  }
  return [...controls].some(([name, value]) => {
    if (name === "shouldBypassCache") {
      if (!isFunctionValue(value)) return false;
      const body = value.body;
      const only =
        body?.type === "BlockStatement" && body.body.length === 1 ? body.body.at(0) : undefined;
      const result =
        body?.type === "BlockStatement"
          ? only?.type === "ReturnStatement"
            ? only.argument
            : undefined
          : body;
      return result?.type === "Literal" && result.value === true;
    }
    if (read.kind === "headers") return false;
    if (name === "getKey") return isFunctionValue(value) || isDynamicOption(value);
    if (name === "allowCookies") {
      if (value?.type === "ArrayExpression") return hasNonEmptyStringArray(value);
      return isDynamicOption(value);
    }
    if (name === "allowAuthorization") return value?.type === "Literal" && value.value === true;
    if (name !== "varies") return false;
    if (value?.type === "ArrayExpression")
      return value.elements.some((element) => {
        const entry = unwrapExpression(element, TYPE_AND_PARENS);
        if (allowCookies !== undefined && entry?.type === "Literal" && entry.value === "cookie")
          return false;
        return hasVaryHeader(entry);
      });
    return isDynamicOption(value);
  });
}

function isUndefinedOption(node: MaybeNode): boolean {
  return node?.type === "Identifier" && node.name === "undefined";
}

function knownVariesHeaders(array: ArrayExpression): string[] {
  return array.elements.flatMap((element) => {
    const value = unwrapExpression(element, TYPE_AND_PARENS);
    if (value?.type === "SpreadElement") {
      const spread = unwrapExpression(value.argument, TYPE_AND_PARENS);
      return spread.type === "ArrayExpression" ? knownVariesHeaders(spread) : [];
    }
    const header = staticRequestString(value);
    return header === undefined ? [] : [header];
  });
}

function usesDefaultKey(callback: MaybeNode): boolean {
  if (callback?.type === "Literal" && callback.value === null) return true;
  if (!isFunctionNode(callback) || callback.generator) return false;
  let result: MaybeNode = callback.body;
  if (result?.type === "BlockStatement") {
    if (!result.body.length) return true;
    const only = result.body.length === 1 ? result.body.at(0) : undefined;
    if (only?.type !== "ReturnStatement") return false;
    result = only.argument;
  }
  result = unwrapExpression(result, TYPE_AND_PARENS);
  return (
    !result ||
    (result.type === "Literal" && !result.value) ||
    (result.type === "UnaryExpression" && result.operator === "void") ||
    staticRequestString(result) === ""
  );
}

function hasNonEmptyStringArray(node: ArrayExpression): boolean {
  return (
    node.elements.length > 0 &&
    node.elements.every((entry) => {
      const element = unwrapExpression(entry, TYPE_AND_PARENS);
      return (
        element?.type === "Literal" && typeof element.value === "string" && element.value.length > 0
      );
    })
  );
}

function hasVaryHeader(input: MaybeNode): boolean {
  const node = unwrapExpression(input, TYPE_AND_PARENS);
  if (node?.type === "Literal") return typeof node.value === "string" && node.value.length > 0;
  if (node?.type === "TemplateLiteral")
    return node.expressions.length > 0 || node.quasis.some((part) => part.value.cooked);
  if (node?.type === "SpreadElement") {
    const value = unwrapExpression(node.argument, TYPE_AND_PARENS);
    return value.type === "ArrayExpression"
      ? value.elements.some((element) => hasVaryHeader(element))
      : isDynamicOption(value);
  }
  return isDynamicOption(node);
}

const DYNAMIC_OPTION_TYPES: ReadonlySet<string> = new Set([
  "MemberExpression",
  "CallExpression",
  "ChainExpression",
  "ConditionalExpression",
  "LogicalExpression",
  "AwaitExpression",
  "NewExpression",
  "TaggedTemplateExpression",
]);

function isDynamicOption(node: MaybeNode): boolean {
  if (node?.type === "Identifier") return node.name !== "undefined";
  return !!node && DYNAMIC_OPTION_TYPES.has(node.type);
}

export const noPersonalizedCachedHandler = createRule({
  meta: {
    id: "nuxthub/no-personalized-cached-handler",
    title: "Do not cache personalized handlers without varying",
    category: "cache",
    severity: "error",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://hub.nuxt.com/docs/features/cache#when-to-use-cache",
    requires: { script: true, nuxt: true },
    prefilter: {
      names: [
        "cachedEventHandler",
        "defineCachedEventHandler",
        "defineEventHandler",
        "eventHandler",
      ],
    },
  },
  create(ctx) {
    if (!ctx.helpers.isNuxtServerFile(ctx.file.relativePath)) return;
    return {
      Program(program) {
        const cachedCalls: CallExpression[] = [];
        walkScriptLocal(program, (node) => {
          if (
            node.type === "CallExpression" &&
            CACHED_HANDLERS.has(h3Name(unwrapExpression(node.callee, TYPE_AND_PARENS)) ?? "")
          )
            cachedCalls.push(node);
        });
        for (const node of cachedCalls) {
          const read = personalReads(handlerFunction(node)).find(
            (read) => !hasMeaningfulCacheControl(node, read),
          );
          if (!read) continue;
          ctx.helpers.report(
            ctx,
            node,
            diagnostics.NUXT0062({
              why: `This cached handler reads ${read.label} from the request. Nitro keeps only the headers listed in varies while retaining the original event.context, so the cached response can omit request data or reuse one visitor's data for another.`,
              fix: "Avoid caching personalized responses. For responses that depend only on known request headers, list each of those headers in varies.",
            }),
            {
              ruleId: "nuxthub/no-personalized-cached-handler",
              severity: "error",
              category: "cache",
            },
          );
        }
        if (!cachedCalls.length) reportRouteRuleCache(ctx, program);
      },
    };
  },
});

// Nitro wraps a plain handler in cachedEventHandler when the route rules for its route set
// `cache` or `swr`, so the same reads leak without a cachedEventHandler call in the file.
function reportRouteRuleCache(ctx: RuleContext, program: Program) {
  const call = exportedEventHandler(program);
  if (!call) return;
  const reads = personalReads(handlerFunction(call));
  if (!reads.length) return;
  const fact = handlerRouteRules(ctx.project, ctx.file.path);
  if (fact.state === "unknown") {
    if (hasRouteRulesEvidence(ctx.project))
      recordRouteRulesGap(ctx.project, ctx.file.relativePath, fact.reason);
    return;
  }
  if (fact.state !== "resolved") return;
  const uncovered = fact.routes
    .flatMap((route) => {
      const { rules } = route;
      if (!rules.cache) return [];
      const { varies, swr } = rules.cache;
      const read = reads.find((read) => !variesOnHeaders(varies, read.headers));
      return read ? [{ route, read, swr }] : [];
    })
    .at(0);
  if (!uncovered) return;
  const { route: cached, read, swr } = uncovered;
  ctx.helpers.report(
    ctx,
    call,
    diagnostics.NUXT0062({
      why: `This handler reads ${read.label} from the request, and the route rules for ${cached.route} (${cached.patterns.join(", ")}) set \`${swr ? "swr" : "cache"}\`, so Nitro wraps it in cachedEventHandler. Nitro keeps only the headers listed in cache.varies while retaining the original event.context, so the cached response can omit request data or reuse one visitor's data for another.`,
      fix: "Exclude the route from the cache with `cache: false`, or list the headers the response depends on in the rule's `cache.varies`.",
    }),
    {
      ruleId: "nuxthub/no-personalized-cached-handler",
      severity: "error",
      category: "cache",
      confidence: "manifest-backed",
      evidence: [
        {
          kind: "manifest",
          summary: `Nitro's route rule matcher applies ${cached.patterns.join(", ")} to the handler route ${cached.route}.`,
        },
      ],
    },
  );
}

const EVENT_HANDLERS = new Set(["defineEventHandler", "eventHandler"]);
const CACHED_HANDLERS = new Set(["cachedEventHandler", "defineCachedEventHandler"]);
// h3 readers of the visitor's headers, cookies and session, plus nuxt-auth-utils' session helpers.
const PERSONAL_READERS = new Set([
  "getCookie",
  "parseCookies",
  "getHeader",
  "getHeaders",
  "getRequestHeader",
  "getRequestHeaders",
  "getRequestIP",
  "getSession",
  "useSession",
  "getUserSession",
  "requireUserSession",
]);

function exportedEventHandler(program: Program): CallExpression | null {
  for (const statement of program.body) {
    if (statement.type !== "ExportDefaultDeclaration") continue;
    const call = localValue(statement.declaration);
    return call?.type === "CallExpression" &&
      EVENT_HANDLERS.has(h3Name(unwrapExpression(call.callee, TYPE_AND_PARENS)) ?? "")
      ? call
      : null;
  }
  return null;
}

function localValue(expression: MaybeNode): MaybeNode {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (node?.type !== "Identifier") return node;
  const binding = resolveLexicalBinding(node);
  const declaration = parentOf(binding);
  if (
    binding?.type === "VariableDeclarator" &&
    declaration?.type === "VariableDeclaration" &&
    declaration.kind === "const"
  )
    return unwrapExpression(binding.init, TYPE_AND_PARENS);
  return binding;
}

/** The function an h3 handler factory receives, or its `{ handler }` option. */
function handlerFunction(call: CallExpression): MaybeNode {
  const argument = unwrapExpression(call.arguments.at(0), TYPE_AND_PARENS);
  if (argument?.type !== "ObjectExpression") return localValue(argument);
  const property = argument.properties.find(
    (entry): entry is ObjectProperty =>
      entry.type === "Property" && propertyName(entry) === "handler",
  );
  return property ? localValue(property.value) : null;
}

function personalReads(input: MaybeNode): PersonalRead[] {
  const handler = unwrapExpression(input, TYPE_AND_PARENS);
  if (!isFunctionNode(handler)) return [];
  const event: RequestValueSources = {
    isSource: () => false,
    parameter: (fn, index) => fn === handler && index === 0,
  };
  const reads: PersonalRead[] = [];
  walkScriptLocal(handler.body, (node) => {
    const read = personalRead(node, event);
    if (read) reads.push(read);
  });
  return reads;
}

function personalRead(node: Node, event: RequestValueSources): PersonalRead | undefined {
  if (node.type === "CallExpression") {
    const name = h3Name(unwrapExpression(node.callee, TYPE_AND_PARENS));
    if (name && PERSONAL_READERS.has(name) && holdsRequestValue(node.arguments.at(0), event))
      return { ...eventReaderDependency(name, node.arguments), label: `${name}()` };
  } else if (node.type === "MemberExpression") {
    const dependency = eventMemberDependency(node);
    if (dependency && holdsRequestValue(node.object, event))
      return {
        ...dependency,
        label: dependency.kind === "event" ? "event.context" : "request headers",
      };
  }
}

export const preferCachedEventHandler = createRule({
  meta: {
    id: "nuxthub/prefer-cached-event-handler",
    title: "Cache expensive public server handlers",
    category: "cache",
    severity: "info",
    confidence: "heuristic-low",
    fixable: "suggestion",
    docsUrl: "https://hub.nuxt.com/docs/features/cache#when-to-use-cache",
    requires: { script: true, nuxt: true },
    cacheScope: "none",
  },
  create(ctx) {
    if (!ctx.helpers.isNuxtServerFile(ctx.file.relativePath)) return;
    const method = routeMethodSuffix(ctx.file.relativePath);
    if (method && method !== "GET" && method !== "HEAD") return;
    return {
      Program(node) {
        const call = exportedEventHandler(node);
        const roots = call && eventHandlerFunctions(call);
        if (!roots) return;
        if (!isUncoveredRoute(ctx)) return;
        const calls = publicHandlerCalls(roots);
        if (!calls) return;
        if (
          !calls.some((call) => {
            const name = requestImportName(
              unwrapExpression(call.callee, TYPE_AND_PARENS),
              (source) =>
                source === "@nuxt/content/server" ||
                source === "@nuxthub/core" ||
                source === "#imports",
            );
            const callee =
              name === undefined && call.callee.type === "Identifier" ? call.callee.name : name;
            return !!callee && EXPENSIVE_CALLS.has(callee);
          })
        )
          return;
        ctx.helpers.report(
          ctx,
          call,
          diagnostics.NUXT0063({
            why: "This public-looking server handler does expensive work and may be cacheable.",
            fix: "Consider cachedEventHandler() with route rules when the response is public.",
          }),
          {
            ruleId: "nuxthub/prefer-cached-event-handler",
            severity: "info",
            category: "cache",
          },
        );
      },
    };
  },
});

const EXPENSIVE_CALLS = new Set(["$fetch", "queryCollection", "hubDatabase", "hubKV"]);
const BODY_READERS = new Set([
  "readBody",
  "readValidatedBody",
  "readRawBody",
  "readMultipartFormData",
  "readFormData",
]);

function eventHandlerFunctions(call: CallExpression): FunctionNode[] | undefined {
  const options = localValue(call.arguments.at(0));
  if (isFunctionNode(options)) return [options];
  if (options?.type !== "ObjectExpression") return;
  const properties = new Map<string, ObjectProperty>();
  for (const property of options.properties) {
    if (property.type !== "Property") return;
    const name = propertyName(property);
    if (name === undefined) return;
    properties.set(name, property);
  }
  const handler = localValue(properties.get("handler")?.value);
  if (properties.get("handler")?.kind !== "init" || !isFunctionNode(handler)) return;
  const roots = [handler];
  for (const name of ["onRequest", "onBeforeResponse"]) {
    const property = properties.get(name);
    if (!property) continue;
    if (property.kind !== "init") return;
    const value = localValue(property.value);
    const hooks = value?.type === "ArrayExpression" ? value.elements.map(localValue) : [value];
    if (!hooks.every(isFunctionNode)) return;
    roots.push(...hooks);
  }
  return roots;
}

function publicHandlerCalls(roots: FunctionNode[]): CallExpression[] | undefined {
  const functions = new Set(roots);
  const calls: CallExpression[] = [];
  const members: MemberExpression[] = [];
  const edges: Array<{ callee: FunctionNode; arguments: Argument[] }> = [];
  for (const fn of functions) {
    walkHandlerBody(fn.body, functions, (node) => {
      if (node.type === "MemberExpression") members.push(node);
      if (node.type !== "CallExpression") return;
      calls.push(node);
      const callee = localValue(node.callee);
      if (isFunctionNode(callee)) {
        functions.add(callee);
        edges.push({ callee, arguments: node.arguments });
      }
    });
  }
  const parameters = new Map<Node, Set<number>>(roots.map((fn) => [fn, new Set([0])]));
  const event: RequestValueSources = {
    isSource: () => false,
    parameter: (fn, index) => parameters.get(fn)?.has(index) ?? false,
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of edges) {
      for (const [index, argument] of edge.arguments.entries()) {
        if (index >= edge.callee.params.length) break;
        if (argument.type === "SpreadElement") break;
        if (parameters.get(edge.callee)?.has(index) || !holdsRequestValue(argument, event))
          continue;
        const indexes = parameters.get(edge.callee) ?? new Set<number>();
        indexes.add(index);
        parameters.set(edge.callee, indexes);
        changed = true;
      }
    }
  }
  if (members.some((node) => personalRead(node, event))) return;
  if (
    calls.some((node) => {
      const name = h3Name(unwrapExpression(node.callee, TYPE_AND_PARENS));
      return (
        personalRead(node, event) ||
        (name !== null && BODY_READERS.has(name)) ||
        ((name === "setResponseHeader" || name === "setHeader") &&
          node.arguments.length >= 3 &&
          staticRequestString(node.arguments[1])?.toLowerCase() === "cache-control" &&
          holdsRequestValue(node.arguments[0], event))
      );
    })
  )
    return;
  return calls;
}

function walkHandlerBody(node: unknown, functions: Set<FunctionNode>, visit: (node: Node) => void) {
  if (!isNode(node)) return;
  if (isFunctionNode(node)) {
    if (parentOf(node)?.type === "CallExpression") functions.add(node);
    return;
  }
  visit(node);
  for (const key of getNodeVisitorKeys(node)) {
    const child: unknown = Reflect.get(node, key);
    if (Array.isArray(child)) {
      for (const entry of child) walkHandlerBody(entry, functions, visit);
    } else walkHandlerBody(child, functions, visit);
  }
}

function isUncoveredRoute(ctx: RuleContext) {
  const fact = handlerRouteRules(ctx.project, ctx.file.path);
  const manifest = ctx.project.nuxt?.manifest;
  if (fact.state === "absent") return false;
  if (fact.state === "resolved")
    return fact.routes.some(
      ({ route }) =>
        !hasNitroRouteCoverage(
          manifest?.resolvedRouteRules ?? {},
          route,
          manifest?.prerenderRoutes,
        ),
    );
  const file = nitroRouteFile(ctx, ctx.file.path);
  if (!file) return false;
  const options = readStaticConfigOptions(ctx, "nuxt");
  const route = nitroFileRoutePath(ctx, file);
  const prerender =
    options.findLast(({ path }) => path.join(".") === "nitro.prerender")?.prerenderRoutes ??
    options.findLast(({ path }) => path.join(".") === "prerender")?.prerenderRoutes;
  const rootRules = options.findLast(({ path }) => path.join(".") === "routeRules");
  const nitroRules = options.findLast(({ path }) => path.join(".") === "nitro.routeRules");
  if ([rootRules, nitroRules].some((option) => option && !option.routeRules)) return false;
  const rules = { ...rootRules?.routeRules, ...nitroRules?.routeRules };
  return !hasNitroRouteCoverage(rules, route, prerender?.paths);
}

const rules: DoctorRule[] = [noPersonalizedCachedHandler, preferCachedEventHandler];

export const nuxtHubRulePack = defineRulePack({
  name: "vite-doctor/nuxthub",
  version: "0.0.0",
  activation: { nuxt: ">=4", packages: ["@nuxthub/core"], modules: ["@nuxthub/core"] },
  rules,
  presets: { recommended: rules.map((rule) => rule.meta.id) },
});
