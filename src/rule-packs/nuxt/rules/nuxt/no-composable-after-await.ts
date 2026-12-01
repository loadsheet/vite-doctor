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
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    const evidence = createNuxtRuntimeEvidence(ctx);
    if (!isNuxtRuntimeFile(ctx) || isClientOnlyPath(ctx.file.relativePath) || !rendersOnServer(ctx))
      return;
    const nativeAsyncContext = ctx.project.nuxt?.asyncContext === true;
    const composables = new Set([...NUXT_AUTO_IMPORTS, "useSeoMeta", "useHead", "useHeadSafe"]);
    const visit = (node: AnyNode) => {
      const name = resolveLocalCalleeName(ctx, node);
      if (!name || !composables.has(name) || !hasPriorAwaitInSameExecutionScope(node)) return;
      if (isTopLevelVueScriptSetupCall(ctx, node)) return;
      if (name === "navigateTo" && isReturnedFromRouteMiddleware(ctx.file.relativePath, node))
        return;
      if (name === "navigateTo" && isVueComponentFunctionNavigation(ctx.file.relativePath, node))
        return;
      if (evidence.isClientCallable(node)) return;
      if (ctx.helpers.isClientOnlyExecutionContext(node, ctx.file.text)) return;
      if (isInsideRestoredNuxtContext(node) && !hasPriorAwaitInSameExecutionScope(node, true))
        return;
      if (nativeAsyncContext) {
        if (!COMPONENT_SCOPED.has(name) || !hasPriorAwaitInSameExecutionScope(node, true)) return;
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

function isInsideRestoredNuxtContext(node: AnyNode): boolean {
  const callback = nearestFunctionOrProgram(node);
  const call = callback?.__doctorParent;
  if (call?.type !== "CallExpression" || call.arguments[0] !== callback) return false;
  const method = call.callee;
  if (
    method?.type !== "MemberExpression" ||
    method.computed ||
    method.property?.name !== "runWithContext" ||
    method.object?.type !== "Identifier"
  )
    return false;
  const binding = resolveLexicalBinding(method.object);
  if (binding?.__doctorParent?.kind !== "const" || binding.init?.type !== "CallExpression")
    return false;
  const getApp = binding.init.callee;
  if (getApp?.type !== "Identifier") return false;
  const imported = resolveLexicalBinding(getApp);
  if (!imported) return getApp.name === "useNuxtApp";
  return (
    imported.type === "ImportSpecifier" &&
    imported.imported?.name === "useNuxtApp" &&
    /^(?:#app(?:\/nuxt)?|#imports|nuxt\/app)$/.test(imported.__doctorParent?.source?.value)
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
