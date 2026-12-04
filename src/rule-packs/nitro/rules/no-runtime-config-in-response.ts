import type { RuleContext } from "../../../core/index.js";
import { fileTextScope, type ScriptScope } from "../../../core/internal/script-scope.js";
import { isNitroHandlerFile } from "./nitro-config.js";
import {
  nitroHandlerFunctions,
  resolvedVariable,
  resolvesToImport,
  walkOwnBody,
} from "./nitro-handlers.js";
import { createRule, report } from "./shared.js";
import {
  scopeProgram,
  declaredVariables,
  unwrapExpression,
  TYPE_PARENS_CHAIN,
  TYPE_PARENS_CHAIN_AWAIT,
  type Node,
  type NodeOf,
  walk,
} from "../../../core/ast.js";
import type { ObjectPropertyKind } from "oxc-parser";

const RULE_ID = "nitro/runtime/no-runtime-config-in-response";
const RUNTIME_CONFIG_MODULES = new Set([
  "nitropack/runtime",
  "nitro/runtime-config",
  "nitro/runtime",
  "#imports",
  "#internal/nitro",
]);
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:spec|test)\.[cm]?[jt]sx?$/;

export const noRuntimeConfigInResponse = createRule({
  meta: {
    id: RULE_ID,
    title: "Do not send the whole runtime config in a response",
    category: "runtime-config",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nitro.build/guide/configuration#runtime-configuration",
    requires: { script: true, nitro: true },
    prefilter: { names: ["useRuntimeConfig"] },
  },
  create(ctx) {
    if (!isServerRuntimeFile(ctx)) return;
    return {
      Program() {
        const scope = fileTextScope(ctx);
        if (!scope) return;
        for (const node of leakedConfigs(scope)) {
          report(
            ctx,
            node,
            RULE_ID,
            "error",
            "runtime-config",
            "This handler sends the object useRuntimeConfig() returns. That object holds every runtimeConfig key, including the private ones Nitro keeps on the server and fills from NITRO_* environment variables, such as API secrets and database URLs, so any client that calls the route can read them.",
            "Return only the fields the client needs, such as config.public.siteUrl. Put values meant for the client under runtimeConfig.public.",
          );
        }
      },
    };
  },
});

/** A Nitro handler file that is not a test or a declaration file. */
export function isServerRuntimeFile(ctx: RuleContext) {
  const path = ctx.file.relativePath.replace(/\\/g, "/");
  if (TEST_FILE.test(path) || /\.d\.[cm]?ts$/.test(path)) return false;
  return isNitroHandlerFile(ctx, ctx.file.path);
}

function leakedConfigs(scope: ScriptScope): Node[] {
  const isConfigCall = (node: Node | null | undefined) =>
    node?.type === "CallExpression" &&
    resolvesToImport(
      scope,
      unwrapExpression(node.callee, TYPE_PARENS_CHAIN),
      "useRuntimeConfig",
      RUNTIME_CONFIG_MODULES,
    );
  // A `const` bound to the whole config. `let` bindings can be reassigned to something safe.
  const configs = new Set<unknown>();
  walk(scopeProgram(scope), (node) => {
    if (node.type !== "VariableDeclaration" || node.kind !== "const") return;
    for (const declarator of node.declarations) {
      if (declarator.id.type !== "Identifier" || !isConfigCall(stripAwait(declarator.init)))
        continue;
      for (const variable of declaredVariables(scope, declarator)) configs.add(variable);
    }
  });
  const isWholeConfig = (node: Node | null | undefined) =>
    isConfigCall(node) ||
    (node?.type === "Identifier" && configs.has(resolvedVariable(scope, node)));
  const leaks: Node[] = [];
  // A config spread has unknown keys, so any later property could overwrite one.
  const leakFromObject = (object: NodeOf<"ObjectExpression">) => {
    object.properties.forEach((property, index) => {
      if (property.type === "SpreadElement") {
        if (index === object.properties.length - 1 && isWholeConfig(stripAwait(property.argument)))
          leaks.push(property.argument);
        return;
      }
      if (!isWholeConfig(stripAwait(property.value))) return;
      const key = literalKeyName(property);
      const later = object.properties.slice(index + 1);
      const kept = later.every(
        (next) => next.type !== "SpreadElement" && (literalKeyName(next) ?? key) !== key,
      );
      if (key !== undefined && kept) leaks.push(property.value);
    });
  };
  const leak = (value: Node | null | undefined) => {
    let node = stripAwait(value);
    // new Response(object) sends "[object Object]"; only a stringified config leaks through it.
    if (node?.type === "NewExpression" && isGlobal(scope, node.callee, "Response")) {
      node = stripAwait(node.arguments.at(0));
      if (node?.type !== "CallExpression" || !isStringify(scope, node)) return;
    }
    if (
      node?.type === "CallExpression" &&
      (isStringify(scope, node) || isGlobalMethod(scope, node, "Response", "json"))
    )
      node = stripAwait(node.arguments.at(0));
    if (node && isWholeConfig(node)) leaks.push(node);
    else if (node?.type === "ObjectExpression") leakFromObject(node);
  };
  for (const handler of nitroHandlerFunctions(scope)) {
    if (handler.body?.type !== "BlockStatement") {
      leak(handler.body);
      continue;
    }
    walkOwnBody(handler, (node) => {
      if (node.type === "ReturnStatement") leak(node.argument);
    });
  }
  return leaks;
}

/**
 * Unlike core `propertyKey`, this looks through wrappers and also names number, boolean, null and
 * bigint literal keys, since `{ 1: a }` overwrites `{ "1": b }`.
 */
function literalKeyName(
  property: Exclude<ObjectPropertyKind, NodeOf<"SpreadElement">>,
): string | undefined {
  const key = unwrapExpression(property.key, TYPE_PARENS_CHAIN);
  if (!property.computed && key.type === "Identifier") return key.name;
  if (key.type === "TemplateLiteral" && !key.expressions.length)
    return key.quasis[0]?.value.cooked ?? undefined;
  if (key.type !== "Literal") return undefined;
  const value = key.value;
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean"
  )
    return String(value);
  return undefined;
}

function isStringify(scope: ScriptScope, call: NodeOf<"CallExpression">) {
  const replacer = unwrapExpression(call.arguments.at(1), TYPE_PARENS_CHAIN);
  const unfiltered =
    !replacer ||
    (replacer.type === "Literal" && replacer.value === null) ||
    isGlobal(scope, replacer, "undefined");
  return unfiltered && isGlobalMethod(scope, call, "JSON", "stringify");
}

function isGlobalMethod(
  scope: ScriptScope,
  call: NodeOf<"CallExpression">,
  object: string,
  method: string,
) {
  const callee = unwrapExpression(call.callee, TYPE_PARENS_CHAIN);
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.name === method &&
    isGlobal(scope, callee.object, object)
  );
}

// Unlike no-implicit-middleware-response's copy, checks the name and requires no binding at all.
function isGlobal(scope: ScriptScope, node: Node | null | undefined, name: string) {
  return node?.type === "Identifier" && node.name === name && !resolvedVariable(scope, node);
}

function stripAwait(node: Node | null | undefined) {
  return unwrapExpression(node, TYPE_PARENS_CHAIN_AWAIT);
}
