import type { SFCDescriptor } from "@vue/compiler-sfc";
import {
  createRule,
  type ImportGraph,
  type RuleContext,
  type RuleVisitor,
  type TemplateExpressionNode,
} from "../../../core/index.js";
import { isClientGuardedExecution } from "../../../core/internal/doctor-helpers.js";
import { runVisitors } from "../../../core/internal/rule-runner.js";
import {
  analyzeScript,
  fileScriptScope,
  type ScopeReference,
} from "../../../core/internal/script-scope.js";
import { createVueScriptForParsing, parseSfcFile } from "../../../core/internal/sfc.js";
import {
  parseTemplateHandler,
  templateExpressionReferences,
} from "../../../core/internal/template.js";
import {
  TemplateNodeType,
  walkScriptLocal,
  walkTemplate,
  type AnyNode,
} from "../../../core/rule-authoring.js";
import {
  isPiniaSource,
  isTransformedAppFile,
  nuxtForFile,
  resolvedCalleeImport,
} from "../../pinia/rules/shared.js";
import { diagnostics } from "../diagnostics.js";
import { isClientOnlyPath, isRenderedTemplateName, isRuntimeAppFile } from "./nuxt/shared.js";

const RULE_ID = "vueuse/ssr/require-init-on-mounted-storage";

const STORAGE_COMPOSABLES: Record<string, { options: number; storage?: number }> = {
  useLocalStorage: { options: 2 },
  useSessionStorage: { options: 2 },
  useStorage: { options: 3, storage: 2 },
};

const BROWSER_STORAGES = new Set([
  "localStorage",
  "sessionStorage",
  "window.localStorage",
  "window.sessionStorage",
]);

// Callbacks that run during setup and feed rendered state, so a storage read inside them
// still reaches the hydrating render. Effects only feed it when they assign state.
const RENDER_CALLBACKS = new Set(["computed", "reactiveComputed"]);
const EFFECT_CALLBACKS = new Set(["watchEffect", "watchSyncEffect"]);

const DEFERRED_CALLBACKS = new Set([
  "onMounted",
  "onBeforeMount",
  "onActivated",
  "nextTick",
  "onNuxtReady",
]);

const WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "ParenthesizedExpression",
  "ConditionalExpression",
  "LogicalExpression",
]);

export const requireInitOnMountedStorage = createRule({
  meta: {
    id: RULE_ID,
    title: "Initialize VueUse browser storage on mount in SSR apps",
    category: "hydration",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vueuse.org/core/useStorage/#initonmounted",
    requires: { script: true, nuxt: true, crossFile: true },
    cacheScope: "none",
    prefilter: { names: Object.keys(STORAGE_COMPOSABLES) },
  },
  async create(ctx) {
    if (!ctx.project.ssr) return;
    if (!isRuntimeAppFile(ctx) || isClientOnlyPath(ctx.file.relativePath)) return;
    const pending: Array<{ call: AnyNode; composable: string; store: AnyNode; keys: string[] }> =
      [];
    await runVisitors([storageVisitor(ctx, pending)], ctx.file);
    if (!pending.length) return;
    const graph = await ctx.inventory.importGraph();
    for (const { call, composable, store, keys } of pending) {
      if (await storeKeysReachRender(ctx, graph, store, keys))
        reportStorage(ctx, call, renderMismatch(composable, true));
    }
  },
});

function storageVisitor(
  ctx: RuleContext,
  pending: Array<{ call: AnyNode; composable: string; store: AnyNode; keys: string[] }>,
): RuleVisitor {
  const imported = new Map<string, string>();
  const shadowed: Array<{ name: string; scope: AnyNode }> = [];
  const calls: AnyNode[] = [];
  const identifiers: AnyNode[] = [];
  const returns: AnyNode[] = [];
  return {
    ImportDeclaration(node: AnyNode) {
      if (node.source?.value !== "@vueuse/core" || node.importKind === "type") {
        for (const specifier of node.specifiers ?? [])
          if (specifier.local?.name)
            shadowed.push({ name: specifier.local.name, scope: ownerFunction(node) });
        return;
      }
      for (const specifier of node.specifiers ?? []) {
        if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
        const name = String(specifier.imported?.name ?? specifier.imported?.value);
        if (name in STORAGE_COMPOSABLES) imported.set(specifier.local.name, name);
      }
    },
    CallExpression(node: AnyNode) {
      calls.push(node);
    },
    FunctionDeclaration(node: AnyNode) {
      if (node.id?.name) shadowed.push({ name: node.id.name, scope: ownerFunction(node) });
      for (const parameter of node.params ?? []) collectPatternBindings(parameter, node, shadowed);
    },
    FunctionExpression(node: AnyNode) {
      for (const parameter of node.params ?? []) collectPatternBindings(parameter, node, shadowed);
    },
    ArrowFunctionExpression(node: AnyNode) {
      for (const parameter of node.params ?? []) collectPatternBindings(parameter, node, shadowed);
    },
    CatchClause(node: AnyNode) {
      if (node.param) collectPatternBindings(node.param, node, shadowed);
    },
    VariableDeclarator(node: AnyNode) {
      collectPatternBindings(node.id, ownerFunction(node), shadowed);
    },
    Identifier(node: AnyNode) {
      identifiers.push(node);
    },
    ReturnStatement(node: AnyNode) {
      returns.push(node);
    },
    "Program:exit"() {
      const scope = fileScriptScope(ctx);
      const references = new Map<number, ScopeReference>();
      for (const reference of scope?.references.values() ?? [])
        references.set(reference.identifier.range[0], reference);
      const referenceOf = (identifier: AnyNode) => references.get(identifier.start);
      const isPiniaCall = piniaCallResolver(ctx, referenceOf);
      for (const call of calls) {
        if (call.callee?.type !== "Identifier") continue;
        const name = call.callee.name;
        const composable = isShadowedAtCall(name, call, shadowed)
          ? undefined
          : (imported.get(name) ?? autoImportedComposable(ctx, name));
        if (!composable || call.arguments.some((arg: AnyNode) => arg.type === "SpreadElement"))
          continue;
        if (isInsideCallback(call, DEFERRED_CALLBACKS)) continue;
        if (isInsideDeferredFunction(call, calls)) continue;
        const storage = explicitBrowserStorage(ctx, call, composable);
        if (storage && isTemplateEventOnly(ctx, call, references)) continue;
        if (storage && !isClientGuardedExecution(call)) {
          reportStorage(ctx, call, {
            why: `${composable}() receives ${storage}, which does not exist on the server, so server rendering throws before initOnMounted can defer the read.`,
            fix: `Use ${storage.endsWith("sessionStorage") ? "useSessionStorage" : "useLocalStorage"}(key, value, { initOnMounted: true }), which only touches browser storage on the client, or use useCookie() for state the server must render.`,
          });
          continue;
        }
        if (!usesBrowserStorage(ctx, call, composable)) continue;
        const eager = readsOnSetup(call, composable);
        const setup = ownerFunction(call);
        const store = setup?.__doctorParent;
        if (store?.arguments?.[1] === setup && isPiniaCall(store, "defineStore")) {
          const state = returnedStorage(call, setup, returns, calls, referenceOf, isPiniaCall);
          if (state.unprotected || state.delegated) {
            reportStorage(ctx, call, {
              why: state.unprotected
                ? `Pinia hydration writes the server's default value over the returned storage ref, and ${composable}() can save it over the user's stored value. initOnMounted alone does not prevent this.`
                : `The store passes the ${composable}() ref to a helper and returns part of its result. If the returned state exposes that ref, Pinia hydration can overwrite its stored value.`,
              fix: "If returning the storage ref as Pinia state, wrap it in skipHydrate() from pinia to prevent a payload overwrite. For first-render parity when the store is created in component setup, also defer the storage read with { initOnMounted: true }; use useCookie() for state the server must render.",
            });
            continue;
          }
          if (state.keys.length) {
            if (eager) pending.push({ call, composable, store, keys: state.keys });
            continue;
          }
        }
        if (eager && reachesRender(ctx, call, identifiers))
          reportStorage(ctx, call, renderMismatch(composable));
      }
    },
  };
}

function reportStorage(ctx: RuleContext, call: AnyNode, details: { why: string; fix: string }) {
  ctx.helpers.report(ctx, call, diagnostics.NUXT0085(details), {
    ruleId: RULE_ID,
    severity: ctx.severity,
    category: "hydration",
  });
}

function renderMismatch(composable: string, store = false) {
  return {
    why: `${composable}() reads browser storage while the component hydrates, but the server rendered the default value, so the stored value causes a hydration mismatch.${store ? " skipHydrate() prevents a Pinia payload overwrite, not a render mismatch." : ""}`,
    fix: `Pass { initOnMounted: true } to ${composable}() so it reads storage after mount${store ? " when the store is first created in component setup" : ""}, or use useCookie() for state the server must render.`,
  };
}

type ReferenceOf = (identifier: AnyNode) => ScopeReference | undefined;

function isTemplateEventOnly(
  ctx: RuleContext,
  call: AnyNode,
  references: ReadonlyMap<number, ScopeReference>,
) {
  const template = ctx.file.templateAst;
  const setup = (ctx.file.sfc?.descriptor as SFCDescriptor | undefined)?.scriptSetup;
  const callback = ownerFunction(call);
  const binding =
    callback?.type === "FunctionDeclaration"
      ? callback.id
      : callback?.__doctorParent?.type === "VariableDeclarator" &&
          callback.__doctorParent.init === callback
        ? callback.__doctorParent.id
        : undefined;
  if (
    !template ||
    !setup ||
    binding?.type !== "Identifier" ||
    binding.start < setup.loc.start.offset ||
    binding.end > setup.loc.end.offset ||
    ownerFunction(callback)?.type !== "Program"
  )
    return false;
  for (const reference of references.values()) {
    if (
      reference.isRead() &&
      reference.resolved?.identifiers.some((id) => id.range[0] === binding.start)
    )
      return false;
  }
  let event = false;
  let mayRunDuringRender = false;
  const check = (
    expression: TemplateExpressionNode | undefined,
    deferred = false,
    handler = false,
  ) => {
    if (!expression || expression.isStatic || !expression.content.trim()) return;
    const ast = handler
      ? parseTemplateHandler(expression)
      : ctx.helpers.parseTemplateExpression(expression);
    if (!ast) {
      if (!deferred) mayRunDuringRender = true;
      return;
    }
    if (!templateExpressionReferences(ast).some(({ id }) => id.name === binding.name)) return;
    if (deferred) event = true;
    else mayRunDuringRender = true;
  };
  walkTemplate(template, (node, parent) => {
    if (node.type === TemplateNodeType.INTERPOLATION) check(node.content);
    if (node.type !== TemplateNodeType.DIRECTIVE) return;
    check(node.arg);
    const handler = node.name === "on" && !!node.arg;
    const deferred = handler && parent?.type === TemplateNodeType.ELEMENT && parent.tagType === 0;
    check(node.exp, deferred, handler);
  });
  return event && !mayRunDuringRender;
}

function piniaCallResolver(ctx: RuleContext, referenceOf: ReferenceOf) {
  const nuxt = nuxtForFile(ctx, ctx.file.path);
  const implicit =
    !!nuxt?.autoImportEnabled && isTransformedAppFile(ctx.file.path, ctx.file.relativePath, nuxt);
  return (call: AnyNode, name: string) => {
    if (call?.type !== "CallExpression" || call.optional) return false;
    const callee = unwrap(call.callee);
    const binding = resolvedCalleeImport(
      callee,
      (identifier) => {
        const reference = referenceOf(identifier);
        return implicit || reference?.resolved ? reference : undefined;
      },
      nuxt,
    );
    if (binding) return binding.name === name && isPiniaSource(binding.from);
    return (
      name === "defineStore" &&
      implicit &&
      !nuxt?.autoImportsAuthoritative &&
      !nuxt?.autoImports.has(name) &&
      callee?.type === "Identifier" &&
      callee.name === name &&
      referenceOf(callee)?.resolved === null
    );
  };
}

function constDefinition(node: AnyNode, referenceOf: ReferenceOf) {
  if (node?.type !== "Identifier") return undefined;
  const variable = referenceOf(node)?.resolved;
  if (variable?.defs.length !== 1) return undefined;
  const definition = variable.defs[0];
  return definition?.type === "Variable" && definition.parent.kind === "const"
    ? definition.node
    : undefined;
}

function returnedStorage(
  call: AnyNode,
  setup: AnyNode,
  returns: AnyNode[],
  calls: AnyNode[],
  referenceOf: ReferenceOf,
  isPiniaCall: (node: AnyNode, name: string) => boolean,
) {
  function trace(
    node: AnyNode,
    seen = new Set<number>(),
  ): "ref" | "marked" | "delegated" | undefined {
    const value = unwrap(node);
    if (!value || seen.has(value.start)) return undefined;
    if (value.type === "CallExpression" && value.start === call.start && value.end === call.end)
      return "ref";
    seen.add(value.start);
    if (isPiniaCall(value, "skipHydrate")) {
      const source = trace(value.arguments[0], seen);
      return source === "ref" || source === "marked" ? "marked" : undefined;
    }
    const definition = constDefinition(value, referenceOf);
    if (!definition || definition.range[0] >= value.start) return undefined;
    const init = unwrap(definition.init);
    if (definition.id.type === "Identifier") return trace(init, seen);
    if (
      definition.id.type === "ObjectPattern" &&
      init?.type === "CallExpression" &&
      init.arguments.some(
        (arg: AnyNode) =>
          unwrap(arg)?.type === "ObjectExpression" &&
          unwrap(arg).properties.some(
            (property: AnyNode) =>
              property.type === "Property" && trace(property.value, new Set(seen)) === "ref",
          ),
      )
    )
      return "delegated";
    return undefined;
  }

  const setupReturns =
    setup.body.type === "BlockStatement"
      ? returns.filter((node) => ownerFunction(node) === setup)
      : [];
  const markedAt = calls.find(
    (candidate) =>
      candidate.__doctorParent?.type === "ExpressionStatement" &&
      candidate.__doctorParent.__doctorParent === setup.body &&
      isPiniaCall(candidate, "skipHydrate") &&
      trace(candidate.arguments[0]) === "ref",
  )?.start;
  const results =
    setup.body.type === "BlockStatement"
      ? setupReturns.map((node) => unwrap(node.argument))
      : [unwrap(setup.body)];
  const keys = new Set<string>();
  let unprotected = false;
  let delegated = false;
  for (const result of results) {
    const definition = constDefinition(result, referenceOf);
    const object = definition?.id.type === "Identifier" ? unwrap(definition.init) : result;
    if (object?.type !== "ObjectExpression") continue;
    for (const property of object.properties) {
      if (property.type !== "Property" || property.kind !== "init") continue;
      const origin = trace(property.value);
      if (origin === "delegated") delegated = true;
      const marked =
        origin === "marked" ||
        (origin === "ref" && markedAt !== undefined && markedAt < result.start);
      if (origin === "ref" && !marked) unprotected = true;
      const key = propertyName(property);
      if (marked && key !== undefined) keys.add(key);
    }
  }
  return { unprotected, delegated, keys: [...keys] };
}

async function storeKeysReachRender(
  ctx: RuleContext,
  graph: ImportGraph,
  store: AnyNode,
  keys: string[],
) {
  const declaration = store.__doctorParent;
  const exported =
    declaration?.type === "VariableDeclarator" &&
    declaration.id.type === "Identifier" &&
    declaration.__doctorParent?.__doctorParent?.type === "ExportNamedDeclaration"
      ? declaration.id.name
      : undefined;
  if (!exported) return false;
  const importers = new Map<string, Set<string>>();
  for (const edge of graph.importersOf(ctx.file.path)) {
    if (edge.typeOnly || !edge.from.endsWith(".vue") || /\.(client|server)\.vue$/.test(edge.from))
      continue;
    if (edge.kind !== "import" && edge.kind !== "auto-import") continue;
    const sources = importers.get(edge.from) ?? new Set<string>();
    sources.add(edge.kind === "import" ? edge.specifier : "");
    importers.set(edge.from, sources);
  }
  for (const [file, sources] of importers) {
    const text = ctx.fs.readText(file);
    if (!text) continue;
    const sfc = await parseSfcFile(file, text);
    const setup = sfc.descriptor.scriptSetup;
    const templateAst = sfc.getTemplateAst();
    if (!setup || !templateAst) continue;
    const script = createVueScriptForParsing(sfc.descriptor, text);
    const scope = analyzeScript(script.text, /[jt]sx$/.test(script.lang) ? "tsx" : "ts");
    if (!scope) continue;
    const consumer = { ...ctx, file: { ...ctx.file, templateAst } };
    let rendered = false;
    walkScriptLocal(scope.ast, (node) => {
      if (
        rendered ||
        node.type !== "VariableDeclarator" ||
        node.id.type !== "Identifier" ||
        node.start < setup.loc.start.offset ||
        node.start >= setup.loc.end.offset
      )
        return;
      const call = unwrap(node.init);
      if (call?.type !== "CallExpression" || call.callee?.type !== "Identifier") return;
      const reference = scope.references.get(call.callee);
      if (!reference || reference.from.type !== "module") return;
      const definition = reference.resolved?.defs[0];
      const matches = !reference.resolved
        ? sources.has("") && call.callee.name === exported
        : definition?.type === "ImportBinding" &&
          definition.parent.type === "ImportDeclaration" &&
          definition.parent.importKind !== "type" &&
          definition.node.type === "ImportSpecifier" &&
          definition.node.importKind !== "type" &&
          sources.has(String(definition.parent.source.value)) &&
          ("name" in definition.node.imported
            ? definition.node.imported.name
            : definition.node.imported.value) === exported;
      if (matches && keys.some((key) => isRenderedTemplateName(consumer, node.id.name, key)))
        rendered = true;
    });
    if (rendered) return true;
  }
  return false;
}

function autoImportedComposable(ctx: RuleContext, name: string): string | undefined {
  if (name !== "useLocalStorage" && name !== "useSessionStorage") return undefined;
  const nuxt = ctx.project.nuxt;
  const entry = nuxt?.autoImports.get(name);
  if (entry) return entry.from === "@vueuse/core" ? name : undefined;
  if (nuxt?.autoImportsAuthoritative || nuxt?.autoImportEnabled === false) return undefined;
  return hasVueUseNuxt(ctx) ? name : undefined;
}

function hasVueUseNuxt(ctx: RuleContext) {
  if (ctx.project.nuxt?.modules?.some((module) => module.name === "@vueuse/nuxt")) return true;
  const path = ctx.file.relativePath.replace(/\\/g, "/");
  let owner: { root: string; packages: Record<string, string> } | undefined;
  for (const item of ctx.project.workspacePackages ?? []) {
    const inside = item.root === "." || path.startsWith(`${item.root}/`);
    if (inside && (!owner || item.root.length > owner.root.length)) owner = item;
  }
  return Boolean(owner && "@vueuse/nuxt" in owner.packages);
}

function usesBrowserStorage(ctx: RuleContext, call: AnyNode, composable: string) {
  const shape = STORAGE_COMPOSABLES[composable]!;
  if (shape.storage !== undefined) {
    const storage = call.arguments?.[shape.storage];
    // With ssrHandlers enabled, @vueuse/nuxt backs the default storage of useStorage() with
    // cookies. Doctor cannot see that module option, so it skips the default storage there.
    if (!storage || isUndefined(storage)) {
      if (hasVueUseNuxt(ctx)) return false;
    } else if (!BROWSER_STORAGES.has(ctx.helpers.getNodeName(storage) ?? "")) return false;
  }
  return true;
}

function readsOnSetup(call: AnyNode, composable: string) {
  const options = unwrap(call.arguments?.[STORAGE_COMPOSABLES[composable]!.options]);
  if (!options || isUndefined(options)) return true;
  if (options.type !== "ObjectExpression") return false;
  let initOnMounted: AnyNode;
  for (const property of options.properties ?? []) {
    if (property.type !== "Property") return false;
    if (propertyName(property) === "initOnMounted") initOnMounted = unwrap(property.value);
  }
  if (!initOnMounted) return true;
  return initOnMounted.type === "Literal" && initOnMounted.value === false;
}

function reachesRender(
  ctx: RuleContext,
  call: AnyNode,
  identifiers: AnyNode[],
  depth = 0,
): boolean {
  const binding = boundIdentifier(call);
  if (!binding) return !isDiscarded(call);
  if (depth > 4) return false;
  const owner = ownerFunction(binding);
  if (owner?.type === "Program" && !ctx.file.relativePath.endsWith(".vue")) return true;
  if (owner?.type === "Program" && isRenderedTemplateName(ctx, binding.name)) return true;
  return identifiers.some(
    (identifier) =>
      identifier !== binding &&
      identifier.name === binding.name &&
      isReference(identifier) &&
      isWithin(identifier, owner) &&
      isRenderReference(ctx, identifier, owner, identifiers, depth),
  );
}

function explicitBrowserStorage(ctx: RuleContext, call: AnyNode, composable: string) {
  const index = STORAGE_COMPOSABLES[composable]!.storage;
  if (index === undefined) return undefined;
  const name = ctx.helpers.getNodeName(call.arguments?.[index]) ?? "";
  return BROWSER_STORAGES.has(name) ? name : undefined;
}

// A function such as `const init = () => useLocalStorage(...)` that the file only hands to
// onMounted() or another deferred callback runs after hydration.
function isInsideDeferredFunction(
  node: AnyNode,
  calls: AnyNode[],
  seen = new Set<string>(),
): boolean {
  for (let current = node.__doctorParent; current; current = current.__doctorParent) {
    if (!isFunction(current)) continue;
    const name =
      current.type === "FunctionDeclaration"
        ? current.id?.name
        : current.__doctorParent?.type === "VariableDeclarator" &&
            current.__doctorParent.init === current
          ? current.__doctorParent.id?.name
          : undefined;
    if (!name) return false;
    if (seen.has(name)) return false;
    seen.add(name);
    const uses = calls.filter(
      (call) =>
        (call.callee?.type === "Identifier" && call.callee.name === name) ||
        call.arguments?.some(
          (argument: AnyNode) => argument.type === "Identifier" && argument.name === name,
        ),
    );
    if (!uses.length) return false;
    return uses.every((call) => {
      if (
        DEFERRED_CALLBACKS.has(calleeName(call)) &&
        call.arguments?.some(
          (argument: AnyNode) => argument.type === "Identifier" && argument.name === name,
        )
      )
        return true;
      if (isInsideCallback(call, DEFERRED_CALLBACKS)) return true;
      const caller = ownerFunction(call);
      if (!caller || caller.type === "Program") return false;
      return isInsideDeferredFunction(caller, calls, seen);
    });
  }
  return false;
}

function isDiscarded(call: AnyNode) {
  let current = call;
  while (WRAPPERS.has(current.__doctorParent?.type)) current = current.__doctorParent;
  return current.__doctorParent?.type === "ExpressionStatement";
}

function boundIdentifier(call: AnyNode): AnyNode {
  let current = call;
  let parent = current.__doctorParent;
  while (parent && WRAPPERS.has(parent.type) && parent.test !== current) {
    current = parent;
    parent = current.__doctorParent;
  }
  if (parent?.type === "AwaitExpression") return null;
  return parent?.type === "VariableDeclarator" &&
    parent.init === current &&
    parent.id?.type === "Identifier"
    ? parent.id
    : null;
}

function isRenderReference(
  ctx: RuleContext,
  identifier: AnyNode,
  owner: AnyNode,
  identifiers: AnyNode[],
  depth: number,
) {
  const parent = identifier.__doctorParent;
  if (
    parent?.type === "MemberExpression" &&
    parent.object === identifier &&
    parent.__doctorParent?.type === "AssignmentExpression" &&
    parent.__doctorParent.operator === "=" &&
    parent.__doctorParent.left === parent
  )
    return false;
  let child = identifier;
  for (let current = parent; current && current !== owner; current = current.__doctorParent) {
    if (current.type === "CallExpression" && calleeName(current) === "watch") {
      if (current.arguments?.[0] === child) return false;
    }
    if (current.type === "CallExpression" && isConsoleCall(current)) return false;
    if (isFunction(current)) {
      const computed = computedCall(current);
      // A computed() is lazy, so its storage read only matters when the computed is rendered.
      if (computed) return reachesRender(ctx, computed, identifiers, depth + 1);
      if (!isRenderCallback(current, ctx, identifiers)) return false;
    }
    child = current;
  }
  return true;
}

function isConsoleCall(call: AnyNode) {
  const callee = unwrap(call.callee);
  return (
    callee?.type === "MemberExpression" &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "console"
  );
}

function computedCall(fn: AnyNode): AnyNode {
  const parent = fn.__doctorParent;
  if (parent?.type === "CallExpression" && parent.arguments?.[0] === fn)
    return RENDER_CALLBACKS.has(calleeName(parent)) ? parent : undefined;
  if (parent?.type === "Property" && propertyName(parent) === "get" && parent.value === fn) {
    const object = parent.__doctorParent;
    const call = object?.__doctorParent;
    if (
      call?.type === "CallExpression" &&
      call.arguments?.[0] === object &&
      calleeName(call) === "computed"
    )
      return call;
  }
  return undefined;
}

function isRenderCallback(fn: AnyNode, ctx?: RuleContext, identifiers?: AnyNode[]) {
  const parent = fn.__doctorParent;
  return (
    parent?.type === "CallExpression" &&
    parent.arguments?.[0] === fn &&
    EFFECT_CALLBACKS.has(calleeName(parent)) &&
    assignsState(fn, ctx, identifiers)
  );
}

// Writes to `state.value` or `store.field` can feed the render; writes to plain locals cannot.
function assignsState(fn: AnyNode, ctx?: RuleContext, identifiers: AnyNode[] = []) {
  let assigns = false;
  walkScriptLocal(fn.body, (node) => {
    const target =
      node.type === "AssignmentExpression"
        ? node.left
        : node.type === "UpdateExpression"
          ? node.argument
          : undefined;
    const unwrapped = unwrap(target);
    if (unwrapped?.type === "MemberExpression") assigns = true;
    if (unwrapped?.type === "Identifier" && ctx && isRenderedTemplateName(ctx, unwrapped.name)) {
      const declaration = identifiers.find(
        (identifier) =>
          identifier.name === unwrapped.name &&
          identifier.__doctorParent?.type === "VariableDeclarator" &&
          identifier.__doctorParent.id === identifier,
      );
      if (declaration && !isWithin(declaration, fn)) assigns = true;
    }
  });
  return assigns;
}

function isShadowedAtCall(
  name: string,
  call: AnyNode,
  declarations: Array<{ name: string; scope: AnyNode }>,
) {
  return declarations.some(({ name: declared, scope }) => {
    if (declared !== name) return false;
    if (scope.type === "Program") return true;
    return isWithin(call, scope);
  });
}

function collectPatternBindings(
  pattern: AnyNode,
  scope: AnyNode,
  declarations: Array<{ name: string; scope: AnyNode }>,
) {
  if (!pattern) return;
  if (pattern.type === "Identifier") {
    declarations.push({ name: pattern.name, scope });
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    collectPatternBindings(pattern.left, scope, declarations);
    return;
  }
  if (pattern.type === "RestElement") {
    collectPatternBindings(pattern.argument, scope, declarations);
    return;
  }
  if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements ?? [])
      collectPatternBindings(element, scope, declarations);
    return;
  }
  if (pattern.type === "ObjectPattern") {
    for (const property of pattern.properties ?? []) {
      if (property.type === "Property") collectPatternBindings(property.value, scope, declarations);
      else if (property.type === "RestElement")
        collectPatternBindings(property.argument, scope, declarations);
    }
  }
}

function isInsideCallback(node: AnyNode, names: Set<string>) {
  for (let current = node.__doctorParent; current; current = current.__doctorParent) {
    if (!isFunction(current)) continue;
    const parent = current.__doctorParent;
    if (parent?.type === "CallExpression" && parent.arguments?.includes(current)) {
      if (names.has(calleeName(parent))) return true;
      if (calleeName(parent) === "watch" && parent.arguments[0] !== current) return true;
    }
  }
  return false;
}

function isReference(identifier: AnyNode) {
  const parent = identifier.__doctorParent;
  if (!parent) return false;
  if (parent.type === "MemberExpression" && parent.property === identifier && !parent.computed)
    return false;
  if (
    parent.type === "Property" &&
    parent.key === identifier &&
    !parent.computed &&
    !parent.shorthand
  )
    return false;
  if (parent.type === "VariableDeclarator" && parent.id === identifier) return false;
  if (parent.type.startsWith("TS")) return false;
  return true;
}

function ownerFunction(node: AnyNode): AnyNode {
  let current = node.__doctorParent;
  while (current && !isFunction(current) && current.type !== "Program")
    current = current.__doctorParent;
  return current;
}

function isWithin(node: AnyNode, ancestor: AnyNode) {
  for (let current = node; current; current = current.__doctorParent)
    if (current === ancestor) return true;
  return false;
}

function isFunction(node: AnyNode) {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

function calleeName(call: AnyNode): string {
  return call.callee?.type === "Identifier" ? call.callee.name : "";
}

function propertyName(property: AnyNode): string | undefined {
  if (property.computed) return undefined;
  return property.key?.type === "Identifier" ? property.key.name : property.key?.value;
}

function unwrap(node: AnyNode): AnyNode {
  let current = node;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "ParenthesizedExpression")
  )
    current = current.expression;
  return current;
}

function isUndefined(node: AnyNode) {
  return node.type === "Identifier" && node.name === "undefined";
}
