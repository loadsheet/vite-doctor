import { createRule, defineRulePack, type DoctorRule } from "../../../core/index.js";
import { unwrapExpression } from "../../../core/internal/nuxt-module-inventory.js";
import { diagnostics } from "../diagnostics.js";
import { FUNCTION_TYPES, propertyName, walkWhileLoading } from "./nuxt/nuxt-config-ast.js";

type AnyNode = any;

export const noRawThirdPartyScriptTag = createRule({
  meta: {
    id: "nuxt-scripts/no-raw-third-party-script-tag",
    title: "Use Nuxt Scripts for third-party scripts",
    category: "scripts",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://scripts.nuxt.com/docs/getting-started#nuxt-script-features",
    requires: { template: true, nuxt: true },
  },
  create(ctx) {
    return {
      template: {
        element(node) {
          if (node.tag !== "script") return;
          const src = ctx.helpers.getStaticVueAttributeValue(node, "src");
          if (!src || src.startsWith("/") || src.startsWith("./")) return;
          ctx.helpers.report(
            ctx,
            node,
            diagnostics.NUXT0010({
              why: "Raw third-party script tags bypass Nuxt Scripts loading, consent, and trigger controls.",
              fix: "Load third-party scripts through Nuxt Scripts with an explicit trigger and consent policy.",
            }),
            {
              ruleId: "nuxt-scripts/no-raw-third-party-script-tag",
              severity: "warn",
              category: "scripts",
            },
          );
        },
      },
    };
  },
});

export const noThirdPartyUseHeadScript = createRule({
  meta: {
    id: "nuxt-scripts/no-third-party-usehead-script",
    title: "Use Nuxt Scripts instead of useHead for third-party scripts",
    category: "scripts",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://scripts.nuxt.com/docs/guides/script-triggers#how-triggers-work",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["useHead"] },
  },
  create(ctx) {
    return {
      CallExpression(node: AnyNode) {
        if (!ctx.helpers.isCall(node, "useHead")) return;
        if (!hasThirdPartyScriptEntry(node.arguments?.[0], ctx.file.text)) return;
        ctx.helpers.report(
          ctx,
          node,
          diagnostics.NUXT0012({
            why: "Third-party scripts loaded through useHead bypass Nuxt Scripts controls.",
            fix: "Use Nuxt Scripts with an explicit trigger and consent policy.",
          }),
          {
            ruleId: "nuxt-scripts/no-third-party-usehead-script",
            severity: "warn",
            category: "scripts",
          },
        );
      },
    };
  },
});

const NON_EXECUTABLE_SCRIPT_TYPES = new Set([
  "application/importmap+json",
  "application/json",
  "application/ld+json",
  "importmap",
  "speculationrules",
]);
const REMOTE_URL = /^(?:https?:)?\/\//i;

function hasThirdPartyScriptEntry(argument: AnyNode, text: string): boolean {
  return someValue(argument, (head) =>
    hasScriptEntry(entryProperty(head, "script"), (entry) => isThirdPartyScriptEntry(entry, text)),
  );
}

function hasScriptEntry(node: AnyNode, matches: (entry: AnyNode) => boolean): boolean {
  return someValue(node, (value) => {
    if (value.type === "ArrayExpression") {
      return value.elements.some((element: AnyNode) =>
        element?.type === "SpreadElement"
          ? hasScriptEntry(element.argument, matches)
          : someValue(element, matches),
      );
    }
    const callee = value.callee;
    return (
      value.type === "CallExpression" &&
      callee?.type === "MemberExpression" &&
      propertyName({ key: callee.property, computed: callee.computed }) === "map" &&
      someValue(value.arguments[0], matches)
    );
  });
}

function someValue(node: AnyNode, matches: (value: AnyNode) => boolean): boolean {
  const value = unwrapExpression(node);
  if (!value) return false;
  if (FUNCTION_TYPES.has(value.type)) {
    if (value.body.type !== "BlockStatement") return someValue(value.body, matches);
    let matched = false;
    walkWhileLoading(value.body, (statement) => {
      if (statement.type === "ReturnStatement") matched ||= someValue(statement.argument, matches);
    });
    return matched;
  }
  if (value.type === "ConditionalExpression") {
    if (value.test.type === "Literal") {
      return someValue(value.test.value ? value.consequent : value.alternate, matches);
    }
    return someValue(value.consequent, matches) || someValue(value.alternate, matches);
  }
  if (
    value.type === "CallExpression" &&
    value.callee?.type === "Identifier" &&
    ["computed", "ref", "shallowRef"].includes(value.callee.name)
  ) {
    return someValue(value.arguments[0], matches);
  }
  return matches(value);
}

function isThirdPartyScriptEntry(entry: AnyNode, text: string): boolean {
  const type = staticString(entryProperty(entry, "type"))?.toLowerCase();
  if (type && NON_EXECUTABLE_SCRIPT_TYPES.has(type)) return false;
  const src = entryProperty(entry, "src");
  if (src) return someValue(src, (value) => REMOTE_URL.test(staticString(value, true) ?? ""));
  return ["innerHTML", "textContent", "children"].some((name) => {
    const value = entryProperty(entry, name);
    return value ? /https?:\/\//.test(text.slice(value.start, value.end)) : false;
  });
}

function entryProperty(entry: AnyNode, name: string): AnyNode {
  if (entry.type !== "ObjectExpression") return undefined;
  return entry.properties.findLast(
    (property: AnyNode) => property.type === "Property" && propertyName(property) === name,
  )?.value;
}

function staticString(node: AnyNode, allowPrefix = false): string | null {
  const value = unwrapExpression(node);
  if (value?.type === "Literal" && typeof value.value === "string") return value.value;
  if (value?.type === "TemplateLiteral") {
    let result = value.quasis[0].value.cooked;
    for (const [index, expression] of value.expressions.entries()) {
      const part = staticString(expression);
      if (part === null) return allowPrefix ? result : null;
      result += part + value.quasis[index + 1].value.cooked;
    }
    return result;
  }
  if (value?.type === "BinaryExpression" && value.operator === "+") {
    const left = staticString(value.left);
    if (left === null) return allowPrefix ? staticString(value.left, true) : null;
    const right = staticString(value.right, allowPrefix);
    return right === null ? (allowPrefix ? left : null) : left + right;
  }
  return null;
}

export const noThirdPartyConfigScript = createRule({
  meta: {
    id: "nuxt-scripts/no-third-party-config-script",
    title: "Use Nuxt Scripts instead of raw app.head scripts",
    category: "scripts",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://scripts.nuxt.com/docs/guides/script-triggers#how-triggers-work",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    if (!/nuxt\.config\.[cm]?[jt]s$/.test(ctx.file.relativePath)) return;
    return {
      Property(node: AnyNode) {
        const key = node.key?.name ?? node.key?.value;
        if (key !== "script") return;
        const snippet = ctx.file.text.slice(node.start, node.end);
        if (!/https?:\/\//.test(snippet)) return;
        ctx.helpers.report(
          ctx,
          node,
          diagnostics.NUXT0011({
            why: "Third-party scripts configured in app.head bypass Nuxt Scripts loading controls.",
            fix: "Move this script to Nuxt Scripts configuration or a registry script.",
          }),
          {
            ruleId: "nuxt-scripts/no-third-party-config-script",
            severity: "warn",
            category: "scripts",
          },
        );
      },
    };
  },
});

export const rules: DoctorRule[] = [
  noRawThirdPartyScriptTag,
  noThirdPartyUseHeadScript,
  noThirdPartyConfigScript,
];

export const nuxtScriptsRulePack = defineRulePack({
  name: "vite-doctor/nuxt-scripts",
  version: "0.0.0",
  activation: { nuxt: ">=4", packages: ["@nuxt/scripts"], modules: ["@nuxt/scripts"] },
  rules,
  presets: { recommended: rules.map((rule) => rule.meta.id) },
});

export default nuxtScriptsRulePack;
