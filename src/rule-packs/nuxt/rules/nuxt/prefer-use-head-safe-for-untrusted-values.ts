import type { RuleContext } from "../../../../core/index.js";
import {
  resolveLexicalBinding,
  staticMemberName,
  staticRequestString,
  unwrapExpression,
} from "../../../../core/internal/request-values.js";
import { patternNames, scriptNodesOfType } from "../../../../core/internal/script-index.js";
import { createLocalEvidence } from "../../../typescript/rules/local-evidence.js";
import { importedName } from "./module-scope-state.js";
import { AnyNode, createRule, nearestFunctionOrProgram, report } from "./shared.js";

const ROUTE_INPUTS = new Set(["params", "query", "fullPath", "hash"]);
const DATA_COMPOSABLES = new Set([
  "useFetch",
  "useLazyFetch",
  "useAsyncData",
  "useLazyAsyncData",
  "useNuxtData",
]);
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
        let validateOnly = false;
        let runtimeHref = false;
        const checkLink: ValueVisitor = (link, path, depth) => {
          if (!link || (link.type === "Literal" && link.value == null)) return false;
          if (!path.length && link.type === "ArrayExpression")
            return link.elements.some((entry: AnyNode) =>
              someValue(ctx, entry, [], checkLink, depth),
            );

          validateOnly = true;
          if (path.length || link.type !== "ObjectExpression") return false;
          const blocked = new Set<string>();
          someValue(
            ctx,
            link,
            ["rel"],
            (value, remaining) => {
              if (remaining.length) return false;
              const rel = staticRequestString(value)?.toLowerCase();
              for (const token of rel?.split(/[\t\n\f\r ]+/) ?? []) {
                if (BLOCKED_LINK_RELS.has(token)) blocked.add(token);
              }
              return false;
            },
            depth,
          );
          if (!hasUntrustedValue(ctx, link, ["href"], { url: true, parameters: blocked.size > 0 }))
            return false;
          runtimeHref = true;
          blockedRel = blocked.has("canonical")
            ? "canonical"
            : (blockedRel ?? blocked.values().next().value);
          return blockedRel === "canonical";
        };
        someValue(ctx, head, ["link"], checkLink);
        if (!runtimeHref && !hasUntrustedHeadField(ctx, head)) return;
        const suggestion =
          blockedRel === "canonical"
            ? "Validate the canonical as an HTTP(S) URL on the site's origin before passing it to useHead()."
            : blockedRel
              ? "Validate the link as an HTTP(S) URL on an allowed origin before passing it to useHead()."
              : validateOnly
                ? "Validate the runtime value before passing it to useHead()."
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

type ValueVisitor = (node: AnyNode, remaining: string[], depth: number) => boolean;

function someValue(
  ctx: RuleContext,
  input: AnyNode,
  path: string[],
  visit: ValueVisitor,
  depth = 0,
  bindings: ReadonlySet<AnyNode> = new Set(),
): boolean {
  const node = unwrapExpression(input);
  if (!node || depth >= 24) return visit(node, path, depth);
  const project = (value: AnyNode, keys = path) =>
    someValue(ctx, value, keys, visit, depth + 1, bindings);
  const branches = returnedValues(node);
  if (branches)
    return branches.length ? branches.some((value) => project(value)) : project(undefined);
  if (node.type === "Identifier") {
    const binding = resolveLexicalBinding(node);
    const keys = binding?.type === "VariableDeclarator" && bindingPath(binding.id, node.name);
    if (keys && binding.init && !bindings.has(binding))
      return someValue(
        ctx,
        binding.init,
        [...keys, ...path],
        visit,
        depth + 1,
        new Set([...bindings, binding]),
      );
  }
  if (node.type === "MemberExpression") {
    const key = staticMemberName(node);
    return project(node.object, key === undefined ? path : [key, ...path]);
  }
  if (node.type === "CallExpression") {
    const name = frameworkName(ctx, node);
    const refPath = path[0] === "value" ? path.slice(1) : path;
    if (name === "toRef" && node.arguments.length >= 2) {
      const key = staticRequestString(node.arguments[1]);
      if (key !== undefined) return project(node.arguments[0], [key, ...refPath]);
    } else if (name && VALUE_WRAPPERS.has(name)) {
      return project(node.arguments[0], refPath);
    }
    if (name === "toRefs") {
      const keys = path[1] === "value" ? [path[0], ...path.slice(2)] : path;
      return project(node.arguments[0], keys);
    }
  }
  if (path.length && node.type === "ArrayExpression") {
    return project(node.elements[Number(path[0])], path.slice(1));
  }
  if (path.length && node.type === "ObjectExpression") {
    const [key, ...rest] = path;
    let nextDepth = depth + 1;
    for (let index = node.properties.length - 1; index >= 0; index--) {
      const entry = node.properties[index];
      if (propertyName(entry) === key)
        return someValue(ctx, entry.value, rest, visit, nextDepth, bindings);
      if (entry.type === "SpreadElement") {
        let mayBeMissing = false;
        const found = someValue(
          ctx,
          entry.argument,
          [key],
          (value, remaining, valueDepth) => {
            if (!value || remaining.length) mayBeMissing = true;
            return (
              !!value &&
              someValue(ctx, value, [...remaining, ...rest], visit, valueDepth + 1, bindings)
            );
          },
          nextDepth,
          bindings,
        );
        if (found || !mayBeMissing) return found;
        nextDepth++;
      }
    }
    return visit(undefined, rest, nextDepth);
  }
  return visit(node, path, depth);
}

// Unhead escapes title text and quoted attribute values, and useHeadSafe() passes both through.
const ESCAPED_HEAD_FIELDS = new Set(["title", "titleTemplate"]);
const HTTP_EQUIV_KEYS = new Set(["http-equiv", "httpEquiv"]);

function hasUntrustedHeadField(ctx: RuleContext, head: AnyNode): boolean {
  return someValue(ctx, head, [], (node, path) => {
    if (path.length || node?.type !== "ObjectExpression") return hasUntrustedValue(ctx, node, path);
    return node.properties.some((entry: AnyNode) => {
      if (entry.type === "SpreadElement") return hasUntrustedHeadField(ctx, entry.argument);
      const key = propertyName(entry);
      if (key && ESCAPED_HEAD_FIELDS.has(key)) return false;
      if (key === "meta") return hasUntrustedMeta(ctx, entry.value);
      return hasUntrustedValue(ctx, entry.value);
    });
  });
}

function hasUntrustedMeta(ctx: RuleContext, meta: AnyNode): boolean {
  const visitEntry: ValueVisitor = (entry, path) =>
    path.length || !isEscapedMetaEntry(entry) ? hasUntrustedValue(ctx, entry, path) : false;
  return someValue(ctx, meta, [], (node, path, depth) =>
    !path.length && node?.type === "ArrayExpression"
      ? node.elements.some((entry: AnyNode) => someValue(ctx, entry, [], visitEntry, depth))
      : hasUntrustedValue(ctx, node, path),
  );
}

function isEscapedMetaEntry(entry: AnyNode): boolean {
  return (
    entry?.type === "ObjectExpression" &&
    entry.properties.every((property: AnyNode) => {
      const key = propertyName(property);
      return key !== undefined && !HTTP_EQUIV_KEYS.has(key);
    })
  );
}

function hasUntrustedValue(
  ctx: RuleContext,
  input: AnyNode,
  path: string[] = [],
  options: { url?: boolean; parameters?: boolean } = {},
) {
  const visit: ValueVisitor = (node, path, depth) => {
    if (!node || depth >= 24) return false;
    const trace = (value: AnyNode) => someValue(ctx, value, [], visit, depth + 1);
    switch (node.type) {
      case "Identifier": {
        const binding = resolveLexicalBinding(node);
        return (
          !!options.parameters &&
          !!binding &&
          nearestFunctionOrProgram(binding)?.params?.includes(binding)
        );
      }
      case "ObjectExpression":
        return node.properties.some((entry: AnyNode) => trace(entry.value ?? entry.argument));
      case "ArrayExpression":
        return node.elements.some(trace);
      case "CallExpression": {
        const callee = unwrapExpression(node.callee);
        if (
          callee.type === "Identifier" &&
          callee.name === "encodeURIComponent" &&
          !ctx.helpers.hasLocalBinding(callee)
        )
          return false;
        const name = frameworkName(ctx, node);
        if (name === "useRoute")
          return ROUTE_INPUTS.has(path[0]) || (!!options.url && path[0] === "path");
        if (name && DATA_COMPOSABLES.has(name))
          return path.length === 0 || path[0] === "data" || path[0] === "error";
        if (
          name === "$fetch" ||
          name === "useCookie" ||
          name === "useUserSession" ||
          name === "queryCollection" ||
          name === "queryContent"
        )
          return true;
        if (hasFixedReturns(callee)) return false;
        return (
          (callee.type === "MemberExpression" && trace(callee.object)) || node.arguments.some(trace)
        );
      }
      case "NewExpression":
        return node.arguments.some(trace);
      case "TemplateLiteral":
        return node.expressions.some(trace);
      case "BinaryExpression":
        return node.operator === "+" && (trace(node.left) || trace(node.right));
      default:
        return false;
    }
  };

  return someValue(ctx, input, path, visit);
}

const localEvidence = new WeakMap<object, ReturnType<typeof createLocalEvidence>>();

function hasFixedReturns(callee: AnyNode): boolean {
  let fn = callee;
  if (callee?.type === "Identifier") {
    const binding = resolveLexicalBinding(callee);
    fn = binding?.type === "VariableDeclarator" ? unwrapExpression(binding.init) : binding;
    if (!fn || !binding.id || binding.id.type !== "Identifier") return false;
    let root = callee;
    while (root.__doctorParent) root = root.__doctorParent;
    let evidence = localEvidence.get(root);
    if (!evidence) {
      evidence = createLocalEvidence(root);
      localEvidence.set(root, evidence);
    }
    if (
      evidence.binding(callee)?.node !== binding.id ||
      evidence.references(binding.id).some(evidence.written)
    )
      return false;
  }
  if (
    !fn ||
    fn.generator ||
    !["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(fn.type)
  )
    return false;
  return returnedValues(fn)?.every(isFixedValue) ?? false;
}

function isFixedValue(input: AnyNode): boolean {
  const node = unwrapExpression(input);
  if (!node || node.type === "Literal" || staticRequestString(node) !== undefined) return true;
  if (node.type === "ObjectExpression")
    return node.properties.every(
      (entry: AnyNode) => propertyName(entry) !== undefined && isFixedValue(entry.value),
    );
  if (node.type === "ArrayExpression") return node.elements.every(isFixedValue);
  if (node.type === "ConditionalExpression")
    return isFixedValue(node.consequent) && isFixedValue(node.alternate);
  return false;
}

function returnedValues(node: AnyNode): AnyNode[] | undefined {
  switch (node.type) {
    case "ArrowFunctionExpression":
    case "FunctionExpression":
    case "FunctionDeclaration":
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
  const callee = unwrapExpression(call.callee);
  if (importedName(ctx, callee, (source) => source === "#build/fetch") === "$fetch")
    return "$fetch";
  return importedName(
    ctx,
    callee,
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

function propertyName(property: AnyNode): string | undefined {
  if (property?.type !== "Property") return undefined;
  return !property.computed && property.key.type === "Identifier"
    ? property.key.name
    : staticRequestString(property.key);
}
