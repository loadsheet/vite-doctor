import type { BindingProperty, ObjectProperty } from "oxc-parser";
import type { RuleContext } from "../../../../core/index.js";
import {
  resolveLexicalBinding,
  staticMemberName,
  staticRequestString,
} from "../../../../core/internal/request-values.js";
import { rootOf } from "../../../../core/internal/request-values-bindings.js";
import { scriptNodesOfType } from "../../../../core/internal/script-index.js";
import { createLocalEvidence } from "../../../typescript/rules/local-evidence.js";
import { importedName } from "./module-scope-state.js";
import { createRule, nearestFunctionOrProgram, report } from "./shared.js";
import {
  isFunctionNode,
  patternNames,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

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
      CallExpression(node) {
        if (!ctx.helpers.isCall(node, "useHead")) return;
        const head = node.arguments.at(0);
        // The link visitors below set these while someValue walks the head.
        const links: { blockedRel?: string; validateOnly: boolean; runtimeHref: boolean } = {
          validateOnly: false,
          runtimeHref: false,
        };
        const checkHeadLinks: ValueVisitor = (entry, headPath, headDepth, headBindings) => {
          const checkLink: ValueVisitor = (link, path, depth, bindings) => {
            if (!link || (link.type === "Literal" && link.value == null)) return false;
            if (!path.length && link.type === "ArrayExpression")
              return link.elements.some((entry) =>
                someValue(ctx, entry, [], checkLink, depth + 1, bindings),
              );

            links.validateOnly = true;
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
              depth + 1,
              bindings,
            );
            const urlOptions = { url: true, parameters: blocked.size > 0 };
            if (
              !hasUntrustedValue(ctx, link, ["href"], urlOptions, depth + 1, bindings) &&
              !(
                referencesPageTitle(ctx, link, "href", depth + 1, bindings) &&
                someValue(
                  ctx,
                  link,
                  ["processTemplateParams"],
                  (value, path) =>
                    !!path.length || value?.type !== "Literal" || value.value !== false,
                  depth + 1,
                  bindings,
                ) &&
                hasRuntimePageTitle(ctx, entry, headPath, headDepth, headBindings, urlOptions)
              )
            )
              return false;
            links.runtimeHref = true;
            links.blockedRel = blocked.has("canonical")
              ? "canonical"
              : (links.blockedRel ?? blocked.values().next().value);
            return links.blockedRel === "canonical";
          };
          return someValue(
            ctx,
            entry,
            [...headPath, "link"],
            checkLink,
            headDepth + 1,
            headBindings,
          );
        };
        someValue(ctx, head, [], checkHeadLinks);
        if (
          !links.runtimeHref &&
          !hasUntrustedHeadField(ctx, head) &&
          !hasInlineTitleTemplate(ctx, head)
        )
          return;
        const suggestion =
          links.blockedRel === "canonical"
            ? "Validate the canonical as an HTTP(S) URL on the site's origin before passing it to useHead()."
            : links.blockedRel
              ? "Validate the link as an HTTP(S) URL on an allowed origin before passing it to useHead()."
              : links.validateOnly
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

type BindingProjections = ReadonlyArray<readonly [binding: Node, path: string[]]>;

type ValueVisitor = (
  node: Node | undefined,
  remaining: string[],
  depth: number,
  bindings: BindingProjections,
) => boolean;

function someValue(
  ctx: RuleContext,
  input: Node | null | undefined,
  path: string[],
  visit: ValueVisitor,
  depth = 0,
  bindings: BindingProjections = [],
): boolean {
  const node = unwrapExpression(input, TYPE_AND_PARENS);
  if (!node || depth >= 24) return visit(undefined, path, depth, bindings);
  const project = (value: Node | null | undefined, keys = path) =>
    someValue(ctx, value, keys, visit, depth + 1, bindings);
  const branches = returnedValues(node);
  if (branches)
    return branches.length ? branches.some((value) => project(value)) : project(undefined);
  if (node.type === "Identifier") {
    const binding = resolveLexicalBinding(node);
    const keys =
      binding?.type === "VariableDeclarator" ? bindingPath(binding.id, node.name) : undefined;
    if (binding?.type === "VariableDeclarator" && keys && binding.init) {
      const projection = [...keys, ...path];
      const seen = bindings.some(
        ([visited, keys]) =>
          visited === binding &&
          keys.length === projection.length &&
          keys.every((key, index) => key === projection[index]),
      );
      if (!seen)
        return someValue(ctx, binding.init, projection, visit, depth + 1, [
          ...bindings,
          [binding, projection],
        ]);
    }
  }
  if (node.type === "MemberExpression") {
    const key = staticMemberName(node);
    return project(node.object, key === undefined ? path : [key, ...path]);
  }
  if (node.type === "CallExpression") {
    const name = frameworkName(ctx, node);
    const refPath = path[0] === "value" ? path.slice(1) : path;
    if (name === "toRef" && node.arguments.length >= 2) {
      const key = staticRequestString(node.arguments.at(1));
      if (key !== undefined) return project(node.arguments.at(0), [key, ...refPath]);
    } else if (name && VALUE_WRAPPERS.has(name)) {
      return project(node.arguments.at(0), refPath);
    }
    if (name === "toRefs") {
      const keys = path[1] === "value" ? [path[0], ...path.slice(2)] : path;
      return project(node.arguments.at(0), keys);
    }
  }
  if (path.length && node.type === "ArrayExpression") {
    return project(node.elements[Number(path[0])], path.slice(1));
  }
  if (path.length && node.type === "ObjectExpression") {
    const [key, ...rest] = path;
    let nextDepth = depth + 1;
    for (const entry of node.properties.toReversed()) {
      if (entry.type === "Property" && propertyName(entry) === key)
        return someValue(ctx, entry.value, rest, visit, nextDepth, bindings);
      if (entry.type === "SpreadElement") {
        let missing = 0;
        const found = someValue(
          ctx,
          entry.argument,
          [key],
          (value, remaining, valueDepth, valueBindings) => {
            if (!value || remaining.length) missing++;
            return (
              !!value &&
              someValue(ctx, value, [...remaining, ...rest], visit, valueDepth + 1, valueBindings)
            );
          },
          nextDepth,
          bindings,
        );
        if (found || !missing) return found;
        nextDepth++;
      }
    }
    return visit(undefined, rest, nextDepth, bindings);
  }
  return visit(node, path, depth, bindings);
}

function referencesPageTitle(
  ctx: RuleContext,
  tag: Node,
  field: string,
  depth: number,
  bindings: BindingProjections,
): boolean {
  return someValue(
    ctx,
    tag,
    [field],
    (value, path) => {
      const tokens = !path.length && staticRequestString(value)?.match(/%\w+(?:\.\w+)?/g);
      return !!tokens && (tokens.includes("%pageTitle") || tokens.includes("%s"));
    },
    depth,
    bindings,
  );
}

function hasRuntimePageTitle(
  ctx: RuleContext,
  head: Node | undefined,
  path: string[],
  depth: number,
  bindings: BindingProjections,
  options: UntrustedOptions = {},
): boolean {
  return (
    hasUntrustedValue(ctx, head, [...path, "title"], options, depth + 1, bindings) &&
    someValue(
      ctx,
      head,
      [...path, "templateParams", "pageTitle"],
      (value, remaining) => !!remaining.length || value?.type !== "Literal" || !value.value,
      depth + 1,
      bindings,
    )
  );
}

function hasInlineTitleTemplate(ctx: RuleContext, head: Node | undefined): boolean {
  const visitTag: ValueVisitor = (tag, path, depth, bindings) =>
    !path.length &&
    tag?.type === "ObjectExpression" &&
    someValue(
      ctx,
      tag,
      ["processTemplateParams"],
      (value, remaining) => !remaining.length && value?.type === "Literal" && value.value === true,
      depth + 1,
      bindings,
    ) &&
    ["innerHTML", "textContent"].some((field) =>
      referencesPageTitle(ctx, tag, field, depth + 1, bindings),
    );
  const visitArray = arrayVisitor(ctx, visitTag);
  return someValue(
    ctx,
    head,
    [],
    (entry, path, depth, bindings) =>
      ["script", "style"].some((field) =>
        someValue(ctx, entry, [...path, field], visitArray, depth + 1, bindings),
      ) && hasRuntimePageTitle(ctx, entry, path, depth, bindings),
  );
}

const ESCAPED_HEAD_FIELDS = new Set(["title", "titleTemplate"]);
const ESCAPED_META_FIELDS = new Set(["name", "property", "charset", "content", "media"]);
const META_TAG_CONTROLS = new Set([
  "key",
  "tagPriority",
  "tagPosition",
  "tagDuplicateStrategy",
  "processTemplateParams",
]);

function hasUntrustedHeadField(ctx: RuleContext, head: Node | undefined): boolean {
  const visit: ValueVisitor = (node, path, depth, bindings) => {
    if (path.length || node?.type !== "ObjectExpression")
      return hasUntrustedValue(ctx, node, path, {}, depth + 1, bindings);
    return node.properties.some((entry) => {
      if (entry.type === "SpreadElement")
        return someValue(ctx, entry.argument, [], visit, depth + 1, bindings);
      const key = propertyName(entry);
      if (key && ESCAPED_HEAD_FIELDS.has(key)) return false;
      if (key === "meta")
        return someValue(ctx, entry.value, [], metaVisitor(ctx), depth + 1, bindings);
      return hasUntrustedValue(ctx, entry.value, [], {}, depth + 1, bindings);
    });
  };
  return someValue(ctx, head, [], visit);
}

function metaVisitor(ctx: RuleContext): ValueVisitor {
  const trace: ValueVisitor = (entry, path, depth, bindings) =>
    hasUntrustedValue(ctx, entry, path, {}, depth + 1, bindings);
  return (node, path, depth, bindings) => {
    const directives: { key: string; identity: string | undefined }[] = [];
    arrayVisitor(ctx, (entry, path) => {
      if (!path.length && entry?.type === "ObjectExpression") {
        const key = staticRequestString(tagProperty(entry, "key"));
        if (key && tagProperty(entry, "http-equiv"))
          directives.push({ key, identity: metaIdentity(entry) });
      }
      return false;
    })(node, path, depth, bindings);

    return arrayVisitor(
      ctx,
      (entry, path, depth, bindings) => {
        if (!path.length && isEscapedMetaEntry(entry)) {
          const strategy = staticRequestString(tagProperty(entry, "tagDuplicateStrategy"));
          const key = staticRequestString(tagProperty(entry, "key"));
          const identity = metaIdentity(entry);
          const canMerge =
            strategy === "merge" ||
            (!strategy &&
              key &&
              directives.some(
                (directive) =>
                  directive.key === key &&
                  (directive.identity === undefined ||
                    identity === undefined ||
                    directive.identity === identity),
              ));
          if (!canMerge) return false;
        }
        return trace(entry, path, depth, bindings);
      },
      trace,
    )(node, path, depth, bindings);
  };
}

function arrayVisitor(
  ctx: RuleContext,
  visitEntry: ValueVisitor,
  visitOpaque: ValueVisitor = () => false,
): ValueVisitor {
  const visitArray: ValueVisitor = (node, path, depth, bindings) =>
    !path.length && node?.type === "ArrayExpression"
      ? node.elements.some((entry) =>
          someValue(
            ctx,
            entry,
            [],
            entry?.type === "SpreadElement" ? visitArray : visitEntry,
            depth + 1,
            bindings,
          ),
        )
      : visitOpaque(node, path, depth, bindings);
  return visitArray;
}

function tagProperty(entry: NodeOf<"ObjectExpression">, name: string): Node | undefined {
  return entry.properties.findLast((property): property is ObjectProperty => {
    if (property.type !== "Property") return false;
    const key = propertyName(property);
    return name === "http-equiv"
      ? key?.toLowerCase() === "http-equiv" || key === "httpEquiv"
      : key === name;
  })?.value;
}

function metaIdentity(entry: NodeOf<"ObjectExpression">): string | undefined {
  return staticRequestString(
    tagProperty(entry, "name") ??
      tagProperty(entry, "property") ??
      tagProperty(entry, "http-equiv"),
  );
}

function isEscapedMetaEntry(entry: Node | undefined): entry is NodeOf<"ObjectExpression"> {
  return (
    entry?.type === "ObjectExpression" &&
    entry.properties.every((property) => {
      if (property.type !== "Property") return false;
      const key = propertyName(property);
      if (key === undefined) return false;
      if (ESCAPED_META_FIELDS.has(key.toLowerCase())) return true;
      const value = unwrapExpression(property.value, TYPE_AND_PARENS);
      return (
        META_TAG_CONTROLS.has(key) &&
        property.kind === "init" &&
        (value.type === "Literal" || staticRequestString(value) !== undefined)
      );
    })
  );
}

interface UntrustedOptions {
  url?: boolean;
  parameters?: boolean;
}

function hasUntrustedValue(
  ctx: RuleContext,
  input: Node | null | undefined,
  path: string[] = [],
  options: UntrustedOptions = {},
  depth = 0,
  bindings: BindingProjections = [],
) {
  const visit: ValueVisitor = (node, path, depth, bindings) => {
    if (!node) return false;
    const trace = (value: Node | null | undefined) =>
      someValue(ctx, value, [], visit, depth + 1, bindings);
    switch (node.type) {
      case "Identifier": {
        const binding = resolveLexicalBinding(node);
        const scope = binding && nearestFunctionOrProgram(binding);
        return (
          !!options.parameters &&
          isFunctionNode(scope) &&
          scope.params.some((param) => param === binding)
        );
      }
      case "ObjectExpression":
        return node.properties.some((entry) =>
          trace(entry.type === "SpreadElement" ? entry.argument : entry.value),
        );
      case "ArrayExpression":
        return node.elements.some(trace);
      case "CallExpression": {
        const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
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

  return someValue(ctx, input, path, visit, depth, bindings);
}

const localEvidence = new WeakMap<object, ReturnType<typeof createLocalEvidence>>();

function hasFixedReturns(callee: Node): boolean {
  let fn: Node | null | undefined = callee;
  if (callee.type === "Identifier") {
    const binding = resolveLexicalBinding(callee);
    fn =
      binding?.type === "VariableDeclarator"
        ? unwrapExpression(binding.init, TYPE_AND_PARENS)
        : binding;
    const id = binding && "id" in binding ? binding.id : undefined;
    if (!fn || id?.type !== "Identifier") return false;
    const root = rootOf(callee);
    let evidence = localEvidence.get(root);
    if (!evidence) {
      evidence = createLocalEvidence(root);
      localEvidence.set(root, evidence);
    }
    if (evidence.binding(callee)?.node !== id || evidence.references(id).some(evidence.written))
      return false;
  }
  if (!isFunctionNode(fn) || fn.generator) return false;
  return returnedValues(fn)?.every(isFixedValue) ?? false;
}

function isFixedValue(input: Node | null | undefined): boolean {
  const node = unwrapExpression(input, TYPE_AND_PARENS);
  if (!node || node.type === "Literal" || staticRequestString(node) !== undefined) return true;
  if (node.type === "ObjectExpression")
    return node.properties.every(
      (entry) =>
        entry.type === "Property" && propertyName(entry) !== undefined && isFixedValue(entry.value),
    );
  if (node.type === "ArrayExpression") return node.elements.every(isFixedValue);
  if (node.type === "ConditionalExpression")
    return isFixedValue(node.consequent) && isFixedValue(node.alternate);
  return false;
}

function returnedValues(node: Node): (Node | null | undefined)[] | undefined {
  switch (node.type) {
    case "ArrowFunctionExpression":
    case "FunctionExpression":
    case "FunctionDeclaration":
      return node.body?.type === "BlockStatement"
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

function frameworkName(ctx: RuleContext, call: NodeOf<"CallExpression">): string | null {
  const callee = unwrapExpression(call.callee, TYPE_AND_PARENS);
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

function bindingPath(pattern: Node, name: string): string[] | undefined {
  if (pattern.type === "Identifier") return pattern.name === name ? [] : undefined;
  if (pattern.type === "AssignmentPattern") return bindingPath(pattern.left, name);
  if (pattern.type === "ObjectPattern") {
    const entry = pattern.properties.find(
      (property): property is BindingProperty =>
        property.type === "Property" && patternNames(property.value).includes(name),
    );
    const key = propertyName(entry);
    const rest = entry && bindingPath(entry.value, name);
    if (key !== undefined && rest) return [key, ...rest];
  }
}

function propertyName(property: Node | undefined): string | undefined {
  if (property?.type !== "Property") return undefined;
  return !property.computed && property.key.type === "Identifier"
    ? property.key.name
    : staticRequestString(property.key);
}
