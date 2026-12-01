import type { RuleContext } from "../../../../core/index.js";
import {
  resolveLexicalBinding,
  staticMemberName,
  staticRequestString,
  unwrapExpression,
} from "../../../../core/internal/request-values.js";
import { patternNames, scriptNodesOfType } from "../../../../core/internal/script-index.js";
import { importedName } from "./module-scope-state.js";
import { AnyNode, createRule, nearestFunctionOrProgram, report } from "./shared.js";

const ROUTE_INPUTS = new Set(["params", "query", "fullPath", "hash"]);
const DATA_COMPOSABLES = new Set(["useFetch", "useLazyFetch", "useAsyncData", "useLazyAsyncData"]);
const VALUE_WRAPPERS = new Set(["computed", "ref", "shallowRef", "toRef", "toValue", "unref"]);
const BLOCKED_LINK_RELS = new Set([
  "canonical",
  "modulepreload",
  "prerender",
  "preload",
  "prefetch",
  "dns-prefetch",
  "preconnect",
  "manifest",
  "pingback",
]);

export const preferUseHeadSafeForUntrustedValues = createRule({
  meta: {
    id: "nuxt/security/prefer-useheadsafe-for-untrusted-values",
    title: "Constrain untrusted head values",
    category: "security",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-head-safe#usage",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["useHead"] },
  },
  create(ctx) {
    return {
      CallExpression(node: AnyNode) {
        if (!ctx.helpers.isCall(node, "useHead")) return;
        const head = node.arguments?.[0];
        let blockedRel: string | undefined;
        someEntry(ctx, head, (value) =>
          someEntry(ctx, propertyValue(value, "link"), (link) => {
            const rel = staticRequestString(propertyValue(link, "rel"))?.toLowerCase();
            const blocked = rel
              ?.split(/[\t\n\f\r ]+/)
              .filter((token) => BLOCKED_LINK_RELS.has(token));
            if (!blocked?.length || !hasUntrustedValue(ctx, propertyValue(link, "href"), true))
              return false;
            blockedRel = blocked.includes("canonical") ? "canonical" : blocked[0];
            return blockedRel === "canonical";
          }),
        );
        if (!blockedRel && !hasUntrustedValue(ctx, head)) return;
        const suggestion =
          blockedRel === "canonical"
            ? "Validate the canonical as an HTTP(S) URL on the site's origin before passing it to useHead()."
            : blockedRel
              ? "Validate the link as an HTTP(S) URL on an allowed origin before passing it to useHead()."
              : "Validate the value before calling useHead(), or use useHeadSafe() for fields it supports.";
        report(
          ctx,
          node,
          "nuxt/security/prefer-useheadsafe-for-untrusted-values",
          "warn",
          "security",
          "A head value passed to useHead() comes from runtime input that may need validation.",
          suggestion,
        );
      },
    };
  },
});

function someEntry(
  ctx: RuleContext,
  input: AnyNode,
  matches: (node: AnyNode) => boolean,
  seen = new Set<AnyNode>(),
): boolean {
  const node = unwrapExpression(input);
  if (!node || seen.has(node)) return false;
  const visit = (value: AnyNode) => someEntry(ctx, value, matches, seen);
  const branches = returnedValues(node);
  if (branches) return branches.some(visit);
  if (node.type === "CallExpression" && VALUE_WRAPPERS.has(frameworkName(ctx, node) ?? ""))
    return visit(node.arguments[0]);
  if (node.type === "ArrayExpression") return node.elements.some(visit);
  if (node.type === "Identifier") {
    const binding = resolveLexicalBinding(node);
    if (binding?.type !== "VariableDeclarator" || binding.id.type !== "Identifier") return false;
    seen.add(node);
    const found = visit(binding.init);
    seen.delete(node);
    return found;
  }
  return matches(node);
}

function hasUntrustedValue(ctx: RuleContext, input: AnyNode, allowParameters = false) {
  function trace(input: AnyNode, path: string[], seen: ReadonlySet<AnyNode>): boolean {
    const node = unwrapExpression(input);
    if (!node || seen.size >= 12) return false;
    const branches = returnedValues(node);
    if (branches) return branches.some((value) => trace(value, path, seen));
    switch (node.type) {
      case "Identifier": {
        const binding = resolveLexicalBinding(node);
        if (!binding || seen.has(binding)) return false;
        if (binding.type !== "VariableDeclarator") {
          const fn = nearestFunctionOrProgram(binding);
          return allowParameters && fn?.params?.includes(binding);
        }
        const keys = bindingPath(binding.id, node.name);
        return (
          keys !== undefined && trace(binding.init, [...keys, ...path], new Set([...seen, binding]))
        );
      }
      case "MemberExpression": {
        const member = staticMemberName(node);
        return trace(node.object, member === undefined ? path : [member, ...path], seen);
      }
      case "ObjectExpression":
        return path.length
          ? trace(propertyValue(node, path[0]), path.slice(1), seen)
          : node.properties.some((entry: AnyNode) =>
              trace(entry.value ?? entry.argument, [], seen),
            );
      case "ArrayExpression":
        return path.length
          ? trace(node.elements[Number(path[0])], path.slice(1), seen)
          : node.elements.some((value: AnyNode) => trace(value, [], seen));
      case "CallExpression": {
        const callee = unwrapExpression(node.callee);
        if (
          callee.type === "Identifier" &&
          callee.name === "encodeURIComponent" &&
          !ctx.helpers.hasLocalBinding(callee)
        )
          return false;
        const name = frameworkName(ctx, node);
        if (name === "useRoute") return ROUTE_INPUTS.has(path[0]);
        if (name && DATA_COMPOSABLES.has(name))
          return path.length === 0 || path[0] === "data" || path[0] === "error";
        if (name && VALUE_WRAPPERS.has(name))
          return trace(node.arguments[0], path[0] === "value" ? path.slice(1) : path, seen);
        if (name === "toRefs") return trace(node.arguments[0], path, seen);
        if (
          name === "$fetch" ||
          name === "useCookie" ||
          name === "useUserSession" ||
          name === "queryCollection" ||
          name === "queryContent"
        )
          return true;
        return (
          (callee.type === "MemberExpression" && trace(callee.object, [], seen)) ||
          node.arguments.some((value: AnyNode) => trace(value, [], seen))
        );
      }
      case "NewExpression":
        return node.arguments.some((value: AnyNode) => trace(value, [], seen));
      case "TemplateLiteral":
        return node.expressions.some((value: AnyNode) => trace(value, [], seen));
      case "BinaryExpression":
        return node.operator === "+" && (trace(node.left, [], seen) || trace(node.right, [], seen));
      default:
        return false;
    }
  }

  return trace(input, [], new Set());
}

function returnedValues(node: AnyNode): AnyNode[] | undefined {
  switch (node.type) {
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return node.body.type === "BlockStatement"
        ? scriptNodesOfType(node.body, "ReturnStatement")
            .filter((statement) => nearestFunctionOrProgram(statement) === node)
            .map((statement) => statement.argument)
        : [node.body];
    case "ConditionalExpression":
      return [node.consequent, node.alternate];
    case "LogicalExpression":
      return node.operator === "&&" ? [node.right] : [node.left, node.right];
    case "AwaitExpression":
    case "SpreadElement":
      return [node.argument];
    case "ChainExpression":
      return [node.expression];
  }
}

function frameworkName(ctx: RuleContext, call: AnyNode): string | null {
  return importedName(
    ctx,
    call.callee,
    (source) =>
      /^(?:vue|vue-router|nuxt|#app|@nuxt\/content|nuxt-auth-utils)(?:\/|$)/.test(source) ||
      /\/node_modules\/(?:nuxt|vue|@nuxt\/content|nuxt-auth-utils)\//.test(source),
  );
}

function bindingPath(pattern: AnyNode, name: string): string[] | undefined {
  if (pattern.type === "Identifier") return pattern.name === name ? [] : undefined;
  if (pattern.type === "AssignmentPattern") return bindingPath(pattern.left, name);
  if (pattern.type === "ObjectPattern") {
    const entry = pattern.properties.find(
      (property: AnyNode) =>
        property.type === "Property" && patternNames(property.value).includes(name),
    );
    const key = propertyName(entry);
    const rest = entry && bindingPath(entry.value, name);
    if (key !== undefined && rest) return [key, ...rest];
  }
}

function propertyValue(object: AnyNode, name: string): AnyNode {
  if (object?.type === "ObjectExpression")
    return object.properties.findLast((entry: AnyNode) => propertyName(entry) === name)?.value;
}

function propertyName(property: AnyNode): string | undefined {
  if (property?.type !== "Property") return undefined;
  return !property.computed && property.key.type === "Identifier"
    ? property.key.name
    : staticRequestString(property.key);
}
