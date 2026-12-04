import { isClientOnlyPath } from "./client-only-files.js";
import { nearestFunctionOrProgram } from "../../../../core/rule-authoring.js";
import { type Node, parentOf, unwrapExpression } from "../../../../core/ast.js";
import { VALUE_WRAPPERS } from "./execution-evidence/values.js";
import type { RuleContext } from "../../../../core/index.js";
import { isVueUseClientCallbackExecution } from "./vueuse-callback-evidence.js";
import { getTemplateSource } from "./execution-evidence/template.js";
import {
  isCallFlowClientCallable,
  isLifecycleOrWatcherCallback,
  isReturnedCommandCallback,
  isTemplateBoundFunction,
} from "./execution-evidence/call-flow.js";
export { isLikelyRenderedTimeExpression } from "./execution-evidence/render-flow.js";
export {
  isRenderedTemplateName,
  getRenderedReferences,
  CLIENT_ONLY_TAGS,
} from "./execution-evidence/template.js";
export { initiallyInactiveTemplateBranches } from "./execution-evidence/initial-values.js";

export type NuxtExecutionEvidence =
  | "setup-time"
  | "event-handler"
  | "returned-command"
  | "lifecycle-only"
  | "client-only"
  | "server-only"
  | "unknown";

export { isClientOnlyPath };

export function isSkippedBySsrFlag(operation: Node): boolean {
  for (
    let child = operation, parent = parentOf(child);
    parent;
    child = parent, parent = parentOf(child)
  ) {
    if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
      const onServer = ssrFlagValue(parent.test);
      if (
        (onServer === false && child === parent.consequent) ||
        (onServer === true && child === parent.alternate)
      )
        return true;
    }
    if (parent.type === "LogicalExpression" && child === parent.right) {
      const onServer = ssrFlagValue(parent.left);
      if (
        (parent.operator === "&&" && onServer === false) ||
        (parent.operator === "||" && onServer === true)
      )
        return true;
    }
  }
  return false;
}

function ssrFlagValue(expression: Node): boolean | undefined {
  const node = unwrapExpression(expression, VALUE_WRAPPERS);
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const value = ssrFlagValue(node.argument);
    return value === undefined ? undefined : !value;
  }
  if (node.type !== "MemberExpression" || node.computed) return;
  const object = unwrapExpression(node.object, VALUE_WRAPPERS);
  if (
    object.type !== "MetaProperty" ||
    object.meta.name !== "import" ||
    object.property.name !== "meta"
  )
    return;
  const flag = node.property.name;
  if (flag === "client") return false;
  if (flag === "server") return true;
}

export function classifyExecutionEvidence(
  ctx: RuleContext,
  node: Node,
  watcherExecution?: (callback: Node) => boolean | undefined,
  { nearbyEventHint = true } = {},
): NuxtExecutionEvidence {
  if (!nearbyEventHint || watcherExecution)
    return computeExecutionEvidence(ctx, node, watcherExecution, nearbyEventHint);
  const cache = getEvidenceCache(ctx);
  const hit = cache.get(node);
  if (hit) return hit;
  const result = computeExecutionEvidence(ctx, node);
  cache.set(node, result);
  return result;
}

export function isSsrExecutedEvidence(ctx: RuleContext, node: Node) {
  const evidence = classifyExecutionEvidence(ctx, node);
  return evidence === "setup-time" || evidence === "unknown";
}

export function isClientCallableEvidence(ctx: RuleContext, node: Node) {
  const evidence = classifyExecutionEvidence(ctx, node);
  return (
    evidence === "client-only" || evidence === "event-handler" || evidence === "returned-command"
  );
}

export function isPayloadSerializedEvidence(ctx: RuleContext, node: Node) {
  return (
    !isClientOnlyPath(ctx.file.relativePath) &&
    classifyExecutionEvidence(ctx, node) !== "client-only"
  );
}

export function isReusableDataComposableContext(ctx: RuleContext, node: Node) {
  if (/^app\/composables\/use[A-Z]\w+\.[cm]?[jt]s$/.test(ctx.file.relativePath)) return true;
  return isInsideExportedFunction(ctx.file.text, node.start);
}

export function isSourceOnlyExecutionEvidence(ctx: RuleContext, node: Node) {
  return (
    classifyExecutionEvidence(ctx, node) === "unknown" &&
    !ctx.project.nuxt?.manifest?.evidence?.buildManifest
  );
}

export function isTopLevelVueScriptSetupCall(ctx: RuleContext, node: Node) {
  if (!ctx.file.relativePath.endsWith(".vue") || !/<script\b[^>]*\bsetup\b/.test(ctx.file.text))
    return false;
  return nearestFunctionOrProgram(node)?.type === "Program";
}

export function isInsideExportedFunction(text: string, offset: number) {
  const before = text.slice(Math.max(0, offset - 260), offset);
  return /export\s+(async\s+)?function\s+use[A-Z]\w+|export\s+const\s+use[A-Z]\w+\s*=/.test(before);
}

function computeExecutionEvidence(
  ctx: RuleContext,
  node: Node,
  watcherExecution?: (callback: Node) => boolean | undefined,
  nearbyEventHint = true,
): NuxtExecutionEvidence {
  if (
    isClientOnlyPath(ctx.file.relativePath) ||
    ctx.helpers.isClientOnlyExecutionContext(node, ctx.file.text, ctx.project.nuxt)
  )
    return "client-only";
  if (ctx.helpers.isNuxtServerFile(ctx.file.relativePath)) return "server-only";
  if (isVueUseClientCallbackExecution(ctx, node, () => getTemplateSource(ctx)))
    return "client-only";
  if (isCallFlowClientCallable(ctx, node)) return "event-handler";
  if (isReturnedCommandCallback(node)) return "returned-command";
  if (
    isTemplateBoundFunction(ctx, node) ||
    (nearbyEventHint && ctx.helpers.isLikelyEventHandler(ctx.file.text, node.start))
  )
    return "event-handler";
  if (isLifecycleOrWatcherCallback(node, watcherExecution)) return "lifecycle-only";
  return nearestFunctionOrProgram(node)?.type === "Program" ? "setup-time" : "unknown";
}

function getEvidenceCache(ctx: RuleContext): WeakMap<Node, NuxtExecutionEvidence> {
  const key = `nuxt:evidence:${ctx.file.hash}`;
  let cache = ctx.cache.get<WeakMap<Node, NuxtExecutionEvidence>>(key);
  if (!cache) {
    cache = new WeakMap();
    ctx.cache.set(key, cache);
  }
  return cache;
}
