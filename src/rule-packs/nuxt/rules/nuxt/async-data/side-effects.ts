import type { RuleContext } from "../../../../../core/index.js";
import {
  isFunctionNode as isFunction,
  parentOf,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type Node,
} from "../../../../../core/ast.js";
import { findAncestor, walkScriptLocal } from "../shared.js";
import {
  asyncDataRuleOptions,
  isWriteLikePath,
  WRITE_METHODS,
  type ReplayableFindingConfidence,
} from "./options.js";
import { getStaticRequestPathname } from "./requests.js";
import {
  getObjectPropertyValue,
  isMemberExpression,
  objectExpression,
  resolveHttpMethod,
  resolveRequestPath,
} from "./syntax.js";

export interface SideEffectMatch {
  node: Node;
  kind: "mutating-fetch" | "toast" | "navigation" | "refresh" | "store-write" | "analytics";
  confidence: ReplayableFindingConfidence;
  method?: string | null;
  path?: string | null;
}

export function collectReplayableSideEffects(
  ctx: RuleContext,
  root: Node | null,
): SideEffectMatch[] {
  if (!root) return [];
  const matches: SideEffectMatch[] = [];
  const options = asyncDataRuleOptions(ctx);
  const extraSideEffectCallees = new Set(options.sideEffectCallees ?? []);
  const storeIdentifiers = collectLocalStoreIdentifiers(ctx);
  const syncInvokedFunctions = collectSyncInvokedNestedFunctions(root);
  walkScriptLocal(root, (node) => {
    if (node === root) return;
    if (isInsideDeferredCallback(root, node)) return;
    if (isInsideUninvokedNestedFunction(root, node, syncInvokedFunctions)) return;
    if (hasDeferredCallbackPrefix(ctx, node)) return;

    if (node.type === "AssignmentExpression" && isStoreMember(node.left, storeIdentifiers)) {
      matches.push({ node, kind: "store-write", confidence: "heuristic-side-effect" });
      return;
    }
    if (node.type !== "CallExpression") return;

    const callee = ctx.helpers.getCalleeName(node) ?? "";
    if (callee === "$fetch") {
      const fetchOptions = objectExpression(node.arguments.at(1));
      const method = resolveHttpMethod(getObjectPropertyValue(fetchOptions, "method"));
      if (method && WRITE_METHODS.has(method)) {
        const request = node.arguments.at(0);
        matches.push({
          node,
          kind: "mutating-fetch",
          method,
          path: resolveRequestPath(request),
          confidence:
            method !== "POST" ||
            isWriteLikePath(getStaticRequestPathname(ctx, request, options), options)
              ? "proven-write"
              : "heuristic-side-effect",
        });
      }
      return;
    }
    if (callee === "toast.add") {
      matches.push({ node, kind: "toast", confidence: "heuristic-side-effect" });
      return;
    }
    if (callee === "navigateTo") {
      matches.push({ node, kind: "navigation", confidence: "heuristic-side-effect" });
      return;
    }
    if (callee === "refreshNuxtData") {
      matches.push({ node, kind: "refresh", confidence: "explicit-replay-risk" });
      return;
    }
    if (callee === "analytics.track" || callee === "trackEvent" || callee === "eventBus.emit") {
      matches.push({ node, kind: "analytics", confidence: "heuristic-side-effect" });
      return;
    }
    if (callee.endsWith(".$patch"))
      matches.push({ node, kind: "store-write", confidence: "heuristic-side-effect" });
    if (extraSideEffectCallees.has(callee))
      matches.push({ node, kind: "analytics", confidence: "heuristic-side-effect" });
  });
  return dedupeSideEffects(matches);
}

function isStoreMember(node: Node, storeIdentifiers: ReadonlySet<string>): boolean {
  return (
    isMemberExpression(node) &&
    node.object.type === "Identifier" &&
    storeIdentifiers.has(node.object.name)
  );
}

function isInsideUninvokedNestedFunction(
  root: Node,
  node: Node,
  syncInvokedFunctions: ReadonlySet<Node>,
): boolean {
  let current = parentOf(node) ?? node.parent;
  while (current && current !== root) {
    if (isFunction(current)) {
      const parent = parentOf(current) ?? current.parent;
      if (parent?.type === "CallExpression" && parent.callee !== current) return true;
      return !syncInvokedFunctions.has(current);
    }
    current = parentOf(current) ?? current.parent;
  }
  return false;
}

function isInsideDeferredCallback(root: Node, node: Node): boolean {
  return (
    findAncestor(node, (parent) => {
      if (parent === root || !isFunction(parent)) return false;
      const call = parentOf(parent) ?? parent.parent;
      return call?.type === "CallExpression" && call.callee !== parent;
    }) !== null
  );
}

function hasDeferredCallbackPrefix(ctx: RuleContext, node: Node): boolean {
  const before = ctx.file.text.slice(Math.max(0, node.start - 160), node.start);
  return /(?:onMounted|onBeforeMount|watch|watchEffect|useEventListener|addEventListener)\s*\([^;\n]*=>\s*$/s.test(
    before,
  );
}

function collectLocalStoreIdentifiers(ctx: RuleContext): Set<string> {
  const names = new Set<string>();
  walkScriptLocal(ctx.file.scriptAst, (node) => {
    if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier") return;
    const init = unwrapExpression(node.init, TYPE_PARENS_CHAIN);
    const callee = ctx.helpers.getCalleeName(init) ?? "";
    if (/^use[A-Z]\w*Store$/.test(callee)) names.add(node.id.name);
  });
  return names;
}

function collectSyncInvokedNestedFunctions(root: Node): Set<Node> {
  const functionsByName = new Map<string, Node>();
  const invoked = new Set<Node>();

  walkScriptLocal(root, (node) => {
    if (node === root || isInsideUninvokedNestedFunction(root, node, new Set())) return;
    if (node.type === "FunctionDeclaration" && node.id?.name)
      functionsByName.set(node.id.name, node);
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      isFunction(node.init)
    )
      functionsByName.set(node.id.name, node.init);
  });

  walkScriptLocal(root, (node) => {
    if (node === root || isInsideUninvokedNestedFunction(root, node, new Set())) return;
    if (node.type !== "CallExpression") return;
    if (node.callee.type === "Identifier") {
      const fn = functionsByName.get(node.callee.name);
      if (fn) invoked.add(fn);
    }
    if (isFunction(node.callee)) invoked.add(node.callee);
  });

  return invoked;
}

function dedupeSideEffects(matches: SideEffectMatch[]): SideEffectMatch[] {
  const seen = new Set<string>();
  return matches.filter((match) => {
    const key = `${match.kind}:${match.node.start}:${match.node.end}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
