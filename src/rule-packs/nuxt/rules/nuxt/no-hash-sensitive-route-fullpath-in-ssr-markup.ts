import type {
  ScriptAstNode,
  TemplateDirectiveNode,
  TemplateExpressionNode,
} from "../../../../core/index.js";
import {
  FUNCTION_TYPES,
  holdsRequestValue,
  resolveLexicalBinding,
  staticMemberName,
  unwrapExpression,
  type RequestValueSources,
} from "../../../../core/internal/request-values.js";
import { findStatementBinding, scriptNodesOfType } from "../../../../core/internal/script-index.js";
import {
  TemplateNodeType,
  templateDirectiveBindings,
  templateExpressionReferences,
} from "../../../../core/rule-authoring.js";
import {
  createRule,
  isClientOnlyPath,
  isNuxtRuntimeFile,
  nearestFunctionOrProgram,
  report,
  type AnyNode,
} from "./shared.js";

const RULE_ID = "nuxt/routing/no-hash-sensitive-route-fullpath-in-ssr-markup";
const NO_LOCALS: ReadonlySet<string> = new Set();
const RENDERED_DIRECTIVES = new Set([
  "bind",
  "for",
  "html",
  "if",
  "else-if",
  "model",
  "show",
  "text",
]);

export const noHashSensitiveRouteFullpathInSsrMarkup = createRule({
  meta: {
    id: RULE_ID,
    title: "Avoid route.fullPath in SSR markup",
    category: "routing",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/api/composables/use-route#hydration-issues-with-routefullpath",
    requires: { template: true, nuxt: true },
    prefilter: { names: ["fullPath"] },
  },
  create(ctx) {
    if (!isNuxtRuntimeFile(ctx) || isClientOnlyPath(ctx.file.relativePath)) return;
    let script: ScriptAstNode | undefined;
    const scopes: ReadonlySet<string>[] = [];
    const check = (
      expression: TemplateExpressionNode | undefined,
      locals: ReadonlySet<string>,
      pageKey = false,
    ) => {
      if (!expression) return;
      const ast = ctx.helpers.parseTemplateExpression(expression);
      if (!ast || !usesFullPath(ast, script, locals, pageKey)) return;
      report(
        ctx,
        expression,
        RULE_ID,
        "warn",
        "routing",
        "route.fullPath can include URL fragments that are unavailable during SSR and can cause hydration drift.",
        "Use path, params, or query values that are available on both server and client.",
      );
    };
    return {
      Program(program) {
        script = program;
      },
      template: {
        element(node) {
          const outer = scopes.at(-1) ?? NO_LOCALS;
          const directives = node.props.filter((prop) => prop.type === TemplateNodeType.DIRECTIVE);
          const bindings = directives.flatMap(templateDirectiveBindings);
          const locals = bindings.length ? new Set([...outer, ...bindings]) : outer;
          for (const directive of directives) {
            if (!RENDERED_DIRECTIVES.has(directive.name) || isEventProp(directive)) continue;
            const pageKey =
              (node.tag === "NuxtPage" || node.tag === "nuxt-page") &&
              directive.name === "bind" &&
              directive.arg?.isStatic &&
              ["page-key", "pageKey"].includes(directive.arg.content);
            const expression =
              directive.name === "for" ? directive.forParseResult?.source : directive.exp;
            const beforeBindings = ["for", "if", "else-if"].includes(directive.name);
            check(expression, beforeBindings ? outer : locals, pageKey);
            if (directive.name === "bind" && !directive.arg?.isStatic) check(directive.arg, locals);
          }
          scopes.push(locals);
        },
        "element:exit"() {
          scopes.pop();
        },
        interpolation(node) {
          check(node.content, scopes.at(-1) ?? NO_LOCALS);
        },
      },
    };
  },
});

function isEventProp(directive: TemplateDirectiveNode) {
  return (
    directive.name === "bind" && directive.arg?.isStatic && /^on[^a-z]/.test(directive.arg.content)
  );
}

function usesFullPath(
  expression: ScriptAstNode,
  script: ScriptAstNode | undefined,
  locals: ReadonlySet<string>,
  pageKey: boolean,
): boolean {
  const references = new Set(
    templateExpressionReferences(expression)
      .filter(({ mode }) => mode !== "w")
      .map(({ id }) => id),
  );
  const pageKeyCallback =
    pageKey &&
    (expression.type === "ArrowFunctionExpression" || expression.type === "FunctionExpression");
  const routeParameter = pageKeyCallback ? expression.params[0] : null;
  const isTemplateLocal = (node: AnyNode) => references.has(node) && locals.has(node.name);
  const templateBinding = (node: AnyNode) =>
    references.has(node) && !isTemplateLocal(node) && script
      ? findStatementBinding(script, node.name)
      : null;
  const bindingOf = (node: AnyNode) => templateBinding(node) ?? resolveLexicalBinding(node);
  const isCallTo = (node: AnyNode, name: string, acceptsSource: (source: string) => boolean) => {
    if (node?.type !== "CallExpression" || node.callee?.type !== "Identifier") return false;
    const binding = bindingOf(node.callee);
    if (!binding) return node.callee.name === name && !isTemplateLocal(node.callee);
    return (
      binding.type === "ImportSpecifier" &&
      binding.imported?.name === name &&
      acceptsSource(binding.__doctorParent?.source?.value)
    );
  };

  const activeGetters = new Set<AnyNode>();
  const sources: RequestValueSources = {
    maxDepth: 8,
    programBinding: findStatementBinding,
    isSource(node) {
      if (staticMemberName(node) === "fullPath") {
        const object = unwrapExpression(node.object);
        if (isCallTo(object, "useRoute", isRouterSource)) return true;
        if (object?.type !== "Identifier") return false;
        const binding = bindingOf(object);
        if (binding)
          return binding === routeParameter || isCallTo(binding.init, "useRoute", isRouterSource);
        return (
          references.has(object) &&
          !isTemplateLocal(object) &&
          ["$route", "route"].includes(object.name)
        );
      }
      const binding = templateBinding(node);
      if (binding?.init) {
        let parent = node.__doctorParent;
        while (parent && unwrapExpression(parent) === node) parent = parent.__doctorParent;
        if (parent?.type === "MemberExpression" && unwrapExpression(parent.object) === node)
          return false;
        return holdsRequestValue(binding.init, sources);
      }
      if (
        !isCallTo(node, "computed", (source) => source === "vue" || source === "#imports") ||
        activeGetters.has(node)
      )
        return false;
      activeGetters.add(node);
      const result = readsCallbackResult(node.arguments[0], sources);
      activeGetters.delete(node);
      return result;
    },
  };
  return pageKeyCallback
    ? readsCallbackResult(expression, sources)
    : holdsRequestValue(expression, sources);
}

function readsCallbackResult(callback: AnyNode, sources: RequestValueSources) {
  if (!FUNCTION_TYPES.has(callback?.type)) return false;
  const body = callback.body;
  if (body.type !== "BlockStatement") return holdsRequestValue(body, sources);
  return scriptNodesOfType(body, "ReturnStatement").some(
    (node) =>
      nearestFunctionOrProgram(node) === callback && holdsRequestValue(node.argument, sources),
  );
}

function isRouterSource(source: string) {
  return ["#app", "#imports", "#app/composables/router", "nuxt/app", "vue-router"].includes(source);
}
