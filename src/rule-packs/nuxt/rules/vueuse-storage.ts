import { createRule, type RuleContext, type RuleVisitor } from "../../../core/index.js";
import { isClientGuardedExecution } from "../../../core/internal/doctor-helpers/guard-context.js";
import { runVisitors } from "../../../core/internal/rule-runner.js";
import { fileScriptScope, type ScopeReference } from "../../../core/internal/script-scope.js";
import { nuxtForFile, resolvedCalleeImport } from "../../pinia/rules/shared.js";
import { diagnostics } from "../diagnostics.js";
import { provenBrowserGlobalSsrCaller } from "./nuxt/browser-global-callers.js";
import { storageRendersOnServer } from "./nuxt/storage-render-context.js";
import { isClientOnlyPath, isRuntimeAppFile } from "./nuxt/shared.js";
import {
  isFunctionNode,
  isUndefined,
  moduleExportName,
  parentOf,
  propertyName,
  unwrapExpression,
  TYPE_AND_PARENS,
  type IsGlobal,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";
import {
  piniaCallResolver,
  returnedStorage,
  storeKeysReachRender,
} from "./vueuse-storage/pinia.js";
import { storageRenderEvidence } from "./vueuse-storage/render-evidence.js";
import {
  type Call,
  collectPatternBindings,
  DEFERRED_CALLBACKS,
  type Identifier,
  isInsideCallback,
  isInsideDeferredFunction,
  isShadowedAtCall,
  type KeyValue,
  ownerFunction,
  type Shadow,
} from "./vueuse-storage/syntax.js";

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

// No app shadows `undefined`, so an argument named `undefined` is taken as the global.
const GLOBAL_UNDEFINED: IsGlobal = () => true;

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
    if (!storage || isUndefined(storage, GLOBAL_UNDEFINED)) {
      if (hasVueUseNuxt(ctx)) return false;
    } else if (!BROWSER_STORAGES.has(ctx.helpers.getNodeName(storage) ?? "")) return false;
  }
  return true;
}

function readsOnSetup(call: Call, composable: StorageComposable) {
  const options = unwrapExpression(
    call.arguments.at(STORAGE_COMPOSABLES[composable].options),
    TYPE_AND_PARENS,
  );
  if (!options || isUndefined(options, GLOBAL_UNDEFINED)) return true;
  if (options.type !== "ObjectExpression") return false;
  let initOnMounted: Node | undefined;
  for (const property of options.properties) {
    if (property.type !== "Property") return false;
    if (propertyName(property) === "initOnMounted")
      initOnMounted = unwrapExpression(property.value, TYPE_AND_PARENS);
  }
  if (!initOnMounted) return true;
  return initOnMounted.type === "Literal" && initOnMounted.value === false;
}

function explicitBrowserStorage(ctx: RuleContext, call: Call, composable: StorageComposable) {
  const index = STORAGE_COMPOSABLES[composable].storage;
  if (index === undefined) return undefined;
  const name = ctx.helpers.getNodeName(call.arguments.at(index)) ?? "";
  return BROWSER_STORAGES.has(name) ? name : undefined;
}
