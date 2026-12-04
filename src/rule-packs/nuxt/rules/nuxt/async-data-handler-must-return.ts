import {
  isFunctionNode,
  walk,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { scriptNodesOfType } from "../../../../core/internal/script-index.js";
import { fileScriptScope } from "../../../../core/internal/script-scope.js";
import { diagnostics } from "../../diagnostics.js";
import { isRuntimeAppFile } from "./file-classification.js";
import { isNuxtAppExport, isVueLifecycleExport } from "./nuxt-app-binding.js";
import { excludesRuntime, isInlineCallback, scriptParents } from "./runtime-branches.js";
import { propertyKeyValue } from "./execution-evidence/bindings.js";
import { createRule, toPosixPath } from "./shared.js";

const RULE_ID = "nuxt/fetch/handler-must-return";
const COMPOSABLES = ["useAsyncData", "useLazyAsyncData"];
const FUNCTION_TYPES = new Set(["FunctionExpression", "ArrowFunctionExpression"]);
// transform and pick replace an undefined result, default and getCachedData give hydration data,
// and server or immediate decide whether the handler runs during SSR at all.
const RESULT_OPTIONS = new Set(["transform", "pick", "default", "getCachedData"]);
const NESTED_SCOPES = new Set([
  ...FUNCTION_TYPES,
  "FunctionDeclaration",
  "ClassDeclaration",
  "ClassExpression",
]);
const SSR_OPTIONS = new Set(["server", "immediate", "enabled"]);
const CLIENT_LIFECYCLE = new Set(["onMounted", "onBeforeMount", "onBeforeUnmount", "onUnmounted"]);
const CLIENT_ONLY_FILE_RE = /\.(?:client|server|island(?:\.global)?)\.[^/]+$/;

export const asyncDataHandlerMustReturn = createRule({
  meta: {
    id: RULE_ID,
    title: "Return a value from useAsyncData handlers",
    category: "fetching",
    severity: "warn",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-async-data#params",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    const nuxt = ctx.project.nuxt;
    if (
      !nuxt ||
      nuxt.ssr === false ||
      CLIENT_ONLY_FILE_RE.test(toPosixPath(ctx.file.relativePath)) ||
      !isRuntimeAppFile(ctx)
    )
      return;
    return {
      Program() {
        const scope = fileScriptScope(ctx);
        if (!scope) return;
        let parents: ReturnType<typeof scriptParents> | undefined;
        for (const call of scriptNodesOfType(scope.ast, "CallExpression")) {
          if (call.callee.type !== "Identifier") continue;
          const composable = COMPOSABLES.find((composable) =>
            isNuxtAppExport(
              scope.references.get(call.callee),
              nuxt,
              composable,
              "composables/asyncData",
            ),
          );
          if (!composable) continue;
          const handlerIndex =
            isInlineFunction(call.arguments.at(0)) && !isInlineFunction(call.arguments.at(1))
              ? 0
              : 1;
          const handler = call.arguments.at(handlerIndex);
          const options = call.arguments.at(handlerIndex + 1);
          if (
            !isFunctionNode(handler) ||
            // oxc types a function's body as nullable for `declare function`; an argument has one.
            !handler.body ||
            handler.generator ||
            !runsDuringSsrWithoutFallback(options) ||
            returnsValue(handler.body) ||
            excludesRuntime(
              (parents ??= scriptParents(scope)),
              call,
              scope,
              "server",
              (outer, child) =>
                outer.callee.type === "Identifier" &&
                isInlineCallback(outer, child) &&
                isVueLifecycleExport(scope.references.get(outer.callee), nuxt, CLIENT_LIFECYCLE),
            )
          )
            continue;
          ctx.report(
            diagnostics.NUXT0103({
              why: `When this ${composable}() handler completes successfully it returns undefined. Without payload data or an error, Nuxt can run the handler again during hydration, and in development it warns that the request may be duplicated (NUXT_E3006).`,
              fix: "Return the data the page uses. If the handler only runs side effects, return null, or move the side effects out of the handler.",
            }),
            {
              ruleId: RULE_ID,
              severity: ctx.severity,
              category: "fetching",
              file: ctx.file.path,
              range: ctx.helpers.rangeFromOffsets(
                ctx.file.path,
                ctx.file.text,
                handler.start,
                handler.body.start,
              ),
              confidence: "proven",
            },
          );
        }
      },
    };
  },
});

/** Options that leave the handler to run during SSR and its undefined result in the payload. */
function runsDuringSsrWithoutFallback(options: Node | undefined): boolean {
  if (!options) return true;
  if (options.type !== "ObjectExpression") return false;
  return options.properties.every((property) => {
    if (property.type !== "Property" || property.computed) return false;
    const key = propertyKeyValue(property);
    if (typeof key !== "string") return true;
    if (RESULT_OPTIONS.has(key)) return false;
    if (SSR_OPTIONS.has(key))
      return property.value.type === "Literal" && property.value.value === true;
    return true;
  });
}

/**
 * Whether the handler can resolve to a value: an expression body, a `return` with a value, or a
 * body that always throws.
 */
function returnsValue(body: NonNullable<FunctionNode["body"]>): boolean {
  if (body.type !== "BlockStatement") return true;
  const returns: NodeOf<"ReturnStatement">[] = [];
  for (const statement of body.body)
    walk(statement, (node) => {
      if (NESTED_SCOPES.has(node.type)) return false;
      if (node.type === "ReturnStatement") returns.push(node);
    });
  if (returns.some((statement) => statement.argument && !isUndefined(statement.argument)))
    return true;
  return !returns.length && alwaysThrows(body);
}

function isInlineFunction(node: Node | undefined): boolean {
  return node !== undefined && FUNCTION_TYPES.has(node.type);
}

function alwaysThrows(statement: Node): boolean {
  if (statement.type === "ThrowStatement") return true;
  if (statement.type === "BlockStatement") return statement.body.some(alwaysThrows);
  return (
    statement.type === "IfStatement" &&
    !!statement.alternate &&
    alwaysThrows(statement.consequent) &&
    alwaysThrows(statement.alternate)
  );
}

function isUndefined(node: Node): boolean {
  return (
    (node.type === "Identifier" && node.name === "undefined") ||
    (node.type === "UnaryExpression" && node.operator === "void")
  );
}
