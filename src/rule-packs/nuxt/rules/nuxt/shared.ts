import {
  codeForRuleId,
  createRule,
  diagnosticForCode,
  type Confidence,
  type DoctorSeverity,
  type SourceRange,
  type RuleContext,
  type TemplateElementNode,
} from "../../../../core/index.js";
import { doctorInternalDiagnostics } from "../../../../core/internal-diagnostic-handles.js";
import { staticMemberName } from "../../../../core/internal/request-values.js";
import { diagnosticCodesByRuleId, diagnostics } from "../../diagnostics.js";
import {
  namePattern,
  findAncestor,
  nearestFunctionOrProgram,
  walkScriptLocal,
} from "../../../../core/rule-authoring.js";
import {
  parentOf,
  TYPE_PARENS_CHAIN,
  type IsGlobal,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

export { createRule };

/**
 * An `IsGlobal` that takes every `undefined` identifier as the global, for code that resolves no
 * scopes or where no app shadows `undefined`.
 */
export const unscoped: IsGlobal = () => true;
export { toPosixPath } from "../../../../core/project-paths.js";
export {
  findAncestor,
  namePattern,
  nearestFunctionOrProgram,
  sourceForNode,
  walkScriptLocal,
} from "../../../../core/rule-authoring.js";
export {
  classifyNuxtFile,
  isConfigBuildFile,
  isContentDocsFile,
  isExplicitPlugin,
  isNuxtRoutedAppFile,
  isNuxtRuntimeFile,
  isRuntimeAppFile,
  isServerRuntimeFile,
  nuxtPagePath,
  rendersOnServer,
  resolveSameFile,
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
  node: unknown,
  ruleId: string,
  severity: DoctorSeverity,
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

export function hasPriorAwaitInSameExecutionScope(node: Node): boolean {
  const scope = nearestFunctionOrProgram(node);
  if (!scope) return false;
  let seenAwait = false;
  walkScriptLocal(scope.body ?? scope, (current) => {
    if (seenAwait || current.type !== "AwaitExpression") return;
    if (nearestFunctionOrProgram(current) !== scope) return;
    seenAwait =
      current.end <= node.start || findAncestor(current, (parent) => parent === node) !== null;
  });
  return seenAwait;
}

export function resolveLocalCalleeName(ctx: RuleContext, node: unknown): string | null {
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
    if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier") return;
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

type ClassMember = NodeOf<
  | "PropertyDefinition"
  | "MethodDefinition"
  | "AccessorProperty"
  | "TSAbstractPropertyDefinition"
  | "TSAbstractMethodDefinition"
>;
const CLASS_MEMBERS: ReadonlySet<string> = new Set<ClassMember["type"]>([
  "PropertyDefinition",
  "MethodDefinition",
  "AccessorProperty",
  "TSAbstractPropertyDefinition",
  "TSAbstractMethodDefinition",
]);

function isClassMember(node: Node | undefined): node is ClassMember {
  return node !== undefined && CLASS_MEMBERS.has(node.type);
}

export function isObjectPropertyKey(node: Node): boolean {
  const parent = node.parent ?? parentOf(node);
  if (
    parent?.type === "Property" &&
    (parent.key === node || parent.value === node) &&
    !parent.computed
  ) {
    const container = parent.parent ?? parentOf(parent);
    if (parent.shorthand && container?.type === "ObjectPattern") return true;
    return parent.key === node && !parent.shorthand;
  }
  return (
    (isClassMember(parent) && parent.key === node && !parent.computed) ||
    (parent?.type === "MemberExpression" && parent.property === node && !parent.computed)
  );
}

const VUEUSE_TARGET_CALLS = new Set([
  "useEventListener",
  "useScroll",
  "useScrollLock",
  "useElementBounding",
  "useIntersectionObserver",
  "useResizeObserver",
]);

export function isVueUseBrowserGlobalTarget(node: Node): boolean {
  const parent = parentOf(node) ?? node.parent;
  if (parent?.type !== "CallExpression") return false;
  if (!parent.arguments.some((argument) => argument === node)) return false;
  return parent.callee.type === "Identifier" && VUEUSE_TARGET_CALLS.has(parent.callee.name);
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

const OUTER_WRAPPERS: ReadonlySet<string> = TYPE_PARENS_CHAIN;

/** `node` with the type syntax, parentheses and optional chains around it. */
function outerExpression(node: Node): Node {
  for (let parent = parentOf(node); parent; parent = parentOf(node)) {
    if (!OUTER_WRAPPERS.has(parent.type) || !("expression" in parent)) break;
    if (parent.expression !== node) break;
    node = parent;
  }
  return node;
}

function memberAccess(object: Node): NodeOf<"MemberExpression"> | undefined {
  object = outerExpression(object);
  const member = parentOf(object);
  return member?.type === "MemberExpression" && member.object === object ? member : undefined;
}

function identifierName(node: Node): string | undefined {
  return node.type === "Identifier" ? node.name : undefined;
}

function isRequestUrlRead(node: Node): boolean {
  const name = identifierName(node);
  let location = node;
  if (name === "window" || name === "document") {
    const member = memberAccess(node);
    if (!member || staticMemberName(member) !== "location") return false;
    location = member;
  } else if (name !== "location") return false;

  const access = memberAccess(location);
  if (!access) return false;
  const property = staticMemberName(access);
  if (!property || !REQUEST_URL_PROPERTIES.has(property)) return false;
  let target = outerExpression(access);
  for (let parent = parentOf(target); parent; parent = parentOf(target)) {
    if (
      parent.type === "AssignmentExpression" ||
      parent.type === "AssignmentPattern" ||
      parent.type === "ForInStatement" ||
      parent.type === "ForOfStatement"
    )
      return parent.left !== target;
    if (
      parent.type === "UpdateExpression" ||
      (parent.type === "UnaryExpression" && parent.operator === "delete")
    )
      return false;
    if (
      parent.type !== "ArrayPattern" &&
      parent.type !== "ObjectPattern" &&
      !(parent.type === "RestElement" && parent.argument === target) &&
      !(
        parent.type === "Property" &&
        parent.value === target &&
        parentOf(parent)?.type === "ObjectPattern"
      )
    )
      break;
    target = parent;
  }
  return true;
}

export function replacementForBrowserGlobal(node: Node, moduleScope = false) {
  const name = identifierName(node);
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

export function isNewDate(node: Node): boolean {
  return (
    node.type === "NewExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "Date" &&
    node.arguments.length === 0
  );
}
