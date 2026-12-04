import type { Expression, Program } from "oxc-parser";
import {
  createRule,
  type ImportGraph,
  type RuleContext,
  type RuleVisitor,
} from "../../../core/index.js";
import { isClientGuardedExecution } from "../../../core/internal/doctor-helpers/guard-context.js";
import { runVisitors } from "../../../core/internal/rule-runner.js";
import {
  analyzeScript,
  fileScriptScope,
  type ScopeReference,
} from "../../../core/internal/script-scope.js";
import { createVueScriptForParsing, parseSfcFile } from "../../../core/internal/sfc.js";
import { walkScriptLocal } from "../../../core/rule-authoring.js";
import {
  isPiniaSource,
  isTransformedAppFile,
  nuxtForFile,
  resolvedCalleeImport,
} from "../../pinia/rules/shared.js";
import { diagnostics } from "../diagnostics.js";
import {
  localEvidence,
  provenBrowserGlobalSsrCaller,
  storageComposableCallSites,
} from "./nuxt/browser-global-callers.js";
import { moduleExportName } from "./nuxt/browser-global-callers/syntax.js";
import { getRenderedReferences } from "./nuxt/execution-evidence.js";
import { storageRendersOnServer } from "./nuxt/storage-render-context.js";
import { isClientOnlyPath, isRenderedTemplateName, isRuntimeAppFile } from "./nuxt/shared.js";
import {
  isFunctionNode,
  isNode,
  parentOf,
  scopeNode,
  type FunctionNode,
  type Node,
  type NodeOf,
  type NodeType,
} from "../../../core/ast.js";

type Call = NodeOf<"CallExpression">;
type Identifier = NodeOf<"Identifier">;
/** The function or program a node runs in. */
type Owner = FunctionNode | Program;
/** A property key's value: a name, or a literal key's value such as `1` in `{ 1: x }`. */
type KeyValue = NodeOf<"Literal">["value"];
type Shadow = { name: string; scope: Node | undefined };
type Pending = { call: Call; composable: StorageComposable; store: Call; keys: KeyValue[] };

const RULE_ID = "vueuse/ssr/require-init-on-mounted-storage";

type StorageComposable = "useLocalStorage" | "useSessionStorage" | "useStorage";
/** The argument positions of each storage composable's options and storage. */
const STORAGE_COMPOSABLES: Record<StorageComposable, { options: number; storage?: number }> = {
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

const WRAPPERS: ReadonlySet<NodeType> = new Set<NodeType>([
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
    if (!storageRendersOnServer(ctx, ctx.file.path)) return;
    const pending: Pending[] = [];
    await runVisitors([storageVisitor(ctx, pending)], ctx.file);
    if (!pending.length) return;
    const graph = await ctx.inventory.importGraph();
    for (const { call, composable, store, keys } of pending) {
      if (await storeKeysReachRender(ctx, graph, store, keys))
        reportStorage(ctx, call, renderMismatch(composable, true));
    }
  },
});

function isStorageComposable(name: string): name is StorageComposable {
  return name in STORAGE_COMPOSABLES;
}

function storageVisitor(ctx: RuleContext, pending: Pending[]): RuleVisitor {
  const imported = new Map<string, StorageComposable>();
  const shadowed: Shadow[] = [];
  const calls: Call[] = [];
  const identifiers: Identifier[] = [];
  const returns: NodeOf<"ReturnStatement">[] = [];
  return {
    ImportDeclaration(node) {
      if (node.source.value !== "@vueuse/core" || node.importKind === "type") {
        for (const specifier of node.specifiers)
          shadowed.push({ name: specifier.local.name, scope: ownerFunction(node) });
        return;
      }
      for (const specifier of node.specifiers) {
        if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
        const name = moduleExportName(specifier.imported);
        if (isStorageComposable(name)) imported.set(specifier.local.name, name);
      }
    },
    CallExpression(node) {
      calls.push(node);
    },
    FunctionDeclaration(node: NodeOf<"FunctionDeclaration">) {
      if (node.id) shadowed.push({ name: node.id.name, scope: ownerFunction(node) });
      for (const parameter of node.params) collectPatternBindings(parameter, node, shadowed);
    },
    FunctionExpression(node: NodeOf<"FunctionExpression">) {
      for (const parameter of node.params) collectPatternBindings(parameter, node, shadowed);
    },
    ArrowFunctionExpression(node: NodeOf<"ArrowFunctionExpression">) {
      for (const parameter of node.params) collectPatternBindings(parameter, node, shadowed);
    },
    CatchClause(node) {
      if (node.param) collectPatternBindings(node.param, node, shadowed);
    },
    VariableDeclarator(node) {
      collectPatternBindings(node.id, ownerFunction(node), shadowed);
    },
    Identifier(node) {
      identifiers.push(node);
    },
    ReturnStatement(node) {
      returns.push(node);
    },
    "Program:exit"(program) {
      const scope = fileScriptScope(ctx);
      const references = new Map<number, ScopeReference>();
      for (const reference of scope?.references.values() ?? [])
        references.set(reference.identifier.range[0], reference);
      const referenceOf = (identifier: Identifier) => references.get(identifier.start);
      const isPiniaCall = piniaCallResolver(ctx, referenceOf);
      const nuxt = nuxtForFile(ctx, ctx.file.path);
      const guardContext = { source: ctx.file.text, nuxt, vueSfc: ctx.file.path.endsWith(".vue") };
      const isVueUseClientFlag = (node: Node) => {
        const binding = resolvedCalleeImport(node, referenceOf, nuxt);
        return (
          binding?.name === "isClient" &&
          (binding.from === "@vueuse/core" || binding.from === "@vueuse/shared")
        );
      };
      for (const call of calls) {
        if (call.callee.type !== "Identifier") continue;
        const name = call.callee.name;
        const composable = isShadowedAtCall(name, call, shadowed)
          ? undefined
          : (imported.get(name) ?? autoImportedComposable(ctx, name));
        if (!composable || call.arguments.some((arg) => arg.type === "SpreadElement")) continue;
        if (isInsideCallback(call, DEFERRED_CALLBACKS)) continue;
        if (isInsideDeferredFunction(call, calls)) continue;
        const setup = ownerFunction(call);
        const store = parentOf(setup);
        const inPiniaSetup =
          isFunctionNode(setup) &&
          store?.type === "CallExpression" &&
          store.arguments[1] === setup &&
          isPiniaCall(store, "defineStore");
        const storage = explicitBrowserStorage(ctx, call, composable);
        if (storage && !isClientGuardedExecution(call, guardContext, isVueUseClientFlag)) {
          if (inPiniaSetup || provenBrowserGlobalSsrCaller(ctx, call))
            reportStorage(ctx, call, {
              why: `${composable}() receives ${storage}, which does not exist on the server, so server rendering throws before initOnMounted can defer the read.`,
              fix: `Use ${storage.endsWith("sessionStorage") ? "useSessionStorage" : "useLocalStorage"}(key, value, { initOnMounted: true }), which only touches browser storage on the client, or use useCookie() for state the server must render.`,
            });
          continue;
        }
        if (!usesBrowserStorage(ctx, call, composable)) continue;
        const eager = readsOnSetup(call, composable);
        if (inPiniaSetup) {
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
        if (!eager) continue;
        const evidence = storageRenderEvidence(ctx, program, call, identifiers, calls);
        if (evidence.render === "none") continue;
        reportStorage(
          ctx,
          call,
          {
            why:
              evidence.render === "partial"
                ? `${composable}() reads browser storage before mount. Doctor could not trace the stored value to SSR output. A hydration mismatch is possible if it changes the first client render.`
                : `${composable}() can read browser storage before the first client render. The server uses the default value, so a different stored value can cause a hydration mismatch.`,
            fix: evidence.setupRead
              ? `Pass { initOnMounted: true } to ${composable}(). Move the setup read into onMounted() or a watcher that runs after storage initializes, or use useCookie() for state the server must render.`
              : evidence.render === "partial"
                ? `Before passing { initOnMounted: true } to ${composable}(), check for one-time setup reads and move them until after storage initializes. Use useCookie() instead for state the server must render.`
                : `Pass { initOnMounted: true } to ${composable}() so it reads storage after mount, or use useCookie() for state the server must render.`,
          },
          evidence.render === "partial",
        );
      }
    },
  };
}

function reportStorage(
  ctx: RuleContext,
  call: Node,
  details: { why: string; fix: string },
  partial = false,
) {
  ctx.helpers.report(ctx, call, diagnostics.NUXT0085(details), {
    ruleId: RULE_ID,
    severity: ctx.severity,
    category: "hydration",
    ...(partial ? { confidence: "heuristic-low" } : {}),
  });
}

function renderMismatch(composable: string, store = false) {
  return {
    why: `${composable}() reads browser storage while the component hydrates, but the server rendered the default value, so the stored value causes a hydration mismatch.${store ? " skipHydrate() prevents a Pinia payload overwrite, not a render mismatch." : ""}`,
    fix: `Pass { initOnMounted: true } to ${composable}() so it reads storage after mount${store ? " when the store is first created in component setup" : ""}, or use useCookie() for state the server must render.`,
  };
}

type ReferenceOf = (identifier: Identifier) => ScopeReference | undefined;
type PiniaCall = (node: Node | null | undefined, name: string) => boolean;

function piniaCallResolver(ctx: RuleContext, referenceOf: ReferenceOf): PiniaCall {
  const nuxt = nuxtForFile(ctx, ctx.file.path);
  const implicit =
    !!nuxt?.autoImportEnabled && isTransformedAppFile(ctx.file.path, ctx.file.relativePath, nuxt);
  return (call, name) => {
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
      !nuxt.autoImportsAuthoritative &&
      !nuxt.autoImports.has(name) &&
      callee.type === "Identifier" &&
      callee.name === name &&
      referenceOf(callee)?.resolved === null
    );
  };
}

function constDefinition(node: Node | null | undefined, referenceOf: ReferenceOf) {
  if (node?.type !== "Identifier") return undefined;
  const variable = referenceOf(node)?.resolved;
  if (variable?.defs.length !== 1) return undefined;
  const definition = variable.defs.at(0);
  if (definition?.type !== "Variable" || definition.parent.kind !== "const") return undefined;
  const declarator = scopeNode(definition.node);
  return declarator.type === "VariableDeclarator" ? declarator : undefined;
}

function returnedStorage(
  call: Call,
  setup: FunctionNode,
  returns: NodeOf<"ReturnStatement">[],
  calls: Call[],
  referenceOf: ReferenceOf,
  isPiniaCall: PiniaCall,
) {
  function trace(
    node: Node | null | undefined,
    seen = new Set<number>(),
  ): "ref" | "marked" | "delegated" | undefined {
    const value = unwrap(node);
    if (!value || seen.has(value.start)) return undefined;
    if (value.type === "CallExpression" && value.start === call.start && value.end === call.end)
      return "ref";
    seen.add(value.start);
    if (value.type === "CallExpression" && isPiniaCall(value, "skipHydrate")) {
      const source = trace(value.arguments[0], seen);
      return source === "ref" || source === "marked" ? "marked" : undefined;
    }
    const definition = constDefinition(value, referenceOf);
    if (!definition || definition.start >= value.start) return undefined;
    const init = unwrap(definition.init);
    if (definition.id.type === "Identifier") return trace(init, seen);
    if (
      definition.id.type === "ObjectPattern" &&
      init?.type === "CallExpression" &&
      init.arguments.some((arg) => {
        const object = unwrap(arg);
        return (
          object.type === "ObjectExpression" &&
          object.properties.some(
            (property) =>
              property.type === "Property" && trace(property.value, new Set(seen)) === "ref",
          )
        );
      })
    )
      return "delegated";
    return undefined;
  }

  const block = setup.body?.type === "BlockStatement";
  const setupReturns = block ? returns.filter((node) => ownerFunction(node) === setup) : [];
  const markedAt = calls.find(
    (candidate) =>
      parentOf(candidate)?.type === "ExpressionStatement" &&
      parentOf(parentOf(candidate)) === setup.body &&
      isPiniaCall(candidate, "skipHydrate") &&
      trace(candidate.arguments[0]) === "ref",
  )?.start;
  const results = block ? setupReturns.map((node) => unwrap(node.argument)) : [unwrap(setup.body)];
  const keys = new Set<KeyValue>();
  let unprotected = false;
  let delegated = false;
  for (const result of results) {
    if (!result) continue;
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
  store: Call,
  keys: KeyValue[],
) {
  const declaration = parentOf(store);
  const exported =
    declaration?.type === "VariableDeclarator" &&
    declaration.id.type === "Identifier" &&
    parentOf(parentOf(declaration))?.type === "ExportNamedDeclaration"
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
    if (!text || !storageRendersOnServer(ctx, file)) continue;
    const sfc = await parseSfcFile(file, text);
    const setup = sfc.descriptor.scriptSetup;
    const templateAst = sfc.getTemplateAst();
    if (!setup || !templateAst) continue;
    const script = createVueScriptForParsing(sfc.descriptor, text);
    const scope = analyzeScript(script.text, /[jt]sx$/.test(script.lang) ? "tsx" : "ts");
    if (!scope) continue;
    const consumer = { ...ctx, file: { ...ctx.file, templateAst } };
    const declarators: NodeOf<"VariableDeclarator">[] = [];
    walkScriptLocal(scope.ast, (node) => {
      if (
        node.type === "VariableDeclarator" &&
        node.start >= setup.loc.start.offset &&
        node.start < setup.loc.end.offset
      )
        declarators.push(node);
    });
    const rendered = declarators.some((node) => {
      if (node.id.type !== "Identifier") return false;
      const call = unwrap(node.init);
      if (call?.type !== "CallExpression" || call.callee.type !== "Identifier") return false;
      const reference = scope.references.get(call.callee);
      if (!reference || reference.from.type !== "module") return false;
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
      const name = node.id.name;
      // A number key reaches the template's `===` member check as a number, as `store[1]` does.
      return matches && keys.some((key) => isRenderedTemplateName(consumer, name, key as string));
    });
    if (rendered) return true;
  }
  return false;
}

function autoImportedComposable(ctx: RuleContext, name: string): StorageComposable | undefined {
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

function usesBrowserStorage(ctx: RuleContext, call: Call, composable: StorageComposable) {
  const shape = STORAGE_COMPOSABLES[composable];
  if (shape.storage !== undefined) {
    const storage = call.arguments.at(shape.storage);
    // With ssrHandlers enabled, @vueuse/nuxt backs the default storage of useStorage() with
    // cookies. Doctor cannot see that module option, so it skips the default storage there.
    if (!storage || isUndefined(storage)) {
      if (hasVueUseNuxt(ctx)) return false;
    } else if (!BROWSER_STORAGES.has(ctx.helpers.getNodeName(storage) ?? "")) return false;
  }
  return true;
}

function readsOnSetup(call: Call, composable: StorageComposable) {
  const options = unwrap(call.arguments.at(STORAGE_COMPOSABLES[composable].options));
  if (!options || isUndefined(options)) return true;
  if (options.type !== "ObjectExpression") return false;
  let initOnMounted: Node | undefined;
  for (const property of options.properties) {
    if (property.type !== "Property") return false;
    if (propertyName(property) === "initOnMounted") initOnMounted = unwrap(property.value);
  }
  if (!initOnMounted) return true;
  return initOnMounted.type === "Literal" && initOnMounted.value === false;
}

function reachesRender(
  ctx: RuleContext,
  call: Call,
  identifiers: Identifier[],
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

type StorageRenderEvidence = { render: "none" | "partial" | "rendered"; setupRead: boolean };

function storageRenderEvidence(
  ctx: RuleContext,
  program: Program,
  call: Call,
  identifiers: Identifier[],
  calls: Call[],
): StorageRenderEvidence {
  const binding = boundIdentifier(call);
  const owner = ownerFunction(call);
  const refs = binding ? storageReferences(program, binding) : [];
  const setupRead = refs.some((reference) => readsStorageInSetup(reference, owner, calls));
  if (ctx.file.isVueSfc) {
    return { render: reachesRender(ctx, call, identifiers) ? "rendered" : "none", setupRead };
  }
  const parent = parentOf(call);
  const assigned =
    parent?.type === "AssignmentExpression" &&
    parent.operator === "=" &&
    parent.right === call &&
    parent.left.type === "Identifier"
      ? parent.left
      : binding;
  const paths = new Set<KeyValue | null>();
  const referencesToStorage: Node[] = assigned ? storageReferences(program, assigned) : [call];
  for (const node of referencesToStorage) {
    const path = returnedField(node, owner);
    if (path !== undefined) paths.add(path);
  }
  const localSetupRead =
    setupRead || referencesToStorage.some((node) => readsStorageInSetup(node, owner, calls));
  const consumers = paths.size && owner ? storageComposableCallSites(ctx, owner) : undefined;
  if (!consumers?.sites.length)
    return {
      render: reachesRender(ctx, call, identifiers) ? "partial" : "none",
      setupRead: localSetupRead,
    };

  let partial =
    consumers.partial ||
    referencesToStorage.some(
      (node) =>
        returnedField(node, owner) === undefined &&
        node !== assigned &&
        !isWriteOnly(node) &&
        !isInsideCallback(node, DEFERRED_CALLBACKS),
    );
  let eager = localSetupRead;
  let rendered = false;
  let hasServerCaller = false;
  for (const { source, node } of consumers.sites) {
    // Storage call sites are script calls; only a rendered template use has no oxc node.
    if (!isNode(node)) continue;
    if (!storageRendersOnServer(ctx, source.file) || isInsideCallback(node, DEFERRED_CALLBACKS))
      continue;
    hasServerCaller = true;
    const sourceIdentifiers: Identifier[] = [];
    const sourceCalls: Call[] = [];
    walkScriptLocal(source.program, (node) => {
      if (node.type === "Identifier") sourceIdentifiers.push(node);
      if (node.type === "CallExpression") sourceCalls.push(node);
    });
    const sourceOwner = ownerFunction(node);
    const templateNames = getRenderedReferences(ctx, undefined, source.template);
    const sourceCtx = { ...ctx, file: { ...ctx.file, templateAst: source.template } };
    if (sourceOwner?.type !== "Program") partial = true;
    for (const field of paths) {
      const target = resultReferences(source.program, node, field, templateNames);
      if (!target) {
        partial = true;
        continue;
      }
      rendered ||= target.rendered;
      const setupRead = target.references.some((reference) =>
        readsStorageInSetup(reference, sourceOwner, sourceCalls),
      );
      eager ||= setupRead;
      partial ||= setupRead;
      for (const reference of target.references) {
        if (isWriteOnly(reference)) continue;
        const computed = computedCall(ownerFunction(reference));
        const binding = computed && boundIdentifier(computed);
        if (binding && isRenderedTemplateName(sourceCtx, binding.name)) rendered = true;
        else if (isRenderReference(sourceCtx, reference, sourceOwner, sourceIdentifiers, 0))
          partial = true;
      }
    }
  }
  partial = hasServerCaller ? partial : consumers.partial;
  return { render: rendered ? "rendered" : partial ? "partial" : "none", setupRead: eager };
}

function storageReferences(program: Node, identifier: Identifier) {
  const evidence = localEvidence(program);
  const binding = evidence.binding(identifier)?.node;
  return binding ? evidence.references(binding).filter(isReference) : [];
}

function returnedField(node: Node, owner: Owner | undefined): KeyValue | null | undefined {
  let result = node;
  let field: KeyValue | null | undefined = null;
  const property = parentOf(result);
  const object = parentOf(property);
  if (
    property?.type === "Property" &&
    property.value === result &&
    object?.type === "ObjectExpression"
  ) {
    field = propertyName(property);
    if (field === undefined) return undefined;
    result = object;
  }
  const parent = parentOf(result);
  if (
    parent?.type === "ReturnStatement" &&
    parent.argument === result &&
    ownerFunction(parent) === owner
  )
    return field;
  if (owner?.type === "ArrowFunctionExpression" && owner.body === result) return field;
  return undefined;
}

function resultReferences(
  program: Program,
  call: Node,
  field: KeyValue | null,
  templateNames: Identifier[],
): { references: Node[]; rendered: boolean } | undefined {
  const parent = parentOf(call);
  if (parent?.type === "ExpressionStatement") return { references: [], rendered: false };
  const member = field !== null ? memberOf(call, field) : undefined;
  if (member) return { references: [member], rendered: false };
  if (parent?.type !== "VariableDeclarator" || parent.init !== call) return undefined;
  const pattern = parent.id;
  if (pattern.type === "ObjectPattern" && field !== null) {
    if (pattern.properties.some((option) => option.type !== "Property" || option.computed))
      return undefined;
    const option = pattern.properties.find((option) => propertyName(option) === field);
    const binding = option?.type === "Property" ? option.value : undefined;
    if (!binding) return { references: [], rendered: false };
    if (binding.type !== "Identifier") return undefined;
    return {
      references: storageReferences(program, binding),
      rendered: templateNames.some((ref) => ref.name === binding.name),
    };
  }
  if (pattern.type !== "Identifier") return undefined;
  const refs = storageReferences(program, pattern);
  const templateRefs = templateNames.filter((ref) => ref.name === pattern.name);
  if (field === null) return { references: refs, rendered: templateRefs.length > 0 };
  if (
    refs.some((ref) => {
      const parent = parentOf(ref);
      return parent?.type !== "MemberExpression" || parent.object !== ref || parent.computed;
    })
  )
    return undefined;
  return {
    references: refs.flatMap((ref) => memberOf(ref, field) ?? []),
    rendered: templateRefs.some((ref) => {
      const parent = parentOf(ref);
      return (
        memberOf(ref, field) !== undefined || parent?.type !== "MemberExpression" || parent.computed
      );
    }),
  };
}

/** The member expression `node.name` that reads `name` from `node`, or `undefined`. */
function memberOf(node: Node, name: KeyValue) {
  const parent = parentOf(node);
  return parent?.type === "MemberExpression" &&
    parent.object === node &&
    !parent.computed &&
    parent.property.name === name
    ? parent
    : undefined;
}

function readsStorageInSetup(
  node: Node,
  owner: Owner | undefined,
  calls: Call[],
  seen = new Set<Node>(),
): boolean {
  const read = parentOf(node);
  const unwrapsRef =
    read?.type === "CallExpression" &&
    read.arguments[0] === node &&
    ["unref", "toValue"].includes(calleeName(read));
  if (
    !(memberOf(node, "value") || unwrapsRef) ||
    isWriteOnly(node) ||
    isInsideCallback(node, DEFERRED_CALLBACKS)
  )
    return false;
  const scope = ownerFunction(node);
  if (scope === owner) return true;
  return calledDuringSetup(scope, owner, calls, seen);
}

function calledDuringSetup(
  scope: Owner | undefined,
  owner: Owner | undefined,
  calls: Call[],
  seen: Set<Node>,
): boolean {
  if (!scope || seen.has(scope) || ownerFunction(scope) !== owner) return false;
  seen.add(scope);
  const name = functionName(scope);
  return Boolean(
    name &&
    calls.some(
      (call) =>
        calleeName(call) === name &&
        !isInsideCallback(call, DEFERRED_CALLBACKS) &&
        (ownerFunction(call) === owner ||
          calledDuringSetup(ownerFunction(call), owner, calls, seen)),
    ),
  );
}

/** The name a function declaration or a `const name = () => {}` declarator gives `fn`. */
function functionName(fn: Node): string | undefined {
  if (fn.type === "FunctionDeclaration") return fn.id?.name;
  const declaration = parentOf(fn);
  return declaration?.type === "VariableDeclarator" &&
    declaration.init === fn &&
    declaration.id.type === "Identifier"
    ? declaration.id.name
    : undefined;
}

function isWriteOnly(node: Node) {
  const value = memberOf(node, "value") ?? node;
  const parent = parentOf(value);
  return (
    parent?.type === "AssignmentExpression" && parent.operator === "=" && parent.left === value
  );
}

function explicitBrowserStorage(ctx: RuleContext, call: Call, composable: StorageComposable) {
  const index = STORAGE_COMPOSABLES[composable].storage;
  if (index === undefined) return undefined;
  const name = ctx.helpers.getNodeName(call.arguments.at(index)) ?? "";
  return BROWSER_STORAGES.has(name) ? name : undefined;
}

// A function such as `const init = () => useLocalStorage(...)` that the file only hands to
// onMounted() or another deferred callback runs after hydration.
function isInsideDeferredFunction(node: Node, calls: Call[], seen = new Set<string>()): boolean {
  for (let current = parentOf(node); current; current = parentOf(current)) {
    if (!isFunctionNode(current)) continue;
    const name = functionName(current);
    if (!name) return false;
    if (seen.has(name)) return false;
    seen.add(name);
    const passes = (call: Call) =>
      call.arguments.some((argument) => argument.type === "Identifier" && argument.name === name);
    const uses = calls.filter(
      (call) => (call.callee.type === "Identifier" && call.callee.name === name) || passes(call),
    );
    if (!uses.length) return false;
    return uses.every((call) => {
      if (DEFERRED_CALLBACKS.has(calleeName(call)) && passes(call)) return true;
      if (isInsideCallback(call, DEFERRED_CALLBACKS)) return true;
      const caller = ownerFunction(call);
      if (!caller || caller.type === "Program") return false;
      return isInsideDeferredFunction(caller, calls, seen);
    });
  }
  return false;
}

function isDiscarded(call: Call) {
  let current: Node = call;
  for (let parent = parentOf(current); parent && WRAPPERS.has(parent.type);) {
    current = parent;
    parent = parentOf(current);
  }
  return parentOf(current)?.type === "ExpressionStatement";
}

function boundIdentifier(call: Call): Identifier | null {
  let current: Node = call;
  let parent = parentOf(current);
  while (
    parent &&
    WRAPPERS.has(parent.type) &&
    (parent.type !== "ConditionalExpression" || parent.test !== current)
  ) {
    current = parent;
    parent = parentOf(current);
  }
  if (parent?.type === "AwaitExpression") return null;
  return parent?.type === "VariableDeclarator" &&
    parent.init === current &&
    parent.id.type === "Identifier"
    ? parent.id
    : null;
}

function isRenderReference(
  ctx: RuleContext,
  identifier: Node,
  owner: Owner | undefined,
  identifiers: Identifier[],
  depth: number,
) {
  const parent = parentOf(identifier);
  const assignment = parentOf(parent);
  if (
    parent?.type === "MemberExpression" &&
    parent.object === identifier &&
    assignment?.type === "AssignmentExpression" &&
    assignment.operator === "=" &&
    assignment.left === parent
  )
    return false;
  let child = identifier;
  for (let current = parent; current && current !== owner; current = parentOf(current)) {
    if (current.type === "CallExpression" && calleeName(current) === "watch") {
      if (current.arguments[0] === child) return false;
    }
    if (current.type === "CallExpression" && isConsoleCall(current)) return false;
    if (isFunctionNode(current)) {
      const computed = computedCall(current);
      // A computed() is lazy, so its storage read only matters when the computed is rendered.
      if (computed) return reachesRender(ctx, computed, identifiers, depth + 1);
      if (!isRenderCallback(current, ctx, identifiers)) return false;
    }
    child = current;
  }
  return true;
}

function isConsoleCall(call: Call) {
  const callee = unwrap(call.callee);
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "console"
  );
}

function computedCall(fn: Node | undefined): Call | undefined {
  const parent = parentOf(fn);
  if (parent?.type === "CallExpression" && parent.arguments[0] === fn)
    return RENDER_CALLBACKS.has(calleeName(parent)) ? parent : undefined;
  if (parent?.type === "Property" && propertyName(parent) === "get" && parent.value === fn) {
    const object = parentOf(parent);
    const call = parentOf(object);
    if (
      call?.type === "CallExpression" &&
      call.arguments[0] === object &&
      calleeName(call) === "computed"
    )
      return call;
  }
  return undefined;
}

function isRenderCallback(fn: FunctionNode, ctx: RuleContext, identifiers: Identifier[]) {
  const parent = parentOf(fn);
  return (
    parent?.type === "CallExpression" &&
    parent.arguments[0] === fn &&
    EFFECT_CALLBACKS.has(calleeName(parent)) &&
    assignsState(fn, ctx, identifiers)
  );
}

// Writes to `state.value` or `store.field` can feed the render; writes to plain locals cannot.
function assignsState(fn: FunctionNode, ctx: RuleContext, identifiers: Identifier[]) {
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
    if (unwrapped?.type === "Identifier" && isRenderedTemplateName(ctx, unwrapped.name)) {
      const declaration = identifiers.find((identifier) => {
        const parent = parentOf(identifier);
        return (
          identifier.name === unwrapped.name &&
          parent?.type === "VariableDeclarator" &&
          parent.id === identifier
        );
      });
      if (declaration && !isWithin(declaration, fn)) assigns = true;
    }
  });
  return assigns;
}

function isShadowedAtCall(name: string, call: Node, declarations: Shadow[]) {
  return declarations.some(({ name: declared, scope }) => {
    if (declared !== name) return false;
    if (scope?.type === "Program") return true;
    return isWithin(call, scope);
  });
}

function collectPatternBindings(
  pattern: Node | null | undefined,
  scope: Node | undefined,
  declarations: Shadow[],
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
    for (const element of pattern.elements) collectPatternBindings(element, scope, declarations);
    return;
  }
  if (pattern.type === "ObjectPattern") {
    for (const property of pattern.properties) {
      if (property.type === "Property") collectPatternBindings(property.value, scope, declarations);
      else collectPatternBindings(property.argument, scope, declarations);
    }
  }
}

function isInsideCallback(node: Node, names: Set<string>) {
  for (let current = parentOf(node); current; current = parentOf(current)) {
    if (!isFunctionNode(current)) continue;
    const parent = parentOf(current);
    if (
      parent?.type === "CallExpression" &&
      parent.arguments.some((argument) => argument === current)
    ) {
      if (names.has(calleeName(parent))) return true;
      if (calleeName(parent) === "watch" && parent.arguments[0] !== current) return true;
    }
  }
  return false;
}

function isReference(identifier: Node) {
  const parent = parentOf(identifier);
  if (!parent) return false;
  if (parent.type === "MemberExpression" && parent.property === identifier && !parent.computed)
    return false;
  if (
    parent.type === "Property" &&
    parent.key === identifier &&
    !parent.computed &&
    parent.value !== identifier
  )
    return false;
  if (parent.type === "VariableDeclarator" && parent.id === identifier) return false;
  if (parent.type.startsWith("TS")) return false;
  return true;
}

function ownerFunction(node: Node): Owner | undefined {
  let current = parentOf(node);
  while (current && !isFunctionNode(current) && current.type !== "Program")
    current = parentOf(current);
  return current;
}

function isWithin(node: Node, ancestor: Node | undefined) {
  for (let current: Node | undefined = node; current; current = parentOf(current))
    if (current === ancestor) return true;
  return false;
}

function calleeName(call: Call): string {
  return call.callee.type === "Identifier" ? call.callee.name : "";
}

/** The key of a non-computed property: `a` in `{ a: 1 }`, `"a"` and `1` for literal keys. */
function propertyName(property: Node): KeyValue | undefined {
  if (property.type !== "Property" || property.computed) return undefined;
  if (property.key.type === "Identifier") return property.key.name;
  return property.key.type === "Literal" ? property.key.value : undefined;
}

function unwrap(node: Node): Node;
function unwrap(node: Node | null | undefined): Node | null | undefined;
function unwrap(node: Node | null | undefined): Node | null | undefined {
  let current: Node | Expression | null | undefined = node;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "ParenthesizedExpression")
  )
    current = current.expression;
  return current;
}

function isUndefined(node: Node) {
  return node.type === "Identifier" && node.name === "undefined";
}
