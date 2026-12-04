import { relative } from "pathe";
import type { ImportGraph, RuleContext, NuxtProjectInfo } from "../../../../../core/index.js";
import { isClientGuardedExecution } from "../../../../../core/internal/doctor-helpers/guard-context.js";
import { isClientOnlyNuxtHookCallback } from "../../../../../core/internal/doctor-helpers/nuxt-hooks.js";
import { isDeferredVueUseWatcherCallback } from "../../../../../core/internal/doctor-helpers/watchers.js";
import { isFrameworkApiReference } from "../../../../../core/internal/doctor-helpers/framework-calls.js";
import { expression } from "../../../../typescript/rules/local-evidence.js";
import { nearestFunctionOrProgram } from "../../../../../core/rule-authoring.js";
import { isClientOnlyPath, isClientPluginRegistration } from "../client-only-files.js";
import { isNuxtSsrEntryPath } from "../file-classification.js";
import { isVueUseClientCallbackRegistration } from "../vueuse-callback-evidence.js";
import {
  initiallyInactiveTemplateBranches,
  isRenderedTemplateName,
} from "../execution-evidence.js";
import {
  parentOf,
  type FunctionNode,
  type Node,
  type NodeOf,
  propertyName,
} from "../../../../../core/ast.js";
import {
  clientPluginEntryOwner,
  findSsrCaller,
  requiresNuxtSsrProof,
  type SsrCaller,
  ssrImportPath,
} from "./callers.js";
import { callerNuxt, type Source, type Use } from "./sources.js";
import { stateEmptyOnServer } from "./state.js";
import {
  functionOwner,
  isComposableName,
  localEvidence,
  objectHolding,
  pluginProperty,
} from "./syntax.js";

const TYPE_WRAPPERS: ReadonlySet<string> = new Set([
  "TSAsExpression",
  "TSTypeAssertion",
  "TSSatisfiesExpression",
]);

// Nuxt runs these callbacks while it renders a request on the server.
const SSR_CALLBACK_CALLEES = new Set(["defineNuxtPlugin", "defineNuxtRouteMiddleware"]);

export function ssrCallSite(
  ctx: RuleContext,
  use: Use,
  visited: Set<string>,
  depth: number,
  initialRender: boolean,
  graph?: ImportGraph,
  positive = false,
): SsrCaller | null | undefined {
  const { source, node, rendered, passed } = use;
  const nuxt = callerNuxt(ctx, source.file);
  const prefetchRegistration = positive && passed ? serverPrefetchRegistration(node, nuxt) : null;
  if (positive && passed && !prefetchRegistration) return undefined;
  if (
    isClientOnlyPath(source.file) ||
    ctx.helpers.isNuxtServerFile(relative(ctx.project.root, source.file))
  )
    return null;
  const site = () => ({
    file: source.file,
    line: source.text.slice(0, node.start).split("\n").length,
    callee: use.callee,
    range: {
      start: node.start,
      end: node.end,
      line: source.text.slice(0, node.start).split("\n").length,
      column: node.start - source.text.lastIndexOf("\n", node.start - 1),
    },
  });
  const clientPlugin = isClientPluginRegistration(ctx, source.file);
  const requiresProof = graph !== undefined && (requiresNuxtSsrProof(ctx) || clientPlugin);
  const reachableSite = () => {
    if (!requiresProof) return site();
    const imports = ssrImportPath(ctx, source.file, graph);
    return imports ? { ...site(), imports } : null;
  };
  if (rendered) return reachableSite();
  if (
    positive &&
    isClientGuardedExecution(
      node,
      { source: source.text, nuxt, vueSfc: !source.isModule },
      (test) => isFrameworkApiReference(test, "isClient", /^@vueuse\/(?:core|shared)$/, nuxt),
    )
  )
    return null;
  if (
    !initialRender &&
    !source.isModule &&
    node.type === "Identifier" &&
    isDeferredVueUseWatcherCallback(node, source.text, nuxt)
  )
    return null;
  if (
    !positive &&
    ctx.helpers.isClientOnlyExecutionContext(node, source.text, {
      initialRender,
      vueSfc: !source.isModule,
      nuxt,
      emptyOnServer: stateEmptyOnServer(ctx, source.file),
    })
  )
    return null;
  let fn = nearestFunctionOrProgram(parentOf(node));
  if (prefetchRegistration && source.isModule && fn?.type === "Program") return undefined;
  while (fn && fn.type !== "Program") {
    if (positive && fn.generator) return undefined;
    if (isRouterScrollBehavior(source, fn)) return null;
    if (isVueUseClientCallbackRegistration(ctx, source, fn)) return null;
    if (positive && isClientOnlyNuxtHookCallback(fn, nuxt)) return null;
    const pluginEntry = clientPluginEntryOwner(ctx, source, fn);
    if (pluginEntry) {
      const caller = findSsrCaller(
        ctx,
        source,
        pluginEntry,
        visited,
        depth + 1,
        initialRender,
        graph,
        positive,
      );
      return caller ? { ...caller, via: [site(), ...(caller.via ?? [])] } : null;
    }
    const holder = objectHolding(fn);
    const parent = parentOf(holder);
    if (positive) {
      let callee: Node = fn;
      for (
        let wrapper = parentOf(callee);
        wrapper && expression(wrapper, true) === fn;
        wrapper = parentOf(wrapper)
      )
        callee = wrapper;
      const invocation = parentOf(callee);
      const directCall =
        (invocation?.type === "CallExpression" || invocation?.type === "NewExpression") &&
        invocation.callee === callee;
      if (directCall) {
        fn = nearestFunctionOrProgram(invocation);
        continue;
      }
      const registration = serverPrefetchRegistration(callee, nuxt);
      if (registration) {
        fn = nearestFunctionOrProgram(registration);
        if (source.isModule && fn?.type === "Program") return undefined;
        continue;
      }
      if (!clientPlugin && isSsrPluginSetup(ctx, source, fn, holder, nuxt)) return reachableSite();
      if (!source.isModule && isSsrComponentSetup(fn, holder, nuxt)) return reachableSite();
      if (hasRenderedComputedGetter(ctx, source, fn, nuxt)) return reachableSite();
      break;
    }
    if (
      (parent?.type === "CallExpression" || parent?.type === "NewExpression") &&
      (parent.arguments.some((argument) => argument === holder) || parent.callee === fn)
    ) {
      if (parent.callee.type === "Identifier" && SSR_CALLBACK_CALLEES.has(parent.callee.name))
        return !clientPlugin && (!requiresProof || isNuxtSsrEntryPath(ctx, source.file))
          ? site()
          : null;
      fn = nearestFunctionOrProgram(parent);
      continue;
    }
    // An Options API component's `setup()` or `data()`.
    if (holder !== fn && parent?.type === "ExportDefaultDeclaration" && !source.isModule)
      return reachableSite();
    break;
  }
  if (!fn) return undefined;
  if (fn.type === "Program") return reachableSite();
  const owner = functionOwner(fn);
  if (!owner) return undefined;
  if (!positive && isComposableName(owner.name) && !requiresProof) return site();
  const caller = findSsrCaller(
    ctx,
    source,
    owner,
    visited,
    depth + 1,
    initialRender,
    graph,
    positive,
  );
  return caller ? { ...caller, via: [site(), ...(caller.via ?? [])] } : caller;
}

function serverPrefetchRegistration(
  callback: Node,
  nuxt?: NuxtProjectInfo,
): NodeOf<"CallExpression"> | null {
  const call = parentOf(callback);
  return call?.type === "CallExpression" &&
    call.arguments.at(0) === callback &&
    isFrameworkApiReference(
      call.callee,
      "onServerPrefetch",
      /^(?:vue|@vue\/runtime-(?:core|dom))$/,
      nuxt,
    )
    ? call
    : null;
}

function isSsrPluginSetup(
  ctx: RuleContext,
  source: Source,
  fn: FunctionNode,
  holder: FunctionNode | NodeOf<"ObjectExpression">,
  nuxt?: NuxtProjectInfo,
) {
  if (!source.isModule || !isNuxtSsrEntryPath(ctx, source.file)) return false;
  const call = parentOf(holder);
  if (call?.type !== "CallExpression" || parentOf(call)?.type !== "ExportDefaultDeclaration")
    return false;
  if (
    call.arguments.at(0) !== holder ||
    (holder.type === "ObjectExpression" && pluginProperty(holder, "setup") !== fn)
  )
    return false;
  return (
    isFrameworkApiReference(
      call.callee,
      "defineNuxtPlugin",
      /^(?:#app(?:\/nuxt)?|nuxt\/app)$/,
      nuxt,
    ) ||
    (call.callee.type === "Identifier" &&
      call.callee.name === "defineNuxtPlugin" &&
      !!nuxt?.autoImportEnabled &&
      !nuxt.autoImportsAuthoritative &&
      !nuxt.autoImports.has("defineNuxtPlugin") &&
      !localEvidence(source.program).binding(call.callee))
  );
}

function isSsrComponentSetup(
  fn: FunctionNode,
  holder: FunctionNode | NodeOf<"ObjectExpression">,
  nuxt?: NuxtProjectInfo,
) {
  if (
    holder.type !== "ObjectExpression" ||
    !["setup", "data"].some((name) => pluginProperty(holder, name) === fn)
  )
    return false;
  const parent = parentOf(holder);
  if (parent?.type === "ExportDefaultDeclaration") return true;
  return (
    parent?.type === "CallExpression" &&
    parent.arguments.at(0) === holder &&
    parentOf(parent)?.type === "ExportDefaultDeclaration" &&
    (isFrameworkApiReference(
      parent.callee,
      "defineComponent",
      /^(?:vue|@vue\/(?:runtime-core|runtime-dom))$/,
      nuxt,
    ) ||
      isFrameworkApiReference(
        parent.callee,
        "defineNuxtComponent",
        /^(?:#app(?:\/composables\/component)?|nuxt\/app)$/,
        nuxt,
      ))
  );
}

function hasRenderedComputedGetter(
  ctx: RuleContext,
  source: Source,
  fn: FunctionNode,
  nuxt?: NuxtProjectInfo,
) {
  if (source.file !== ctx.file.path || source.isModule) return false;
  const call = parentOf(fn);
  const declaration = parentOf(call);
  const statement = parentOf(declaration);
  return (
    call?.type === "CallExpression" &&
    call.arguments.at(0) === fn &&
    (isFrameworkApiReference(
      call.callee,
      "computed",
      /^(?:vue|@vue\/(?:runtime-core|runtime-dom))$/,
      nuxt,
    ) ||
      (call.callee.type === "Identifier" &&
        call.callee.name === "computed" &&
        !!nuxt?.autoImportEnabled &&
        !nuxt.autoImportsAuthoritative &&
        !nuxt.autoImports.has("computed") &&
        !localEvidence(source.program).binding(call.callee))) &&
    declaration?.type === "VariableDeclarator" &&
    declaration.init === call &&
    declaration.id.type === "Identifier" &&
    statement?.type === "VariableDeclaration" &&
    statement.kind === "const" &&
    parentOf(statement)?.type === "Program" &&
    isRenderedTemplateName(
      ctx,
      declaration.id.name,
      undefined,
      initiallyInactiveTemplateBranches(ctx),
    )
  );
}

function isRouterScrollBehavior(source: Source, fn: FunctionNode): boolean {
  if (!/(?:^|\/)router\.options\.[cm]?[jt]s$/.test(source.file)) return false;
  const property = parentOf(fn);
  if (
    property?.type !== "Property" ||
    property.kind !== "init" ||
    property.computed ||
    property.value !== fn ||
    propertyName(property) !== "scrollBehavior"
  )
    return false;
  let value: Node | undefined = parentOf(property);
  while (TYPE_WRAPPERS.has(parentOf(value)?.type ?? "")) value = parentOf(value);
  return parentOf(value)?.type === "ExportDefaultDeclaration";
}
