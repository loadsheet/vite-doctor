import {
  importedName,
  propertyName,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";
import type { RuleContext } from "../../../core/index.js";
import {
  createRule,
  h3ExportName,
  isH3HandlerFile,
  isNitroServerFile,
  report,
  resolveVariable,
  scopeNode,
  soleDefinition,
  sourceForNode,
  type FunctionNode,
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

type ObjectProperty = NodeOf<"ObjectExpression">["properties"][number];

/** A handler whose first statement awaits a guard call on its own first parameter. */
interface LeadingGuard {
  handler: FunctionNode;
  event: NodeOf<"Identifier">;
  call: NodeOf<"CallExpression">;
  callee: NodeOf<"Identifier">;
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
    const configured: unknown =
      ctx.options && typeof ctx.options === "object" && "guards" in ctx.options
        ? ctx.options.guards
        : undefined;
    const guards = new Set([
      ...builtInGuards,
      ...(Array.isArray(configured) ? configured.filter((name) => typeof name === "string") : []),
    ]);

    const leadingGuard = (handler: Node | undefined): LeadingGuard | null => {
      const fn = unwrapExpression(handler, TYPE_PARENS_CHAIN);
      if (fn?.type !== "ArrowFunctionExpression" && fn?.type !== "FunctionExpression") return null;
      const event = fn.params.at(0);
      if (event?.type !== "Identifier" || fn.body?.type !== "BlockStatement") return null;
      const first = fn.body.body.at(0);
      const expression =
        first?.type === "ExpressionStatement"
          ? first.expression
          : first?.type === "VariableDeclaration" && first.declarations.length === 1
            ? first.declarations[0].init
            : null;
      if (expression?.type !== "AwaitExpression") return null;
      const call = unwrapExpression(expression.argument, TYPE_PARENS_CHAIN);
      if (
        call.type !== "CallExpression" ||
        call.callee.type !== "Identifier" ||
        !guards.has(call.callee.name)
      )
        return null;
      const argument = call.arguments.at(0);
      return argument?.type === "Identifier" && argument.name === event.name
        ? { handler: fn, event, call, callee: call.callee }
        : null;
    };

    const validatedParts = (options: NodeOf<"ObjectExpression">, eager: Set<string>): string[] => {
      const validate = unwrapExpression(property(options, "validate"), TYPE_PARENS_CHAIN);
      if (validate?.type !== "ObjectExpression") return [];
      return [...eager].filter((key) => {
        const value = property(validate, key);
        return value !== undefined && !nullish(value);
      });
    };

    const nullish = (expression: Node): boolean => {
      const value = unwrapExpression(expression, TYPE_PARENS_CHAIN);
      return (
        (value.type === "Literal" && value.value === null) ||
        (value.type === "Identifier" &&
          value.name === "undefined" &&
          !resolveVariable(ctx, value)) ||
        (value.type === "UnaryExpression" && value.operator === "void")
      );
    };

    const mayHaveMiddleware = (options: NodeOf<"ObjectExpression">): boolean => {
      const middleware = unwrapExpression(property(options, "middleware"), TYPE_PARENS_CHAIN);
      return (
        options.properties.some(unknownProperty) ||
        (middleware !== undefined &&
          !nullish(middleware) &&
          !(middleware.type === "ArrayExpression" && middleware.elements.length === 0))
      );
    };

    const check = (options: NodeOf<"ObjectExpression">, parts: string[], method?: string) => {
      if (!parts.length || mayHaveMiddleware(options)) return;
      const guard = leadingGuard(unwrapExpression(property(options, "handler"), TYPE_PARENS_CHAIN));
      if (!guard) return;
      const { handler, event, call } = guard;
      const name = guard.callee.name;
      const validated = parts.map((part) => `validate.${part}`).join(" and ");
      const target = method ? `the ${method} operation's middleware` : "the route's middleware";
      const canShowCall =
        [guard.callee, ...call.arguments.slice(1)].every(
          (node) =>
            node.type === "Identifier" &&
            !resolveVariable(ctx, node)?.defs.some(
              ({ node: definition }) =>
                definition.range[0] >= handler.start && definition.range[1] <= handler.end,
            ),
        ) && event.name !== "onRequest";
      const example = canShowCall
        ? ` For example: middleware: [onRequest(async (${event.name}) => { await ${sourceForNode(call, ctx.file.text)}; })].`
        : "";
      report(
        ctx,
        call,
        ruleId,
        "warn",
        "security",
        `${name}() runs after ${validated}, so validation can reject a guest's request (400 by default) before the guard runs.`,
        `Run the guard in ${target} before validation. If all arguments are available there, await the original call inside a block-bodied onRequest callback without returning its result.${example} If the guard depends on validated data or handler-local values, split out the access check that can run earlier. Keep the handler call if it needs the session.`,
      );
    };

    return {
      CallExpression(node) {
        const options = unwrapExpression(node.arguments.at(0), TYPE_PARENS_CHAIN);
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
          const operation = unwrapExpression(property(options, key), TYPE_PARENS_CHAIN);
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

function property(object: NodeOf<"ObjectExpression">, name: string): Node | undefined {
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const item = object.properties[index];
    if (unknownProperty(item)) return undefined;
    if (item.type === "Property" && propertyName(item) === name)
      return item.kind === "init" ? item.value : undefined;
  }
  return undefined;
}

function unknownProperty(property: ObjectProperty): boolean {
  return (
    property.type === "SpreadElement" || (property.computed && propertyName(property) === undefined)
  );
}

// h3-route-tools' Nuxt module auto-imports defineEndpoint into server files.
function isEndpointFactory(ctx: RuleContext, callee: Node): boolean {
  if (callee.type !== "Identifier") return false;
  const variable = resolveVariable(ctx, callee);
  if (!variable) return callee.name === "defineEndpoint" && isNitroServerFile(ctx);
  const definition = soleDefinition(variable);
  return (
    definition?.type === "ImportBinding" &&
    definition.parent.type === "ImportDeclaration" &&
    definition.parent.source.value === "h3-route-tools" &&
    definition.node.type === "ImportSpecifier" &&
    importedName(scopeNode(definition.node)) === "defineEndpoint"
  );
}
