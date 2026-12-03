import {
  AnyNode,
  NUXT_AUTO_IMPORTS,
  createRule,
  findAncestor,
  hasPriorAwaitInSameExecutionScope,
  isClientOnlyPath,
  isNuxtRuntimeFile,
  isTopLevelVueScriptSetupCall,
  nearestFunctionOrProgram,
  rendersOnServer,
  report,
  resolveLocalCalleeName,
} from "./shared.js";
import { createNuxtRuntimeEvidence } from "./evidence.js";
import { resolveLexicalBinding } from "../../../../core/internal/request-values.js";
import { nativeSetupContext } from "./native-async-context.js";
import { parentOf } from "../../../../core/ast.js";

const COMPONENT_SCOPED = new Set([
  "useAsyncData",
  "useFetch",
  "useHead",
  "useHeadSafe",
  "useSeoMeta",
]);

export const noComposableAfterAwait = createRule({
  meta: {
    id: "nuxt/context/no-composable-after-await",
    title: "Call Nuxt composables before await",
    category: "context",
    severity: "error",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/api/composables/use-nuxt-app#a-deeper-explanation-of-context",
    cacheScope: "none",
    requires: { script: true, nuxt: true, crossFile: true },
  },
  async create(ctx) {
    if (!isNuxtRuntimeFile(ctx) || !ctx.file.text.includes("await")) return;
    const evidence = createNuxtRuntimeEvidence(ctx);
    const clientFile = isClientOnlyPath(ctx.file.relativePath) || !rendersOnServer(ctx);
    const nativeAsyncContext = ctx.project.nuxt?.asyncContext === true;
    const hasNativeSetupContext =
      nativeAsyncContext && !clientFile ? await nativeSetupContext(ctx) : () => false;
    const composables = new Set([...NUXT_AUTO_IMPORTS, "useSeoMeta", "useHead", "useHeadSafe"]);
    const visit = (node: AnyNode) => {
      const name = resolveLocalCalleeName(ctx, node);
      if (!name || !composables.has(name)) return;
      if (isTopLevelVueScriptSetupCall(ctx, node)) return;
      if (name === "navigateTo" && isReturnedFromRouteMiddleware(ctx.file.relativePath, node))
        return;
      if (name === "navigateTo" && isVueComponentFunctionNavigation(ctx.file.relativePath, node))
        return;
      const callback = nearestFunctionOrProgram(node);
      const wrapper = contextWrapper(callback);
      const restored = wrapper && restoresNuxtApp(wrapper);
      const afterAwait = hasPriorAwaitInSameExecutionScope(node);
      let enteredAfterAwait = false;
      for (
        let call = wrapper;
        call && !isTopLevelVueScriptSetupCall(ctx, call);
        call = contextWrapper(nearestFunctionOrProgram(call))
      ) {
        if (hasPriorAwaitInSameExecutionScope(call)) {
          enteredAfterAwait = true;
          break;
        }
      }
      if (!afterAwait && !enteredAfterAwait) return;
      const execution = evidence.executionFor(node);
      if (execution === "event-handler" || execution === "returned-command") return;
      const appAvailable =
        clientFile ||
        execution === "client-only" ||
        ctx.helpers.isClientOnlyExecutionContext(node, ctx.file.text, ctx.project.nuxt) ||
        (restored && (!afterAwait || nativeAsyncContext)) ||
        hasNativeSetupContext(callback);
      if (appAvailable) {
        if (!COMPONENT_SCOPED.has(name)) return;
        report(
          ctx,
          node,
          "nuxt/context/no-composable-after-await",
          "warn",
          "context",
          `${name}() is called after await and may lose Vue component scope.`,
          "Call the composable before awaiting inside the helper, or call it from the component's top-level <script setup>.",
        );
        return;
      }
      report(
        ctx,
        node,
        "nuxt/context/no-composable-after-await",
        "error",
        "context",
        `${name}() is called after await in Nuxt context and may lose async context.`,
        "Call Nuxt composables before the first await or use Nuxt's compiler-aware data factories.",
      );
    };
    return { CallExpression: visit, NewExpression: visit };
  },
});

function contextWrapper(callback: AnyNode): AnyNode {
  const call = parentOf(callback);
  if (call?.type !== "CallExpression" || call.arguments[0] !== callback) return null;
  const method = call.callee;
  return method?.type === "MemberExpression" &&
    !method.computed &&
    method.property?.name === "runWithContext"
    ? call
    : null;
}

function restoresNuxtApp(call: AnyNode): boolean {
  const receiver = call.callee.object;
  if (receiver?.type !== "Identifier") return false;
  const binding = resolveLexicalBinding(receiver);
  if (
    parentOf(binding)?.kind !== "const" ||
    binding.id?.type !== "Identifier" ||
    binding.init?.type !== "CallExpression"
  )
    return false;
  const getApp = binding.init.callee;
  if (getApp?.type !== "Identifier") return false;
  const imported = resolveLexicalBinding(getApp);
  if (!imported) return getApp.name === "useNuxtApp";
  return (
    imported.type === "ImportSpecifier" &&
    imported.imported?.name === "useNuxtApp" &&
    /^(?:#app(?:\/nuxt)?|#imports|nuxt\/app)$/.test(parentOf(imported)?.source?.value)
  );
}

function isReturnedFromRouteMiddleware(path: string, node: AnyNode): boolean {
  if (!/app\/middleware\/.+\.[cm]?[jt]s$/.test(path)) return false;
  const returned = findAncestor(node, (parent) => parent.type === "ReturnStatement") !== null;
  if (!returned) return false;
  return (
    findAncestor(
      node,
      (parent) =>
        parent.type === "CallExpression" && parent.callee?.name === "defineNuxtRouteMiddleware",
    ) !== null
  );
}

function isVueComponentFunctionNavigation(path: string, node: AnyNode): boolean {
  if (!path.endsWith(".vue")) return false;
  const fn = nearestFunctionOrProgram(node);
  return Boolean(fn && fn.type !== "Program");
}
