import {
  codeForRuleId,
  createRule,
  diagnosticForCode,
  type Confidence,
  type SourceRange,
  type RuleContext,
  type TemplateElementNode,
} from "../../../../core/index.js";
import { doctorInternalDiagnostics } from "../../../../core/internal-diagnostic-handles.js";
import { staticMemberName, unwrapExpression } from "../../../../core/internal/request-values.js";
import { diagnosticCodesByRuleId, diagnostics } from "../../diagnostics.js";
import {
  namePattern,
  nearestFunctionOrProgram,
  sourceForNode,
  walkScriptLocal,
  type AnyNode,
} from "../../../../core/rule-authoring.js";

export { createRule };
export {
  findAncestor,
  namePattern,
  nearestFunctionOrProgram,
  sourceForNode,
  walkScriptLocal,
  type AnyNode,
} from "../../../../core/rule-authoring.js";
export {
  classifyNuxtFile,
  isConfigBuildFile,
  isContentDocsFile,
  isExplicitlyScannedByNuxt,
  isExplicitPlugin,
  isGeneratedFile,
  isNuxtRoutedAppFile,
  isNuxtRuntimeFile,
  isRuntimeAppFile,
  isServerRuntimeFile,
  nuxtPagePath,
  rendersOnServer,
  resolveSameFile,
  toPosixPath,
  NUXT_APP_DIRS,
  type NuxtFileClass,
} from "./file-classification.js";
export {
  classifyExecutionEvidence,
  isClientCallableEvidence,
  isClientOnlyPath,
  isInsideExportedFunction,
  isLikelyRenderedTimeExpression,
  isPayloadSerializedEvidence,
  isRenderedTemplateName,
  isReusableDataComposableContext,
  isSourceOnlyExecutionEvidence,
  isSsrExecutedEvidence,
  isTopLevelVueScriptSetupCall,
  type NuxtExecutionEvidence,
} from "./execution-evidence.js";

export const NUXT_AUTO_IMPORTS = new Set([
  "useFetch",
  "useAsyncData",
  "useRoute",
  "useRouter",
  "useRuntimeConfig",
  "useNuxtApp",
  "navigateTo",
  "definePageMeta",
  "defineNuxtRouteMiddleware",
  "useState",
]);
const NUXT_AUTO_IMPORT_TEXT_RE = namePattern([
  ...NUXT_AUTO_IMPORTS,
  "useLazyFetch",
  "useLazyAsyncData",
]);
export const BROWSER_SIDE_EFFECTS = new Set([
  "localStorage.setItem",
  "sessionStorage.setItem",
  "document.write",
  "document.title",
]);
export const BROWSER_GLOBALS = new Set([
  "window",
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
  "location",
  "ResizeObserver",
  "IntersectionObserver",
]);
export function report(
  ctx: RuleContext,
  node: AnyNode,
  ruleId: string,
  severity: any,
  category: string,
  message: string,
  suggestion: string,
  confidence?: Confidence,
  related?: Array<{ file: string; range?: SourceRange; message: string }>,
) {
  const code = codeForRuleId(diagnosticCodesByRuleId, ruleId);
  if (!code) throw doctorInternalDiagnostics.DOC0013({ ruleId });
  const diagnostic = diagnosticForCode(diagnostics, code);
  if (!diagnostic) throw doctorInternalDiagnostics.DOC0013({ ruleId, code });
  ctx.helpers.report(ctx, node, diagnostic({ why: message, fix: suggestion }), {
    ruleId,
    severity,
    category,
    ...(confidence && { confidence }),
    ...(related && { related }),
  });
}

export function hasPriorAwaitInSameExecutionScope(node: AnyNode): boolean {
  const scope = nearestFunctionOrProgram(node);
  if (!scope) return false;
  let seenAwait = false;
  const targetStart = node.start ?? node.range?.[0] ?? 0;
  walkScriptLocal(scope.body ?? scope, (current) => {
    if (seenAwait || current.type !== "AwaitExpression") return;
    const currentStart = current.start ?? current.range?.[0] ?? Number.POSITIVE_INFINITY;
    if (currentStart >= targetStart) return;
    if (nearestFunctionOrProgram(current) !== scope) return;
    seenAwait = true;
  });
  return seenAwait;
}

export function resolveLocalCalleeName(ctx: RuleContext, node: AnyNode): string | null {
  const name = ctx.helpers.getCalleeName(node);
  if (!name) return null;
  return getLocalAliasMap(ctx).get(name) ?? name;
}

function getLocalAliasMap(ctx: RuleContext): Map<string, string> {
  const key = `nuxt:local-callee-aliases:${ctx.file.hash}`;
  const cached = ctx.cache.get<Map<string, string>>(key);
  if (cached) return cached;
  const aliases = new Map<string, string>();
  ctx.cache.set(key, aliases);
  // An alias initializer must spell an auto-import name, unless escapes hide it.
  if (!NUXT_AUTO_IMPORT_TEXT_RE.test(ctx.file.text)) return aliases;
  walkScriptLocal(ctx.file.scriptAst, (node) => {
    if (node.type !== "VariableDeclarator" || node.id?.type !== "Identifier") return;
    const initName = ctx.helpers.getCalleeName({ callee: node.init });
    if (initName && NUXT_AUTO_IMPORTS.has(initName)) aliases.set(node.id.name, initName);
  });
  return aliases;
}

export function includeTrailingNewline(text: string, end: number) {
  return text[end] === "\r" && text[end + 1] === "\n"
    ? end + 2
    : text[end] === "\n"
      ? end + 1
      : end;
}

const CLASS_MEMBERS = new Set([
  "PropertyDefinition",
  "MethodDefinition",
  "AccessorProperty",
  "TSAbstractPropertyDefinition",
  "TSAbstractMethodDefinition",
]);

export function isObjectPropertyKey(node: AnyNode) {
  const parent = node.parent ?? node.__doctorParent;
  if (
    parent?.type === "Property" &&
    (parent.key === node || parent.value === node) &&
    !parent.computed
  ) {
    const container = parent.parent ?? parent.__doctorParent;
    if (parent.shorthand && container?.type === "ObjectPattern") return true;
    return parent.key === node && !parent.shorthand;
  }
  return (
    (CLASS_MEMBERS.has(parent?.type) && parent.key === node && !parent.computed) ||
    (parent?.type === "MemberExpression" && parent.property === node && !parent.computed) ||
    (parent?.type === "StaticMemberExpression" && parent.property === node)
  );
}

export function isVueUseBrowserGlobalTarget(node: AnyNode) {
  const parent = node.__doctorParent ?? node.parent;
  if (!parent || parent.type !== "CallExpression") return false;
  if (!parent.arguments?.includes(node)) return false;
  const callee = parent.callee?.name;
  return (
    callee === "useEventListener" ||
    callee === "useScroll" ||
    callee === "useScrollLock" ||
    callee === "useElementBounding" ||
    callee === "useIntersectionObserver" ||
    callee === "useResizeObserver"
  );
}

const REQUEST_URL_PROPERTIES = new Set([
  "hostname",
  "host",
  "origin",
  "port",
  "protocol",
  "pathname",
  "search",
]);

function outerExpression(node: AnyNode) {
  while (
    node.__doctorParent?.expression === node &&
    (node.__doctorParent.type === "ChainExpression" ||
      unwrapExpression(node.__doctorParent) !== node.__doctorParent)
  ) {
    node = node.__doctorParent;
  }
  return node;
}

function memberAccess(object: AnyNode) {
  object = outerExpression(object);
  const member = object.__doctorParent;
  return member?.type === "MemberExpression" && member.object === object ? member : undefined;
}

function isRequestUrlRead(node: AnyNode) {
  let location = node;
  if (node.name === "window" || node.name === "document") {
    location = memberAccess(node);
    if (staticMemberName(location) !== "location") return false;
  } else if (node.name !== "location") return false;

  const access = memberAccess(location);
  const property = staticMemberName(access);
  if (!property || !REQUEST_URL_PROPERTIES.has(property)) return false;
  let target = outerExpression(access);
  for (let parent = target.__doctorParent; parent; parent = target.__doctorParent) {
    if (
      parent.type === "AssignmentExpression" ||
      parent.type === "AssignmentPattern" ||
      parent.type === "ForInStatement" ||
      parent.type === "ForOfStatement"
    )
      return parent.left !== target;
    if (parent.type === "UpdateExpression" || parent.operator === "delete") return false;
    if (
      parent.type !== "ArrayPattern" &&
      parent.type !== "ObjectPattern" &&
      !(parent.type === "RestElement" && parent.argument === target) &&
      !(
        parent.type === "Property" &&
        parent.value === target &&
        parent.__doctorParent?.type === "ObjectPattern"
      )
    )
      break;
    target = parent;
  }
  return true;
}

export function replacementForBrowserGlobal(node: AnyNode, moduleScope = false) {
  const name: string = node.name;
  if (moduleScope) {
    return isRequestUrlRead(node)
      ? "This read runs when the module is imported, which <ClientOnly> and onMounted() can't defer. Turn the value into a function that reads useRequestURL(), which works on the server and the client, and call it from setup, a plugin or middleware."
      : "This browser access runs when the module is imported, which <ClientOnly> and onMounted() can't defer. Move the operation into a function and call it from client-only code or behind import.meta.client. If the value drives SSR markup, use the same initial value on the server and client and invoke it in onMounted() to update that value, or use CSS for viewport-dependent layout.";
  }
  if (name === "localStorage" || name === "sessionStorage")
    return "Use useCookie() for SSR-visible preference state, or read browser storage inside onMounted().";
  if (name === "window" || name === "document")
    return "Use <ClientOnly>, onMounted(), or a .client plugin for browser-only DOM work.";
  return "Guard this with import.meta.client or move it to client-only code.";
}

export function simpleTagRenameFix(text: string, node: TemplateElementNode, replacement: string) {
  const start = node.loc.start.offset;
  const end = node.loc.end.offset;
  const snippet = text.slice(start, end);
  const replaced = snippet
    .replaceAll("RouterView", replacement)
    .replaceAll("router-view", replacement);
  return {
    kind: "suggestion" as const,
    edits: [{ range: { start, end }, text: replaced }],
  };
}

export function isNewDate(node: AnyNode) {
  return node.type === "NewExpression" && node.callee?.name === "Date" && !node.arguments?.length;
}

export function isStableKeyNode(node: AnyNode) {
  return node.type === "Literal" || node.type === "TemplateLiteral";
}

export function isObviouslyUnstableKeyNode(node: AnyNode, source: string) {
  const text = sourceForNode(node, source);
  return /(?:Math\.random|Date\.now|new\s+Date|randomUUID|crypto\.randomUUID)\s*\(/.test(text);
}
