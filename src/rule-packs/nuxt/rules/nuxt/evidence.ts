import type { ImportGraph, RuleContext } from "../../../../core/index.js";
import { namedImportSource } from "../../../../core/internal/doctor-helpers.js";
import {
  classifyExecutionEvidence,
  classifyNuxtFile,
  isClientCallableEvidence,
  isClientOnlyPath,
  isConfigBuildFile,
  isContentDocsFile,
  isKnownGuardedBrowserGlobal,
  isPayloadSerializedEvidence,
  isReusableDataComposableContext,
  isRuntimeAppFile,
  isServerRuntimeFile,
  isSourceOnlyExecutionEvidence,
  isSsrExecutedEvidence,
  hasPriorServerReturnGuard,
  isNuxtRuntimeFile,
  isObjectPropertyKey,
  isVueUseBrowserGlobalTarget,
  type AnyNode,
  type NuxtExecutionEvidence,
  type NuxtFileClass,
} from "./shared.js";
import { browserGlobalSsrCaller, type SsrCaller } from "./browser-global-callers.js";
import { isClientOnlyNuxtPlugin, isNuxtStoryPath } from "./file-classification.js";

export interface NuxtRuntimeEvidence {
  fileClass: NuxtFileClass;
  executionFor(node: AnyNode): NuxtExecutionEvidence;
  isRuntimeAppFile(): boolean;
  isServerRuntimeFile(): boolean;
  isContentDocsFile(): boolean;
  isConfigBuildFile(): boolean;
  isSsrExecuted(node: AnyNode): boolean;
  isClientCallable(node: AnyNode): boolean;
  isPayloadSerialized(node: AnyNode): boolean;
  isReusableDataComposable(node: AnyNode): boolean;
  isSourceOnlyExecution(node: AnyNode): boolean;
  isActionableUniversalBrowserGlobal(node: AnyNode): boolean;
  /** The call that runs this browser global's helper during SSR, when Doctor traced one. */
  universalBrowserGlobalCaller(node: AnyNode): SsrCaller | undefined;
  universalBrowserGlobalSeverity(node: AnyNode): "error" | "warn";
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
    isActionableUniversalBrowserGlobal(node) {
      return isActionableUniversalBrowserGlobal(ctx, node, graph);
    },
    universalBrowserGlobalCaller(node) {
      return ssrCallerOf(ctx, node, graph) ?? undefined;
    },
    universalBrowserGlobalSeverity(node) {
      return isSourceOnlyExecutionEvidence(ctx, node) ? "warn" : "error";
    },
  };
}

function isActionableUniversalBrowserGlobal(ctx: RuleContext, node: AnyNode, graph?: ImportGraph) {
  const runtime = isNuxtRuntimeFile(ctx);
  if (
    (!runtime &&
      !(isNuxtStoryPath(ctx.file.relativePath) && classifyNuxtFile(ctx, true) === "runtime-app")) ||
    isClientOnlyPath(ctx.file.relativePath) ||
    isClientOnlyNuxtPlugin(ctx) ||
    ctx.helpers.isNuxtServerFile(ctx.file.relativePath)
  )
    return false;
  return !(
    isObjectPropertyKey(node) ||
    ctx.helpers.isTypeOnlyContext(node) ||
    ctx.helpers.isTypeofOperand(node) ||
    ctx.helpers.hasLocalBinding(node) ||
    isKnownGuardedBrowserGlobal(ctx.file.text, node.start) ||
    hasPriorServerReturnGuard(ctx.file.text, node.start) ||
    isVueUseBrowserGlobalTarget(node) ||
    isNuxtUiShortcutCallback(ctx, node) ||
    isClientCallableEvidence(ctx, node) ||
    ctx.helpers.isClientOnlyExecutionContext(node, ctx.file.text) ||
    (runtime ? ssrCallerOf(ctx, node, graph) === null : !ssrCallerOf(ctx, node, graph))
  );
}

export function isNuxtUiShortcutCallback(ctx: RuleContext, node: AnyNode): boolean {
  for (let ancestor = node.__doctorParent; ancestor; ancestor = ancestor.__doctorParent) {
    if (ancestor.type !== "ArrowFunctionExpression" && ancestor.type !== "FunctionExpression")
      continue;
    const property = ancestor.__doctorParent;
    if (!isObjectValue(property, ancestor)) continue;
    const object = property.__doctorParent;
    if (object?.type !== "ObjectExpression") continue;
    if (isNuxtUiShortcutMap(ctx, object)) return true;
    const entry = object.__doctorParent;
    if (
      !property.computed &&
      (property.key?.name ?? property.key?.value) === "handler" &&
      isObjectValue(entry, object) &&
      isNuxtUiShortcutMap(ctx, entry.__doctorParent)
    )
      return true;
  }
  return false;
}

function isObjectValue(property: AnyNode, value: AnyNode) {
  return property?.type === "Property" && property.kind === "init" && property.value === value;
}

function isNuxtUiShortcutMap(ctx: RuleContext, object: AnyNode): boolean {
  const call = object?.__doctorParent;
  const callee = call?.callee;
  if (
    object?.type !== "ObjectExpression" ||
    call?.type !== "CallExpression" ||
    call.arguments[0] !== object ||
    callee?.type !== "Identifier"
  )
    return false;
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

const ssrCallers = new WeakMap<AnyNode, SsrCaller | null | undefined>();

// A helper function only runs when something calls it, so its browser globals are reported only
// when Doctor finds a call that runs during SSR.
function ssrCallerOf(
  ctx: RuleContext,
  node: AnyNode,
  graph?: ImportGraph,
): SsrCaller | null | undefined {
  if (ssrCallers.has(node)) return ssrCallers.get(node);
  const caller =
    classifyExecutionEvidence(ctx, node) === "unknown"
      ? browserGlobalSsrCaller(ctx, node, graph)
      : undefined;
  ssrCallers.set(node, caller);
  return caller;
}

export {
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
};

export type { NuxtExecutionEvidence, NuxtFileClass };
