// Which Vue, VueUse and Nuxt API a call or reference resolves to.
import type { NuxtProjectInfo } from "../../primitives.js";
import {
  isFunctionNode,
  type NodeOf,
  parentOf,
  TYPE_AND_PARENS,
  unwrapExpression,
} from "../../ast.js";
import {
  type CallExpression,
  getNodeName,
  hasLocalBinding,
  type MaybeNode,
  scopeBindings,
} from "./scope.js";
import { getDoctorParents } from "./guard-context.js";

export const CLIENT_LIFECYCLE_CALLEES = new Set([
  "onMounted",
  "onBeforeMount",
  "onUnmounted",
  "onBeforeUnmount",
  "onNuxtReady",
  "onPrehydrate",
]);

export const CLIENT_EVENT_CALLEES = new Set([
  "addEventListener",
  "window.addEventListener",
  "document.addEventListener",
  "useEventListener",
  "onKeyDown",
  "onKeyUp",
  "onKeyStroke",
  "onClickOutside",
  "onLongPress",
  "usePointerSwipe",
  "useSwipe",
  "useIntersectionObserver",
  "useResizeObserver",
]);

export const WATCH_CALLEES = ["watch", "watchEffect", "watchPostEffect"];
// ofetch runs these around every request, including the ones useFetch() makes during SSR.
export const FETCH_INTERCEPTORS = new Set([
  "onRequest",
  "onRequestError",
  "onResponse",
  "onResponseError",
]);
export const TIMER_CALLBACK_CALLEES = new Set([
  "setTimeout",
  "setInterval",
  "requestAnimationFrame",
  "requestIdleCallback",
]);

export function isVueCall(node: MaybeNode, api: string): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
  const member =
    callee.type === "MemberExpression" && !callee.computed && getNodeName(callee.property) === api
      ? callee
      : undefined;
  const identifier = member ? member.object : callee;
  if (identifier.type !== "Identifier") return false;
  if (!hasLocalBinding(identifier)) return !member && identifier.name === api;
  return namedImportSource(identifier, api, !!member) === "vue";
}

export function namedImportSource(
  identifier: MaybeNode,
  api: string,
  namespace = false,
): string | undefined {
  if (identifier?.type !== "Identifier") return;
  for (const scope of getDoctorParents(identifier)) {
    if (!scopeBindings(scope).has(identifier.name)) continue;
    if (scope.type !== "Program") return;
    const declaration = scope.body.find(
      (statement): statement is NodeOf<"ImportDeclaration"> =>
        statement.type === "ImportDeclaration" &&
        statement.importKind !== "type" &&
        statement.specifiers.some(
          (specifier) =>
            specifier.local.name === identifier.name &&
            (namespace
              ? specifier.type === "ImportNamespaceSpecifier"
              : specifier.type === "ImportSpecifier" &&
                specifier.importKind !== "type" &&
                getNodeName(specifier.imported) === api),
        ),
    );
    return declaration?.source.value;
  }
}

export function isFrameworkApiReference(
  node: MaybeNode,
  api: string,
  origins: RegExp,
  nuxt?: NuxtProjectInfo,
): boolean {
  const callee = unwrapExpression(node, TYPE_AND_PARENS);
  const member = callee?.type === "MemberExpression" && !callee.computed ? callee : undefined;
  const reference = member ? member.object : callee;
  if (reference?.type !== "Identifier") return false;
  if (member && getNodeName(member.property) !== api) return false;
  if (origins.test(namedImportSource(reference, api, !!member) ?? "")) return true;
  if (member || !nuxt || (nuxt.manifestPath && !nuxt.autoImportsAuthoritative)) return false;
  for (const [name, entry] of nuxt.autoImports) {
    if (entry.type || entry.name !== api || !origins.test(entry.from)) continue;
    if (namedImportSource(reference, name) === "#imports") return true;
    if (nuxt.autoImportEnabled && reference.name === name && !hasLocalBinding(reference))
      return true;
  }
  return false;
}

export function isVueCompositionCall(
  call: CallExpression,
  api: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const callee = unwrapExpression(call.callee, TYPE_AND_PARENS);
  const member = callee.type === "MemberExpression" && !callee.computed ? callee : undefined;
  const reference = member ? member.object : callee;
  if (reference.type !== "Identifier") return false;
  if (member && getNodeName(member.property) !== api) return false;
  const vueSource = /^(?:vue|@vue\/(?:runtime-core|runtime-dom))$/;
  if (hasLocalBinding(reference)) {
    const source = namedImportSource(reference, api, !!member);
    if (source && vueSource.test(source)) return true;
    if (member || !nuxt) return false;
    return [...nuxt.autoImports].some(
      ([name, entry]) =>
        !entry.type &&
        entry.name === api &&
        vueSource.test(entry.from) &&
        namedImportSource(reference, name) === "#imports",
    );
  }
  if (member || !nuxt?.autoImportEnabled) return false;
  const entry = nuxt.autoImports.get(reference.name);
  return entry
    ? !entry.type && entry.name === api && vueSource.test(entry.from)
    : !nuxt.autoImportsAuthoritative && reference.name === api;
}

export function isSsrComponentSetup(call: CallExpression, source: string): boolean {
  const owner = getDoctorParents(call).find(isFunctionNode);
  if (!owner) {
    return [...source.matchAll(/<script\b([^>]*)>[\s\S]*?<\/script\s*>/gi)].some(
      (match) =>
        /(?:^|\s)setup(?:\s|=|$)/.test(match[1]) &&
        match.index + match[0].indexOf(">") < call.start &&
        call.end <= match.index + match[0].lastIndexOf("</"),
    );
  }
  const property = parentOf(owner);
  return (
    source.includes("<script") &&
    property?.type === "Property" &&
    property.value === owner &&
    !property.computed &&
    getNodeName(property.key) === "setup" &&
    parentOf(parentOf(property))?.type === "ExportDefaultDeclaration"
  );
}
