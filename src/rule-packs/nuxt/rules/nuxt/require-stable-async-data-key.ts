import { fileScriptScope, type ScopeReference } from "../../../../core/internal/script-scope.js";
import {
  getStaticString,
  isFunctionNode,
  propertyKeyName,
  unwrapExpression,
} from "./async-data.js";
import { AnyNode, createRule, isObviouslyUnstableKeyNode, report } from "./shared.js";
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
    const resolve = (argument: AnyNode, singleRead = false): AnyNode => {
      let value = unwrapExpression(argument);
      const seen = new Set<number>();
      while (value?.type === "Identifier") {
        references ??= new Map(
          [...(fileScriptScope(ctx)?.references.values() ?? [])].map((reference) => [
            reference.identifier.range[0],
            reference,
          ]),
        );
        const offset = value.start ?? value.range?.[0];
        if (seen.has(offset)) return null;
        seen.add(offset);
        const reference = references.get(offset);
        const variable = reference?.resolved;
        if (variable?.defs.length !== 1) break;
        const [definition] = variable.defs;
        if (definition.type === "FunctionName" && !variable.references.some((ref) => ref.isWrite()))
          return definition.node;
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
    const isUndefined = (value: AnyNode) =>
      (value?.type === "UnaryExpression" && value.operator === "void") ||
      (value?.type === "Identifier" &&
        value.name === "undefined" &&
        references?.get(value.start ?? value.range?.[0])?.resolved === null);

    const isFallback = (value: AnyNode) =>
      (value?.type === "Literal" && !value.regex && !value.value) ||
      (value?.type === "TemplateLiteral" && getStaticString(value) === "") ||
      isUndefined(value);

    return {
      CallExpression(node: AnyNode) {
        const fetch = ctx.helpers.isCall(node, "useFetch");
        if (!fetch && !ctx.helpers.isCall(node, "useAsyncData")) return;
        const [first, second] = node.arguments ?? [];
        if (!first || first.type === "SpreadElement" || second?.type === "SpreadElement") return;
        const firstValue = resolve(first);
        let key = firstValue;
        let generated = false;
        if (fetch) {
          const options = resolve(second, true);
          const option = !second || isUndefined(options) ? undefined : fetchKeyOption(options);
          key = returnedValue(resolve(option));
          generated =
            isFunctionNode(firstValue) && (option === undefined || isFallback(resolve(key)));
        } else if (isFunctionNode(firstValue)) {
          const handler = resolve(second);
          if (isFunctionNode(handler)) key = returnedValue(firstValue);
          else if (!second || isUndefined(handler) || isNonFunction(handler)) generated = true;
          else return;
        }
        if (generated) {
          if (!evidence.isReusableDataComposable(node)) return;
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
          return;
        }
        if (isUnstableKey(resolve(key), ctx.file.text)) {
          report(
            ctx,
            key,
            "nuxt/fetch/require-stable-asyncdata-key",
            "warn",
            "fetching",
            "This async data key is dynamic and may not resolve to the same payload entry across builds or prerenders.",
            "Use a stable string key derived from route params or explicit inputs.",
          );
        }
      },
    };
  },
});

function isNonFunction(node: AnyNode): boolean {
  return ["ObjectExpression", "ArrayExpression", "Literal", "TemplateLiteral"].includes(node?.type);
}

function fetchKeyOption(object: AnyNode): AnyNode {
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

function returnedValue(key: AnyNode): AnyNode {
  if (!isFunctionNode(key)) return key;
  const body = key.body;
  if (body?.type !== "BlockStatement") return body;
  return body.body.length === 1 && body.body[0].type === "ReturnStatement"
    ? body.body[0].argument
    : null;
}

function isUnstableKey(key: AnyNode, source: string): boolean {
  if (!key || key.type === "Literal") return false;
  if (key.type === "TemplateLiteral")
    return key.expressions.some((value: AnyNode) => isUnstableKey(value, source));
  return isObviouslyUnstableKeyNode(key, source);
}
