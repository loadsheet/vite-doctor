import type {
  ScriptAstNode,
  TemplateDirectiveNode,
  TemplateElementNode,
  TemplateExpressionNode,
} from "../../../../core/index.js";
import {
  holdsRequestValue,
  resolveLexicalBinding,
  staticMemberName,
  type RequestValueSources,
} from "../../../../core/internal/request-values.js";
import { findStatementBinding, scriptNodesOfType } from "../../../../core/internal/script-index.js";
import {
  TemplateNodeType,
  templateDirectiveBindings,
  templateExpressionReferences,
} from "../../../../core/rule-authoring.js";
import { CLIENT_ONLY_TAGS } from "./execution-evidence.js";
import {
  createRule,
  isClientOnlyPath,
  isNuxtRuntimeFile,
  nearestFunctionOrProgram,
  report,
  rendersOnServer,
} from "./shared.js";
import {
  isFunctionNode,
  parentOf,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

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
const DYNAMIC_ARGUMENT_DIRECTIVES = new Set(["bind", "model", "on", "slot"]);
const CONDITIONAL_SLOT_DIRECTIVES = new Set(["if", "else-if", "else", "for"]);

interface TemplateScope {
  locals: ReadonlySet<string>;
  rendered: boolean;
  serverSlots?: ReadonlySet<TemplateElementNode>;
}

function getPossibleServerSlots(element: TemplateElementNode): ReadonlySet<TemplateElementNode> {
  const slots = new Set<TemplateElementNode>();
  const placeholders = new Set<TemplateElementNode>();
  let hasUnconditionalFallback = false;
  for (const child of element.children) {
    if (child.type !== TemplateNodeType.ELEMENT || child.tag !== "template") continue;
    const slot = child.props.find(
      (prop) => prop.type === TemplateNodeType.DIRECTIVE && prop.name === "slot",
    );
    const arg = slot?.type === TemplateNodeType.DIRECTIVE ? slot.arg : undefined;
    if (!arg) continue;
    if (!arg.isStatic || arg.content === "fallback") {
      slots.add(child);
      if (
        arg.isStatic &&
        !child.props.some(
          (prop) =>
            prop.type === TemplateNodeType.DIRECTIVE && CONDITIONAL_SLOT_DIRECTIVES.has(prop.name),
        )
      )
        hasUnconditionalFallback = true;
    } else if (arg.content === "placeholder") placeholders.add(child);
  }
  if (!hasUnconditionalFallback) for (const slot of placeholders) slots.add(slot);
  return slots;
}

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
    if (!isNuxtRuntimeFile(ctx) || isClientOnlyPath(ctx.file.relativePath) || !rendersOnServer(ctx))
      return;
    let script: ScriptAstNode | undefined;
    const scopes: TemplateScope[] = [];
    const check = (
      expression: TemplateExpressionNode | undefined,
      locals: ReadonlySet<string>,
      pageKey = false,
      handlerLookup = false,
    ) => {
      if (!expression) return;
      const ast = ctx.helpers.parseTemplateExpression(expression);
      if (!ast || (handlerLookup && !isHandlerLookup(ast))) return;
      if (!usesFullPath(ast, script, locals, pageKey)) return;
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
          const parent = scopes.at(-1);
          if (
            parent &&
            (!parent.rendered || (parent.serverSlots && !parent.serverSlots.has(node)))
          ) {
            scopes.push({ rendered: false, locals: parent.locals });
            return;
          }
          const outer = parent?.locals ?? NO_LOCALS;
          const directives = node.props.filter((prop) => prop.type === TemplateNodeType.DIRECTIVE);
          const loopBindings = directives
            .filter((dir) => dir.name === "for")
            .flatMap(templateDirectiveBindings);
          const slotBindings = directives
            .filter((dir) => dir.name === "slot")
            .flatMap(templateDirectiveBindings);
          const locals = loopBindings.length ? new Set([...outer, ...loopBindings]) : outer;
          const component = node.tagType === 1;
          for (const directive of directives) {
            if (!component && directive.name === "on") continue;
            if (
              directive.arg &&
              !directive.arg.isStatic &&
              DYNAMIC_ARGUMENT_DIRECTIVES.has(directive.name)
            )
              check(directive.arg, locals);
            if (directive.name === "on") {
              check(directive.exp, locals, false, !!directive.arg);
              continue;
            }
            if (!RENDERED_DIRECTIVES.has(directive.name) || (!component && isEventProp(directive)))
              continue;
            const pageKey =
              (node.tag === "NuxtPage" || node.tag === "nuxt-page") &&
              directive.name === "bind" &&
              directive.arg?.isStatic &&
              ["page-key", "pageKey"].includes(directive.arg.content);
            const expression =
              directive.name === "for" ? directive.forParseResult?.source : directive.exp;
            const beforeBindings = ["for", "if", "else-if"].includes(directive.name);
            check(expression, beforeBindings ? outer : locals, pageKey);
          }
          scopes.push({
            rendered: true,
            locals: slotBindings.length ? new Set([...locals, ...slotBindings]) : locals,
            serverSlots: CLIENT_ONLY_TAGS.has(node.tag) ? getPossibleServerSlots(node) : undefined,
          });
        },
        "element:exit"() {
          scopes.pop();
        },
        interpolation(node) {
          const parent = scopes.at(-1);
          if (!parent || (parent.rendered && !parent.serverSlots))
            check(node.content, parent?.locals ?? NO_LOCALS);
        },
      },
    };
  },
});

function isHandlerLookup(expression: ScriptAstNode) {
  let node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (node.type === "ChainExpression") node = unwrapExpression(node.expression, TYPE_AND_PARENS);
  return node.type === "MemberExpression" || node.type === "Identifier";
}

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
  const references: ReadonlySet<Node> = new Set(
    templateExpressionReferences(expression)
      .filter(({ mode }) => mode !== "w")
      .map(({ id }) => id),
  );
  const pageKeyCallback =
    pageKey &&
    (expression.type === "ArrowFunctionExpression" || expression.type === "FunctionExpression");
  const routeParameter = pageKeyCallback ? expression.params[0] : null;
  const isTemplateLocal = (node: NodeOf<"Identifier">) =>
    references.has(node) && locals.has(node.name);
  const templateBinding = (node: Node) =>
    node.type === "Identifier" && references.has(node) && !isTemplateLocal(node) && script
      ? findStatementBinding(script, node.name)
      : null;
  const bindingOf = (node: Node) => templateBinding(node) ?? resolveLexicalBinding(node);
  const isCallTo = (
    node: Node | null | undefined,
    name: string,
    acceptsSource: (source: string) => boolean,
  ) => {
    if (node?.type !== "CallExpression" || node.callee.type !== "Identifier") return false;
    const binding = bindingOf(node.callee);
    if (!binding) return node.callee.name === name && !isTemplateLocal(node.callee);
    const declaration = parentOf(binding);
    return (
      binding.type === "ImportSpecifier" &&
      binding.imported.type === "Identifier" &&
      binding.imported.name === name &&
      declaration?.type === "ImportDeclaration" &&
      acceptsSource(declaration.source.value)
    );
  };

  const activeGetters = new Set<Node>();
  const sources: RequestValueSources = {
    maxDepth: 8,
    programBinding: findStatementBinding,
    isSkippedOperation(node) {
      return node.type === "Identifier" && isPatternDeclarator(bindingOf(node));
    },
    isSource(node) {
      if (node.type === "MemberExpression" && staticMemberName(node) === "fullPath") {
        const object = unwrapExpression(node.object, TYPE_AND_PARENS);
        if (isCallTo(object, "useRoute", isRouterSource)) return true;
        if (object.type !== "Identifier") return false;
        const binding = bindingOf(object);
        if (binding) {
          if (isPatternDeclarator(binding)) return false;
          return (
            binding === routeParameter ||
            (binding.type === "VariableDeclarator" &&
              isCallTo(binding.init, "useRoute", isRouterSource))
          );
        }
        return (
          references.has(object) &&
          !isTemplateLocal(object) &&
          ["$route", "route"].includes(object.name)
        );
      }
      const binding = templateBinding(node);
      if (binding?.type === "VariableDeclarator" && binding.init) {
        let parent = parentOf(node);
        while (parent && unwrapExpression(parent, TYPE_AND_PARENS) === node)
          parent = parentOf(parent);
        if (
          parent?.type === "MemberExpression" &&
          unwrapExpression(parent.object, TYPE_AND_PARENS) === node
        )
          return false;
        return holdsRequestValue(binding.init, sources);
      }
      if (
        node.type !== "CallExpression" ||
        !isCallTo(node, "computed", (source) => source === "vue" || source === "#imports") ||
        activeGetters.has(node)
      )
        return false;
      activeGetters.add(node);
      const result = readsCallbackResult(node.arguments.at(0), sources);
      activeGetters.delete(node);
      return result;
    },
  };
  return pageKeyCallback
    ? readsCallbackResult(expression, sources)
    : holdsRequestValue(expression, sources);
}

function isPatternDeclarator(binding: Node | null) {
  return binding?.type === "VariableDeclarator" && binding.id.type !== "Identifier";
}

function readsCallbackResult(callback: Node | undefined, sources: RequestValueSources) {
  if (!isFunctionNode(callback)) return false;
  const body = callback.body;
  if (body?.type !== "BlockStatement") return holdsRequestValue(body, sources);
  const conditions = new Set<Node | null>();
  for (const node of scriptNodesOfType(body, "ReturnStatement")) {
    if (nearestFunctionOrProgram(node) !== callback) continue;
    if (holdsRequestValue(node.argument, sources)) return true;
    for (let parent = parentOf(node); parent && parent !== callback; parent = parentOf(parent)) {
      if (parent.type === "IfStatement") conditions.add(parent.test);
      if (parent.type === "SwitchStatement") {
        conditions.add(parent.discriminant);
        for (const branch of parent.cases) conditions.add(branch.test);
      }
    }
  }
  return [...conditions].some((condition) => holdsRequestValue(condition, sources));
}

function isRouterSource(source: string) {
  return ["#app", "#imports", "#app/composables/router", "nuxt/app", "vue-router"].includes(source);
}
