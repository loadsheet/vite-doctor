import type { ImportGraph, ImportGraphEdge, RuleContext } from "../../../../core/index.js";
import { computedSetterInvocations } from "../../../../core/internal/doctor-helpers/server-values.js";
import { isBrowserGlobalAvailabilityGuarded } from "../../../../core/internal/doctor-helpers/guard-context.js";
import { namedImportSource } from "../../../../core/internal/doctor-helpers/framework-calls.js";
import { nearestFunctionOrProgram } from "../../../../core/rule-authoring.js";
import {
  classifyExecutionEvidence,
  classifyNuxtFile,
  isClientCallableEvidence,
  isConfigBuildFile,
  isContentDocsFile,
  isPayloadSerializedEvidence,
  isReusableDataComposableContext,
  isRuntimeAppFile,
  isServerRuntimeFile,
  isSourceOnlyExecutionEvidence,
  isSsrExecutedEvidence,
  isNuxtRuntimeFile,
  isObjectPropertyKey,
  isVueUseBrowserGlobalTarget,
  type NuxtExecutionEvidence,
  type NuxtFileClass,
} from "./shared.js";
import { isClientOnlyPath, isClientPluginRegistration } from "./client-only-files.js";
import {
  browserGlobalSsrCaller,
  provenBrowserGlobalSsrCaller,
  requiresNuxtSsrProof,
  ssrImportPath,
  stateEmptyOnServer,
  type SsrCaller,
} from "./browser-global-callers.js";
import { isNuxtStoryPath } from "./file-classification.js";
import { parentOf, type Node, type NodeOf } from "../../../../core/ast.js";
import { propertyName } from "./browser-global-callers/syntax.js";

interface BrowserGlobalEvidence {
  caller?: SsrCaller;
  imports?: readonly ImportGraphEdge[];
}

export interface NuxtRuntimeEvidence {
  fileClass: NuxtFileClass;
  executionFor(node: Node): NuxtExecutionEvidence;
  isRuntimeAppFile(): boolean;
  isServerRuntimeFile(): boolean;
  isContentDocsFile(): boolean;
  isConfigBuildFile(): boolean;
  isSsrExecuted(node: Node): boolean;
  isClientCallable(node: Node): boolean;
  isPayloadSerialized(node: Node): boolean;
  isReusableDataComposable(node: Node): boolean;
  isSourceOnlyExecution(node: Node): boolean;
  universalBrowserGlobalEvidence(node: NodeOf<"Identifier">): BrowserGlobalEvidence | undefined;
  universalBrowserGlobalSeverity(node: Node): "error" | "warn";
}

export function createNuxtRuntimeEvidence(
  ctx: RuleContext,
  graph?: ImportGraph,
): NuxtRuntimeEvidence {
  return {
    fileClass: classifyNuxtFile(ctx),
    executionFor(node) {
      return classifyExecutionEvidence(ctx, node);
    },
    isRuntimeAppFile() {
      return isRuntimeAppFile(ctx);
    },
    isServerRuntimeFile() {
      return isServerRuntimeFile(ctx);
    },
    isContentDocsFile() {
      return isContentDocsFile(ctx);
    },
    isConfigBuildFile() {
      return isConfigBuildFile(ctx);
    },
    isSsrExecuted(node) {
      return isSsrExecutedEvidence(ctx, node);
    },
    isClientCallable(node) {
      return isClientCallableEvidence(ctx, node);
    },
    isPayloadSerialized(node) {
      return isPayloadSerializedEvidence(ctx, node);
    },
    isReusableDataComposable(node) {
      return isReusableDataComposableContext(ctx, node);
    },
    isSourceOnlyExecution(node) {
      return isSourceOnlyExecutionEvidence(ctx, node);
    },
    universalBrowserGlobalEvidence(node) {
      return universalBrowserGlobalEvidence(ctx, node, graph);
    },
    universalBrowserGlobalSeverity(node) {
      return isSourceOnlyExecutionEvidence(ctx, node) ? "warn" : "error";
    },
  };
}

function universalBrowserGlobalEvidence(
  ctx: RuleContext,
  node: NodeOf<"Identifier">,
  graph?: ImportGraph,
): BrowserGlobalEvidence | undefined {
  if (
    (!isNuxtRuntimeFile(ctx) &&
      !(isNuxtStoryPath(ctx.file.relativePath) && classifyNuxtFile(ctx, true) === "runtime-app")) ||
    isClientOnlyPath(ctx.file.relativePath) ||
    ctx.helpers.isNuxtServerFile(ctx.file.relativePath) ||
    isObjectPropertyKey(node) ||
    ctx.helpers.isTypeOnlyContext(node) ||
    ctx.helpers.isTypeofOperand(node) ||
    ctx.helpers.hasLocalBinding(node) ||
    isVueUseBrowserGlobalTarget(node) ||
    isBrowserGlobalAvailabilityGuarded(node, ctx.file.text) ||
    isNuxtUiShortcutCallback(ctx, node) ||
    ctx.helpers.isClientOnlyExecutionContext(node, ctx.file.text, {
      nuxt: ctx.project.nuxt,
      vueSfc: ctx.file.isVueSfc,
      emptyOnServer: stateEmptyOnServer(ctx),
    })
  )
    return;
  const scope = nearestFunctionOrProgram(node);
  const setter =
    scope &&
    computedSetterInvocations(scope, {
      source: ctx.file.text,
      nuxt: ctx.project.nuxt,
      vueSfc: ctx.file.isVueSfc,
    });
  if (setter) {
    for (const write of setter.writes) {
      const caller = provenBrowserGlobalSsrCaller(ctx, write, graph);
      if (caller) return { caller: caller.callee ? caller : undefined, imports: caller.imports };
    }
    return;
  }
  const caller = graph ? browserGlobalSsrCaller(ctx, node, graph) : ssrCallerOf(ctx, node);
  if (caller) return { caller, imports: caller.imports };
  if (caller === null || isClientCallableEvidence(ctx, node)) return;
  if (!requiresNuxtSsrProof(ctx)) return {};
  const isModuleScope = classifyExecutionEvidence(ctx, node) === "setup-time";
  const clientPlugin = isClientPluginRegistration(ctx, ctx.file.path);
  if (!isModuleScope && !clientPlugin) return;
  const imports = ssrImportPath(ctx, ctx.file.path, graph);
  if (imports) return { imports };
  if (!isModuleScope && !isNuxtStoryPath(ctx.file.relativePath)) return {};
}

export function isNuxtUiShortcutCallback(ctx: RuleContext, node: Node): boolean {
  for (let ancestor = parentOf(node); ancestor; ancestor = parentOf(ancestor)) {
    if (ancestor.type !== "ArrowFunctionExpression" && ancestor.type !== "FunctionExpression")
      continue;
    const property = parentOf(ancestor);
    if (!isObjectValue(property, ancestor)) continue;
    const object = parentOf(property);
    if (object?.type !== "ObjectExpression") continue;
    if (isNuxtUiShortcutMap(ctx, object)) return true;
    const entry = parentOf(object);
    if (
      !property.computed &&
      propertyName(property.key) === "handler" &&
      isObjectValue(entry, object) &&
      isNuxtUiShortcutMap(ctx, parentOf(entry))
    )
      return true;
  }
  return false;
}

function isObjectValue(property: Node | undefined, value: Node): property is NodeOf<"Property"> {
  return property?.type === "Property" && property.kind === "init" && property.value === value;
}

function isNuxtUiShortcutMap(ctx: RuleContext, object: Node | undefined): boolean {
  const call = parentOf(object);
  if (
    object?.type !== "ObjectExpression" ||
    call?.type !== "CallExpression" ||
    call.arguments.at(0) !== object ||
    call.callee.type !== "Identifier"
  )
    return false;
  const callee = call.callee;
  const source = namedImportSource(callee, "defineShortcuts");
  if (source && isNuxtUiShortcutSource(source)) return true;
  const nuxt = ctx.project.nuxt;
  if (
    !nuxt?.autoImportsAuthoritative ||
    (source !== "#imports" && (!nuxt.autoImportEnabled || ctx.helpers.hasLocalBinding(callee)))
  )
    return false;
  const entry = nuxt.autoImports.get(source === "#imports" ? "defineShortcuts" : callee.name);
  return entry?.name === "defineShortcuts" && !entry.type && isNuxtUiShortcutSource(entry.from);
}

function isNuxtUiShortcutSource(source: string) {
  return /^@nuxt\/ui\/(?:composables|(?:runtime\/)?composables\/defineShortcuts(?:\.[cm]?[jt]s)?)$|(?:^|\/)node_modules\/@nuxt\/ui\/dist\/runtime\/composables\/defineShortcuts(?:\.[cm]?[jt]s)?$/.test(
    source.replace(/\\/g, "/"),
  );
}

const ssrCallers = new WeakMap<Node, SsrCaller | null | undefined>();

/** The code holding this node runs only through calls, and none of them runs during SSR. */
export function hasNoSsrCaller(ctx: RuleContext, node: Node, initialRender = false): boolean {
  return (
    (initialRender
      ? browserGlobalSsrCaller(ctx, node, undefined, true)
      : ssrCallerOf(ctx, node)) === null
  );
}

// Only an empty, resolved trace proves there is no SSR caller.
export function ssrCallerOf(ctx: RuleContext, node: Node): SsrCaller | null | undefined {
  if (ssrCallers.has(node)) return ssrCallers.get(node);
  const caller = browserGlobalSsrCaller(ctx, node);
  ssrCallers.set(node, caller);
  return caller;
}
