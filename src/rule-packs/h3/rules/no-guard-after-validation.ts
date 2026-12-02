import type { RuleContext } from "../../../core/index.js";
import { propertyKey, unwrap } from "./_migration-helpers.js";
import {
  type AnyNode,
  createRule,
  h3ExportName,
  isH3HandlerFile,
  isNitroServerFile,
  report,
  resolveVariable,
  sourceForNode,
} from "./shared.js";

const ruleId = "h3/security/no-guard-after-validation";

const builtInGuards = new Set([
  "requireAuth",
  "requireAuthorization",
  "requireUserSession",
  "requireMcpAdminToken",
  "authGuard",
  "protectRoute",
]);

// The parts each definer validates before it calls the handler. h3 2.0.8 reads the body lazily.
const h3EagerParts = new Set(["query", "headers"]);
const endpointEagerParts = new Set(["params", "query", "headers"]);
const endpointMethods = new Set([
  "get",
  "head",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "connect",
  "trace",
  "query",
]);

interface GuardOptions {
  guards?: unknown;
}

export const noGuardAfterValidation = createRule({
  meta: {
    id: ruleId,
    title: "Check access before H3 validates the request",
    description:
      "Flags a defineValidatedHandler or h3-route-tools defineEndpoint route that validates query, headers, or params and awaits an auth guard as the first statement of its handler, with no route middleware.",
    why: "H3 validates query and headers, and h3-route-tools also validates params, before it calls the handler. Validation can reject a guest's request (400 by default) and disclose schema details before the guard runs.",
    recommendedReplacement:
      "Run the guard in middleware before validation. For method-key endpoints, use the method's own middleware. Preserve the guard's arguments and await it in a block-bodied onRequest callback without returning the session: middleware: [onRequest(async (event) => { await requireUserSession(event); })]. If the guard needs validated data, split out the access check that can run before validation.",
    category: "security",
    severity: "warn",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://h3.dev/guide/basics/validation",
    requires: { script: true },
    applicability: {
      runtimes: { h3: ">=2.0.0-0" },
      includePrerelease: true,
    },
  },
  create(ctx) {
    const endpointFile = ctx.file.text.includes("defineEndpoint");
    if (!endpointFile && !isH3HandlerFile(ctx)) return;
    const configured = (ctx.options as GuardOptions | undefined)?.guards;
    const guards = new Set([
      ...builtInGuards,
      ...(Array.isArray(configured) ? configured.filter((name) => typeof name === "string") : []),
    ]);

    const leadingGuard = (handler: AnyNode): AnyNode => {
      const fn = unwrap(handler);
      if (!["ArrowFunctionExpression", "FunctionExpression"].includes(fn?.type)) return null;
      const event = fn.params[0];
      if (event?.type !== "Identifier" || fn.body.type !== "BlockStatement") return null;
      const first = fn.body.body[0];
      const expression =
        first?.type === "ExpressionStatement"
          ? first.expression
          : first?.type === "VariableDeclaration" && first.declarations.length === 1
            ? first.declarations[0].init
            : null;
      if (expression?.type !== "AwaitExpression") return null;
      const call = unwrap(expression.argument);
      return call?.type === "CallExpression" &&
        call.callee.type === "Identifier" &&
        guards.has(call.callee.name) &&
        call.arguments[0]?.type === "Identifier" &&
        call.arguments[0].name === event.name
        ? call
        : null;
    };

    const validatedParts = (options: AnyNode, eager: Set<string>): string[] => {
      const validate = unwrap(property(options, "validate"));
      if (validate?.type !== "ObjectExpression") return [];
      return [...eager].filter((key) => {
        const value = property(validate, key);
        return value !== undefined && !nullish(value);
      });
    };

    const nullish = (expression: AnyNode): boolean => {
      const value = unwrap(expression);
      return (
        (value?.type === "Literal" && value.value === null) ||
        (value?.type === "Identifier" &&
          value.name === "undefined" &&
          !resolveVariable(ctx, value)) ||
        (value?.type === "UnaryExpression" && value.operator === "void")
      );
    };

    const mayHaveMiddleware = (options: AnyNode): boolean => {
      const middleware = unwrap(property(options, "middleware"));
      return (
        options.properties.some(unknownProperty) ||
        (middleware !== undefined &&
          !nullish(middleware) &&
          !(middleware.type === "ArrayExpression" && middleware.elements.length === 0))
      );
    };

    const check = (options: AnyNode, parts: string[], method?: string) => {
      if (!parts.length || mayHaveMiddleware(options)) return;
      const handler = unwrap(property(options, "handler"));
      const guard = leadingGuard(handler);
      if (!guard) return;
      const name = guard.callee.name;
      const validated = parts.map((part) => `validate.${part}`).join(" and ");
      const target = method ? `the ${method} operation's middleware` : "the route's middleware";
      const canShowCall =
        [guard.callee, ...guard.arguments.slice(1)].every(
          (node: AnyNode) =>
            node.type === "Identifier" &&
            !resolveVariable(ctx, node)?.defs.some(
              ({ node: definition }) =>
                definition.range &&
                definition.range[0] >= handler.range[0] &&
                definition.range[1] <= handler.range[1],
            ),
        ) && handler.params[0].name !== "onRequest";
      const example = canShowCall
        ? ` For example: middleware: [onRequest(async (${handler.params[0].name}) => { await ${sourceForNode(guard, ctx.file.text)}; })].`
        : "";
      report(
        ctx,
        guard,
        ruleId,
        "warn",
        "security",
        `${name}() runs after ${validated}, so validation can reject a guest's request (400 by default) before the guard runs.`,
        `Run the guard in ${target} before validation. If all arguments are available there, await the original call inside a block-bodied onRequest callback without returning its result.${example} If the guard depends on validated data or handler-local values, split out the access check that can run earlier. Keep the handler call if it needs the session.`,
      );
    };

    return {
      CallExpression(node: AnyNode) {
        const options = unwrap(node.arguments?.[0]);
        if (options?.type !== "ObjectExpression") return;
        if (h3ExportName(ctx, node.callee) === "defineValidatedHandler") {
          check(options, validatedParts(options, h3EagerParts));
          return;
        }
        if (!endpointFile || !isEndpointFactory(ctx, node.callee)) return;
        const shared = validatedParts(options, endpointEagerParts);
        if (property(options, "handler") !== undefined) {
          check(options, shared);
          return;
        }
        if (mayHaveMiddleware(options)) return;
        for (const key of endpointMethods) {
          const operation = unwrap(property(options, key));
          if (operation?.type !== "ObjectExpression") continue;
          check(
            operation,
            [...new Set([...shared, ...validatedParts(operation, endpointEagerParts)])],
            key,
          );
        }
      },
    };
  },
});

function property(object: AnyNode, name: string): AnyNode {
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const item = object.properties[index];
    if (unknownProperty(item)) return undefined;
    if (propertyKey(item) === name) return item.kind === "init" ? item.value : undefined;
  }
}

function unknownProperty(property: AnyNode): boolean {
  return property.type === "SpreadElement" || (property.computed && propertyKey(property) === null);
}

// h3-route-tools' Nuxt module auto-imports defineEndpoint into server files.
function isEndpointFactory(ctx: RuleContext, callee: AnyNode): boolean {
  if (callee?.type !== "Identifier") return false;
  const variable = resolveVariable(ctx, callee);
  if (!variable) return callee.name === "defineEndpoint" && isNitroServerFile(ctx);
  const definition = variable.defs.length === 1 ? variable.defs[0] : undefined;
  return (
    definition?.type === "ImportBinding" &&
    definition.parent.type === "ImportDeclaration" &&
    definition.parent.source.value === "h3-route-tools" &&
    definition.node.type === "ImportSpecifier" &&
    (definition.node.imported.type === "Identifier"
      ? definition.node.imported.name
      : definition.node.imported.value) === "defineEndpoint"
  );
}
