import { fileScriptScope, type ScopeReference } from "../../../../core/internal/script-scope.js";
import {
  hasNode,
  isFunctionNode,
  scopeNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { getStaticString, propertyKeyName, unwrapExpression } from "./async-data.js";
import { createRule, isNewDate, report } from "./shared.js";
import { createNuxtRuntimeEvidence } from "./evidence.js";

export const requireStableAsyncDataKey = createRule({
  meta: {
    id: "nuxt/fetch/require-stable-asyncdata-key",
    title: "Use stable keys for async data payload entries",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-async-data#params",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["useAsyncData", "useFetch"] },
  },
  create(ctx) {
    const evidence = createNuxtRuntimeEvidence(ctx);
    let references: Map<number, ScopeReference> | undefined;
    const resolve = (argument: Node | null | undefined, singleRead = false): Node | null => {
      let value = unwrapExpression(argument);
      const seen = new Set<number>();
      while (value?.type === "Identifier") {
        references ??= new Map(
          [...(fileScriptScope(ctx)?.references.values() ?? [])].map((reference) => [
            reference.identifier.range[0],
            reference,
          ]),
        );
        const offset = value.start;
        if (seen.has(offset)) return null;
        seen.add(offset);
        const reference = references.get(offset);
        const variable = reference?.resolved;
        if (variable?.defs.length !== 1) break;
        const [definition] = variable.defs;
        if (definition.type === "FunctionName" && !variable.references.some((ref) => ref.isWrite()))
          return scopeNode(definition.node);
        if (
          definition.type !== "Variable" ||
          definition.parent.kind !== "const" ||
          definition.node.id.type !== "Identifier" ||
          (singleRead && variable.references.some((ref) => ref !== reference && ref.isRead()))
        )
          break;
        value = unwrapExpression(definition.node.init);
      }
      return value;
    };
    const isUndefined = (value: Node | null) =>
      (value?.type === "UnaryExpression" && value.operator === "void") ||
      (value?.type === "Identifier" &&
        value.name === "undefined" &&
        references?.get(value.start)?.resolved === null);

    const isFallback = (value: Node | null) =>
      (value?.type === "Literal" && !("regex" in value) && !value.value) ||
      (value?.type === "TemplateLiteral" && getStaticString(value) === "") ||
      isUndefined(value);

    return {
      CallExpression(node) {
        const fetch = ctx.helpers.isCall(node, "useFetch");
        if (!fetch && !ctx.helpers.isCall(node, "useAsyncData")) return;
        const first = node.arguments.at(0);
        const second = node.arguments.at(1);
        if (!first || first.type === "SpreadElement" || second?.type === "SpreadElement") return;
        const firstValue = resolve(first);
        let key: Node | null | undefined = firstValue;
        let generated = false;
        if (fetch) {
          const options = resolve(second, true);
          const option = !second || isUndefined(options) ? undefined : fetchKeyOption(options);
          key = returnedValue(resolve(option));
          if (option === undefined || isFallback(resolve(key))) {
            const request = returnedValue(firstValue);
            key = isNonStringRequest(resolve(request)) ? null : request;
            generated = isFunctionNode(firstValue);
          }
        } else if (isFunctionNode(firstValue)) {
          const handler = resolve(second);
          if (isFunctionNode(handler)) key = returnedValue(firstValue);
          else if (!second || isUndefined(handler) || isNonFunction(handler)) {
            key = null;
            generated = true;
          } else return;
        }
        if (isUnstableKey(resolve(key))) {
          report(
            ctx,
            key,
            "nuxt/fetch/require-stable-asyncdata-key",
            "warn",
            "fetching",
            "This async data key is dynamic and may not resolve to the same payload entry across builds or prerenders.",
            "Use a stable string key derived from route params or explicit inputs.",
          );
          return;
        }
        if (!generated || !evidence.isReusableDataComposable(node)) return;
        report(
          ctx,
          node,
          "nuxt/fetch/require-stable-asyncdata-key",
          "warn",
          "fetching",
          "This keyed composable relies on a generated location key.",
          fetch
            ? "Pass an explicit stable key option when data may be shared, prerendered, or wrapped."
            : "Pass an explicit stable key before the data handler when data may be shared, prerendered, or wrapped.",
        );
      },
    };
  },
});

const NON_FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "ObjectExpression",
  "ArrayExpression",
  "Literal",
  "TemplateLiteral",
]);

function isNonFunction(node: Node | null): boolean {
  return node !== null && NON_FUNCTION_TYPES.has(node.type);
}

function isNonStringRequest(node: Node | null): boolean {
  return (
    node?.type === "NewExpression" ||
    node?.type === "ObjectExpression" ||
    node?.type === "ArrayExpression" ||
    (node?.type === "Literal" && typeof node.value !== "string")
  );
}

/** The `key` option's value: `null` when it cannot be read, `undefined` when there is none. */
function fetchKeyOption(object: Node | null): Node | null | undefined {
  if (object?.type !== "ObjectExpression") return isNonFunction(object) ? undefined : null;
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index];
    if (property.type === "SpreadElement") {
      const spread = unwrapExpression(property.argument);
      if (spread?.type !== "ObjectExpression") return null;
      const key = fetchKeyOption(spread);
      if (key !== undefined) return key;
      continue;
    }
    const name = propertyKeyName(property);
    if (name === null) return null;
    if (name === "key") return property.kind === "set" ? null : property.value;
  }
  return undefined;
}

function returnedValue(key: Node | null | undefined): Node | null | undefined {
  if (!isFunctionNode(key)) return key;
  const body = key.body;
  if (body?.type !== "BlockStatement") return body;
  return body.body.length === 1 && body.body[0].type === "ReturnStatement"
    ? body.body[0].argument
    : null;
}

function isUnstableKey(input: Node | null): boolean {
  return input !== null && hasNode(input, isUnstableValue);
}

function isUnstableValue(node: Node): boolean {
  if (isNewDate(node)) return true;
  if (node.type === "CallExpression") {
    const callee = unwrapExpression(node.callee);
    if (callee?.type === "Identifier" && callee.name === "randomUUID") return true;
    if (callee?.type === "MemberExpression") {
      const member = memberName(callee);
      const object = builtinReceiverName(callee.object);
      if (
        (object === "Math" && member === "random") ||
        (object === "Date" && member === "now") ||
        (object === "crypto" && member === "randomUUID")
      )
        return true;
    }
  }
  return false;
}

function memberName(node: NodeOf<"MemberExpression">): string | null {
  return node.computed ? getStaticString(node.property) : node.property.name;
}

function builtinReceiverName(node: Node): string | null {
  const receiver = unwrapExpression(node);
  if (receiver?.type === "Identifier") return receiver.name;
  if (receiver?.type !== "MemberExpression") return null;
  const object = unwrapExpression(receiver.object);
  return object?.type === "Identifier" && object.name === "globalThis"
    ? memberName(receiver)
    : null;
}
