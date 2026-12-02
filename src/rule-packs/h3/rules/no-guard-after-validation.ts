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
    why: "H3 validates query and headers, and h3-route-tools also validates params, before it calls the handler. A guest who sends an invalid request gets a 400 that can show the schema, such as the allowed values of a field, instead of a 401, and the guard never runs.",
    recommendedReplacement:
      "Move the guard into the route's middleware, which runs before validation, such as middleware: [onRequest(requireUserSession)]. Wrap a guard that returns the session with onRequest(): H3 sends any value a middleware returns as the response.",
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
      return validate.properties.flatMap((item: AnyNode) => {
        const key = propertyKey(item);
        return key && eager.has(key) ? [key] : [];
      });
    };

    const check = (options: AnyNode, parts: string[]) => {
      if (!parts.length || mayHaveMiddleware(options)) return;
      const guard = leadingGuard(property(options, "handler"));
      if (!guard) return;
      const name = guard.callee.name;
      const validated = parts.map((part) => `validate.${part}`).join(" and ");
      report(
        ctx,
        guard,
        ruleId,
        "warn",
        "security",
        `${name}() runs after ${validated}, so a guest with an invalid request gets a 400 instead of a 401.`,
        `Move the guard into the route's middleware, which runs before validation: middleware: [onRequest(${name})]. Keep the handler call when it needs the session. Do not pass a guard that returns the session to middleware without onRequest(): H3 sends any value a middleware returns as the response.`,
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
        for (const item of options.properties) {
          const key = propertyKey(item);
          const operation = unwrap(item.value);
          if (!key || !endpointMethods.has(key) || operation?.type !== "ObjectExpression") continue;
          check(operation, [
            ...new Set([...shared, ...validatedParts(operation, endpointEagerParts)]),
          ]);
        }
      },
    };
  },
});

function property(object: AnyNode, name: string): AnyNode {
  return object.properties.find((item: AnyNode) => propertyKey(item) === name)?.value;
}

function mayHaveMiddleware(options: AnyNode): boolean {
  return (
    property(options, "middleware") !== undefined ||
    options.properties.some((item: AnyNode) => item.type === "SpreadElement")
  );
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
