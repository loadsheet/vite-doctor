import type { RuleContext } from "../../../../core/index.js";
import { getObjectPropertyValue, isFalseLiteral } from "./async-data.js";
import { findStatementBinding } from "../../../../core/internal/script-index.js";
import {
  classifyExecutionEvidence,
  createRule,
  isClientOnlyPath,
  isExplicitPlugin,
  isNuxtRuntimeFile,
  nearestFunctionOrProgram,
  report,
  walkScriptLocal,
} from "./shared.js";
import {
  isFunctionNode,
  isNode,
  literalValueOf,
  parentOf,
  patternNames,
  propertyIdentifier,
  unwrapExpression,
  walk,
  TYPE_AND_PARENS,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { memberKeyValue, patternBinds, propertyKeyValue } from "./execution-evidence/bindings.js";

type CallNode = NodeOf<"CallExpression">;
type IdentifierNode = NodeOf<"Identifier">;

export const forwardAuthHeadersSsr = createRule({
  meta: {
    id: "nuxt/fetch/forward-auth-headers-ssr",
    title: "Forward auth headers for SSR server fetches",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/getting-started/data-fetching#pass-client-headers-to-the-api",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["$fetch"] },
  },
  create(ctx) {
    if (!isNuxtRuntimeFile(ctx) || isClientOnlyPath(ctx.file.relativePath)) return;
    return {
      CallExpression(node) {
        if (!ctx.helpers.isCall(node, "$fetch")) return;
        const first = node.arguments.at(0);
        const url = !first
          ? ""
          : first.type === "Literal" && first.value !== null
            ? String(first.value)
            : ctx.file.text.slice(first.start, first.end);
        if (!url.startsWith("/api/")) return;
        if (!isAuthSensitiveInternalApi(url)) return;
        if (forwardsRequestCredentials(node)) return;
        if (!runsDuringSsr(ctx, node, new Set())) return;
        report(
          ctx,
          node,
          "nuxt/fetch/forward-auth-headers-ssr",
          "warn",
          "fetching",
          "SSR $fetch() to an internal API route may omit request cookies and auth headers.",
          "Use useFetch(), useRequestFetch(), or forward selected headers explicitly.",
        );
      },
    };
  },
});

const DEFERRED_EXECUTION = new Set([
  "client-only",
  "lifecycle-only",
  "event-handler",
  "server-only",
]);
const DEFERRING_CALLS = new Set([
  "onMounted",
  "onBeforeMount",
  "onBeforeUnmount",
  "onUnmounted",
  "watch",
  "watchPostEffect",
  "nextTick",
]);
const ASYNC_DATA_ENTRIES = new Set(["useAsyncData", "useLazyAsyncData", "callOnce"]);
const BROWSER_CALLBACKS = new Set(["requestAnimationFrame", "requestIdleCallback"]);
const SETUP_OWNERS = new Set(["defineComponent", "defineNuxtComponent", "defineNuxtPlugin"]);
const SSR_CALLBACK_ENTRIES = new Set([
  "defineNuxtPlugin",
  "defineNuxtRouteMiddleware",
  "watchEffect",
  "watchSyncEffect",
]);
const LOOP_TYPES = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);
const HOIST_BOUNDARIES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
  "StaticBlock",
]);

/** A name read as a callee or passed as an SSR callback, and the call it appears in. */
interface NameReference {
  identifier: IdentifierNode;
  call: CallNode;
}
const localReferences = new WeakMap<object, Map<string, NameReference[]>>();

// Only requests with evidence of running during SSR miss the browser's cookies.
function runsDuringSsr(ctx: RuleContext, node: Node, seen: Set<Node>): boolean {
  const evidence = classifyExecutionEvidence(ctx, node);
  if (evidence === "lifecycle-only" ? !onlyInSsrWatchers(node) : DEFERRED_EXECUTION.has(evidence))
    return false;
  const scope = nearestFunctionOrProgram(node);
  if (!scope || seen.has(scope)) return false;
  if (scope.type === "Program") return true;
  seen.add(scope);
  const parent = parentOf(scope);
  if (parent?.type === "CallExpression" || parent?.type === "NewExpression") {
    if (parent.callee === scope) return runsDuringSsr(ctx, parent, seen);
    const callee = ctx.helpers.getCalleeName(parent) ?? "";
    if (BROWSER_CALLBACKS.has(callee.replace(/^window\./, ""))) return false;
    if (ASYNC_DATA_ENTRIES.has(callee) && !asyncDataRunsOnServer(parent, scope)) return false;
    return runsDuringSsr(ctx, parent, seen);
  }
  if (
    parent?.type === "Property" &&
    parent.value === scope &&
    !parent.computed &&
    propertyKeyValue(parent) === "setup"
  ) {
    const options = parentOf(parent);
    const owner = parentOf(options);
    if (owner?.type === "ExportDefaultDeclaration") return isSetupEntryFile(ctx);
    if (
      owner?.type !== "CallExpression" ||
      owner.arguments.at(0) !== options ||
      !SETUP_OWNERS.has(ctx.helpers.getCalleeName(owner) ?? "")
    )
      return false;
    return runsDuringSsr(ctx, owner, seen);
  }
  const name = functionName(scope);
  if (!name) return false;
  if (/^use[A-Z]/.test(name)) return true;
  const declaration = scope.type === "FunctionDeclaration" ? scope : parentOf(scope);
  return (references(ctx).get(name) ?? []).some(({ identifier, call }) => {
    if (resolveBinding(identifier) !== declaration) return false;
    if (call.callee !== identifier) {
      const callee = ctx.helpers.getCalleeName(call) ?? "";
      const runs = ASYNC_DATA_ENTRIES.has(callee)
        ? asyncDataRunsOnServer(call, identifier)
        : SSR_CALLBACK_ENTRIES.has(callee);
      if (!runs) return false;
    }
    return runsDuringSsr(ctx, call, seen);
  });
}

// Nuxt invokes default-exported setup objects only for component files and plugin entries.
// Arbitrary default exports in scanned runtime files (for example app/utils) are inert.
function isSetupEntryFile(ctx: RuleContext): boolean {
  const path = ctx.file.relativePath.replace(/\\/g, "/");
  if (path.endsWith(".vue") || isExplicitPlugin(ctx)) return true;
  const pluginFile = /^(?:plugins|app\/plugins)\/[^/]+(?:\.(?:client|server))?\.[cm]?[jt]s$/;
  const indexPluginFile =
    /^(?:plugins|app\/plugins)\/[^/]+\/index(?:\.(?:client|server))?\.[cm]?[jt]s$/;
  return pluginFile.test(path) || indexPluginFile.test(path);
}

// Vue runs `watchEffect()` callbacks once during SSR setup. `watch()` callbacks count as
// deferred in the shared classifier, so immediate watchers stay unreported.
function onlyInSsrWatchers(node: Node): boolean {
  for (let current = parentOf(node); current; current = parentOf(current)) {
    if (current.type !== "CallExpression") continue;
    const { callee } = current;
    const name =
      callee.type === "Identifier"
        ? callee.name
        : callee.type === "MemberExpression"
          ? propertyIdentifier(callee)
          : undefined;
    if (DEFERRING_CALLS.has(name ?? "")) return false;
  }
  return true;
}

function asyncDataRunsOnServer(
  call: NodeOf<"CallExpression" | "NewExpression">,
  handler: Node,
): boolean {
  const last = call.arguments.at(-1);
  if (!last || last === handler) return true;
  const options = resolveLocalObject(last);
  if (!options) return false;
  if (options.properties.some((property) => property.type === "SpreadElement")) return false;
  return !["server", "immediate"].some((key) =>
    isFalseLiteral(getObjectPropertyValue(options, key)),
  );
}

function resolveLocalObject(node: Node): NodeOf<"ObjectExpression"> | null {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  if (value.type === "ObjectExpression") return value;
  if (value.type !== "Identifier") return null;
  const binding = resolveBinding(value);
  const declaration = parentOf(binding);
  if (
    binding?.type !== "VariableDeclarator" ||
    declaration?.type !== "VariableDeclaration" ||
    declaration.kind !== "const"
  )
    return null;
  if (binding.id.type !== "Identifier") return null;
  const init = unwrapExpression(binding.init, TYPE_AND_PARENS);
  return init?.type === "ObjectExpression" ? init : null;
}

function resolveBinding(identifier: IdentifierNode): Node | null {
  for (let scope = parentOf(identifier); scope; scope = parentOf(scope)) {
    if (
      "params" in scope &&
      scope.params.some((param: Node) => patternNames(param).includes(identifier.name))
    )
      return null;
    const binding = findStatementBinding(scope, identifier.name);
    if (binding) return binding;
  }
  return null;
}

function functionName(fn: FunctionNode): string | undefined {
  if (fn.type === "FunctionDeclaration") return fn.id?.name;
  const parent = parentOf(fn);
  if (
    parent?.type === "VariableDeclarator" &&
    parent.init === fn &&
    parent.id.type === "Identifier"
  )
    return parent.id.name;
}

// Calls by name, plus names passed as callbacks that run during SSR.
function references(ctx: RuleContext): Map<string, NameReference[]> {
  const program = ctx.file.scriptAst ?? {};
  let collected = localReferences.get(program);
  if (collected) return collected;
  const found = new Map<string, NameReference[]>();
  localReferences.set(program, found);
  const add = (identifier: IdentifierNode, call: CallNode) =>
    found.set(identifier.name, [...(found.get(identifier.name) ?? []), { identifier, call }]);
  walkScriptLocal(program, (node) => {
    if (node.type !== "CallExpression") return;
    if (node.callee.type === "Identifier") add(node.callee, node);
    const callee = ctx.helpers.getCalleeName(node) ?? "";
    if (!ASYNC_DATA_ENTRIES.has(callee) && !SSR_CALLBACK_ENTRIES.has(callee)) return;
    for (const argument of node.arguments) if (argument.type === "Identifier") add(argument, node);
  });
  return found;
}

function isAuthSensitiveInternalApi(url: string): boolean {
  return /\/api\/(?:auth|admin|account|user|users|me|profile|session|feedback|agent|private|billing|settings)(?:\/|$)/i.test(
    url,
  );
}

function propertyName(property: NodeOf<"Property">): string | undefined {
  const { key } = property;
  if (!property.computed && key.type === "Identifier") return key.name;
  return key.type === "Literal" && typeof key.value === "string" ? key.value : undefined;
}

function isCredentialHeader(name: string | undefined): boolean {
  return /^(?:cookie|authorization)$/i.test(name ?? "");
}

function forwardsRequestCredentials(call: CallNode): boolean {
  const headers = optionsCredentialHeaders(call.arguments.at(1), call);
  return headers ? [...headers.values()].some(Boolean) : false;
}

function optionsCredentialHeaders(
  value: Node | null | undefined,
  call: CallNode,
  seen = new Set<Node>(),
): Map<string, boolean> | false | undefined {
  value = unwrapExpression(value, TYPE_AND_PARENS);
  if (!value || seen.has(value)) return false;
  seen = new Set(seen).add(value);
  if (value.type === "Identifier")
    return optionsCredentialHeaders(unmodifiedInitializer(value, call), call, seen);
  if (value.type !== "ObjectExpression") return false;
  for (const property of [...value.properties].reverse()) {
    if (property.type === "SpreadElement") {
      const forwarded = optionsCredentialHeaders(property.argument, call, seen);
      if (forwarded !== undefined) return forwarded;
    } else {
      const name = propertyName(property);
      if (!name) return false;
      if (name === "headers") return credentialHeaders(property.value, call, seen) ?? false;
    }
  }
}

function credentialHeaders(
  value: Node | null | undefined,
  call: CallNode,
  seen = new Set<Node>(),
): Map<string, boolean> | undefined {
  value = unwrapExpression(value, TYPE_AND_PARENS);
  if (!value || seen.has(value)) return;
  seen = new Set(seen).add(value);
  if (value.type === "Identifier") {
    return credentialHeaders(unmodifiedInitializer(value, call), call, seen);
  }
  if (isHeadersAccess(value)) {
    return optionsCredentialHeaders(value.object, call, seen) || undefined;
  }
  if (isCalleeNamed(value, "NewExpression", "Headers")) {
    const input = unwrapExpression(value.arguments.at(0), TYPE_AND_PARENS);
    return credentialHeaders(input, call, seen);
  }
  if (value.type === "ArrayExpression") {
    const headers = new Map<string, boolean>();
    for (const entry of value.elements) {
      const tuple = unwrapExpression(entry, TYPE_AND_PARENS);
      if (tuple?.type !== "ArrayExpression") return;
      const name = literalValueOf(tuple.elements.at(0));
      if (typeof name !== "string") return;
      if (isCredentialHeader(name))
        headers.set(name.toLowerCase(), hasHeaderValue(tuple.elements.at(1), call));
    }
    return headers;
  }
  if (isCalleeNamed(value, "CallExpression", "useRequestHeaders")) {
    if (value.arguments.length === 0)
      return new Map([
        ["cookie", true],
        ["authorization", true],
      ]);
    const selected = resolveInitializer(value.arguments.at(0), call);
    if (selected?.type !== "ArrayExpression") return;
    const headers = new Map<string, boolean>();
    for (const element of selected.elements) {
      const name = literalValueOf(element);
      if (typeof name === "string" && isCredentialHeader(name))
        headers.set(name.toLowerCase(), true);
    }
    return headers;
  }
  if (value.type !== "ObjectExpression") return;
  const headers = new Map<string, boolean>();
  for (const property of value.properties) {
    if (property.type === "SpreadElement") {
      const spread = credentialHeaders(property.argument, call, seen);
      if (!spread) {
        headers.set("cookie", false);
        headers.set("authorization", false);
      }
      if (spread) for (const [name, present] of spread) headers.set(name, present);
    } else {
      const name = propertyName(property);
      if (!name) {
        headers.set("cookie", false);
        headers.set("authorization", false);
      } else if (isCredentialHeader(name)) {
        headers.set(name.toLowerCase(), hasHeaderValue(property.value, call));
      }
    }
  }
  return headers;
}

function hasHeaderValue(
  value: Node | null | undefined,
  call: CallNode,
  seen = new Set<Node>(),
): boolean {
  const header = unwrapExpression(value, TYPE_AND_PARENS);
  if (header?.type === "Identifier" && !seen.has(header)) {
    const initializer = localInitializer(header, call);
    if (initializer) return hasHeaderValue(initializer, call, new Set(seen).add(header));
  }
  return (
    header != null &&
    !(header.type === "Identifier" && header.name === "undefined") &&
    !(header.type === "UnaryExpression" && header.operator === "void") &&
    !("value" in header && !header.value)
  );
}

function resolveInitializer(value: Node | null | undefined, call: CallNode) {
  const seen = new Set<Node>();
  value = unwrapExpression(value, TYPE_AND_PARENS);
  while (value?.type === "Identifier") {
    if (seen.has(value)) return;
    seen.add(value);
    value = unwrapExpression(unmodifiedInitializer(value, call), TYPE_AND_PARENS);
  }
  return value;
}

function hasHoistedBinding(body: Node | Node[] | null, name: string): boolean {
  let found = false;
  for (const root of Array.isArray(body) ? body : body ? [body] : [])
    walk(root, (node) => {
      if (found || HOIST_BOUNDARIES.has(node.type)) return false;
      if (node.type === "VariableDeclaration" && node.kind === "var") {
        found = node.declarations.some((declaration) => patternBinds(declaration.id, name));
        return false;
      }
    });
  return found;
}

function localInitializer(
  identifier: IdentifierNode,
  call: CallNode,
  scopes?: Node[],
): Node | null | undefined {
  let scope =
    scopes?.at(0) ?? parentOf(identifier) ?? identifier.parent ?? parentOf(call) ?? call.parent;
  let scopeIndex = 0;
  while (scope) {
    const statements: Node[] = "body" in scope && Array.isArray(scope.body) ? [...scope.body] : [];
    if (scope.type === "SwitchStatement")
      statements.push(...scope.cases.flatMap((branch) => branch.consequent));
    const loopDeclaration =
      scope.type === "ForStatement"
        ? scope.init
        : scope.type === "ForInStatement" || scope.type === "ForOfStatement"
          ? scope.left
          : null;
    if (loopDeclaration?.type === "VariableDeclaration") statements.push(loopDeclaration);
    for (const statement of statements) {
      if (statement.type === "VariableDeclaration") {
        const declaration = statement.declarations.find((item) =>
          patternBinds(item.id, identifier.name),
        );
        if (declaration) {
          return statement.kind === "const" &&
            declaration.id.type === "Identifier" &&
            declaration.end <= identifier.start
            ? declaration.init
            : undefined;
        }
      }
      if (
        (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") &&
        statement.id?.name === identifier.name
      )
        return;
    }
    const hoistingBody =
      scope.type === "Program" || scope.type === "StaticBlock" || isFunctionNode(scope)
        ? scope.body
        : null;
    if (hasHoistedBinding(hoistingBody, identifier.name)) return;
    if (scope.type === "CatchClause" && patternBinds(scope.param, identifier.name)) return;
    if (declaresParam(scope, identifier.name)) return;
    if (
      (scope.type === "FunctionExpression" || scope.type === "ClassExpression") &&
      scope.id?.name === identifier.name
    )
      return;
    scope = scopes ? scopes.at(++scopeIndex) : (parentOf(scope) ?? scope.parent ?? undefined);
  }
}

function declaresParam(node: Node, name: string): boolean {
  return "params" in node && node.params.some((param: Node) => patternBinds(param, name));
}

/** A function, a type signature or the program: what `params` or `Program` marked before typing. */
function isExecutionScope(node: Node): boolean {
  return node.type === "Program" || "params" in node;
}

function lexicalAncestors(node: Node): Node[] {
  const ancestors: Node[] = [];
  for (
    let parent = parentOf(node) ?? node.parent;
    parent;
    parent = parentOf(parent) ?? parent.parent
  ) {
    ancestors.push(parent);
  }
  return ancestors;
}

function unmodifiedInitializer(identifier: IdentifierNode, call: CallNode): Node | undefined {
  const initializer = localInitializer(identifier, call);
  if (!initializer) return;
  let scope = parentOf(initializer) ?? initializer.parent;
  while (scope && scope.type !== "Program" && scope.type !== "BlockStatement")
    scope = parentOf(scope) ?? scope.parent;
  if (!scope) return;
  const initializerBlock = scope;
  const callAncestors = lexicalAncestors(call);
  const callExecutionScope = callAncestors.find(isExecutionScope);
  const initializerExecutionScope = lexicalAncestors(initializer).find(isExecutionScope);
  // Closure writes and repeated loop iterations can precede the inspected request.
  function hasUnsafeReference(node: Node, ancestors: Node[] = [], key?: string): boolean {
    const parent = ancestors.at(0);
    if (declaresParam(node, identifier.name)) return false;
    if (node.type === "Identifier" && node.name === identifier.name) {
      if (parent?.type === "VariableDeclarator" && key === "id") return false;
      if (parent?.type === "Property" && key === "key" && !parent.computed) return false;
      if (parent?.type === "MemberExpression" && key === "property" && !parent.computed)
        return false;
      if (node === identifier) return false;
      const referenceAncestors = [...ancestors, ...lexicalAncestors(initializerBlock)];
      if (localInitializer(node, call, referenceAncestors) !== initializer) return false;
      if (node.start > call.end) {
        const sharesLoop = callAncestors.some(
          (ancestor) => LOOP_TYPES.has(ancestor.type) && referenceAncestors.includes(ancestor),
        );
        if (
          !sharesLoop &&
          initializerExecutionScope === callExecutionScope &&
          referenceAncestors.find(isExecutionScope) === callExecutionScope
        )
          return false;
      }
      if (isFetchArgument(node, ancestors)) return false;
      if (
        parent?.type === "MemberExpression" &&
        key === "object" &&
        !parent.computed &&
        parent.property.name !== "headers"
      ) {
        const consumer = ancestors.at(1);
        if (consumer?.type === "VariableDeclarator" && consumer.init === parent) return false;
        if (consumer?.type === "ExpressionStatement") return false;
      }
      return true;
    }
    return Object.entries(node).some(([childKey, child]: [string, unknown]) => {
      if (childKey === "parent" || childKey.startsWith("__")) return false;
      const items: unknown[] = Array.isArray(child) ? child : [child];
      return items.some(
        (item) => isNode(item) && hasUnsafeReference(item, [node, ...ancestors], childKey),
      );
    });
  }
  return hasUnsafeReference(scope) ? undefined : initializer;
}

function isHeadersAccess(value: Node): value is NodeOf<"MemberExpression"> {
  return value.type === "MemberExpression" && memberKeyValue(value) === "headers";
}

/** Whether `node` is a call of `type` whose callee is the identifier `name`. */
function isCalleeNamed<T extends "CallExpression" | "NewExpression">(
  node: Node,
  type: T,
  name: string,
): node is NodeOf<T> {
  return (
    (node.type === "CallExpression" || node.type === "NewExpression") &&
    node.type === type &&
    node.callee.type === "Identifier" &&
    node.callee.name === name
  );
}

function isFetchArgument(node: Node, ancestors: Node[]): boolean {
  let value = node;
  for (const parent of ancestors) {
    if (parent.type === "CallExpression")
      return (
        parent.callee.type === "Identifier" &&
        parent.callee.name === "$fetch" &&
        parent.arguments[1] === value
      );
    if (
      unwrapExpression(parent, TYPE_AND_PARENS) === value ||
      (isHeadersAccess(parent) && parent.object === value) ||
      (parent.type === "SpreadElement" && parent.argument === value) ||
      (parent.type === "Property" &&
        parent.value === value &&
        propertyName(parent) === "headers") ||
      parent.type === "ObjectExpression"
    ) {
      value = parent;
    } else return false;
  }
  return false;
}
