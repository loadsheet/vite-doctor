import { createRule, defineRulePack, type DoctorRule } from "../../../core/index.js";
import { diagnostics } from "../diagnostics.js";
import { propertyName, walkWhileLoading } from "./nuxt/nuxt-config-ast.js";
import {
  isFunctionNode,
  staticString,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
} from "../../../core/ast.js";

const noRawThirdPartyScriptTag = createRule({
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
      CallExpression(node) {
        if (!ctx.helpers.isCall(node, "useHead")) return;
        if (!hasThirdPartyScriptEntry(node.arguments.at(0), ctx.file.text)) return;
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
const UNKNOWN_PROPERTY = Symbol("unknown property");

type Value = Node | null | undefined;
type ValueMatcher = (value: Value) => boolean;

function hasThirdPartyScriptEntry(argument: Value, text: string): boolean {
  return someValue(argument, (head) => {
    const scripts = entryProperty(head, "script");
    return (
      scripts !== UNKNOWN_PROPERTY &&
      hasScriptEntry(scripts, (entry) => isThirdPartyScriptEntry(entry, text))
    );
  });
}

function hasScriptEntry(node: Value, matches: ValueMatcher): boolean {
  return someValue(node, (value) => {
    if (!value) return false;
    if (value.type === "ArrayExpression") {
      return value.elements.some((element) =>
        element?.type === "SpreadElement"
          ? hasScriptEntry(element.argument, matches)
          : someValue(element, matches),
      );
    }
    if (value.type !== "CallExpression") return false;
    const callee = value.callee;
    return (
      callee.type === "MemberExpression" &&
      propertyName({ key: callee.property, computed: callee.computed }) === "map" &&
      someValue(value.arguments.at(0), matches)
    );
  });
}

function someValue(node: Value, matches: ValueMatcher): boolean {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  if (!value) return matches(undefined);
  if (isFunctionNode(value)) {
    const body = value.body;
    // Only a declared overload has no body, and a value is never one.
    if (!body) return matches(undefined);
    if (body.type !== "BlockStatement") return someValue(body, matches);
    const returned: Array<Node | null> = [];
    walkWhileLoading(body, (statement) => {
      if (statement.type === "ReturnStatement") returned.push(statement.argument);
    });
    return (
      returned.some((argument) => someValue(argument, matches)) ||
      (body.body.at(-1)?.type !== "ReturnStatement" && matches(undefined))
    );
  }
  if (value.type === "ConditionalExpression") {
    if (value.test.type === "Literal") {
      return someValue(value.test.value ? value.consequent : value.alternate, matches);
    }
    return someValue(value.consequent, matches) || someValue(value.alternate, matches);
  }
  if (
    value.type === "CallExpression" &&
    value.callee.type === "Identifier" &&
    ["computed", "ref", "shallowRef"].includes(value.callee.name)
  ) {
    return someValue(value.arguments.at(0), matches);
  }
  return matches(value);
}

function isThirdPartyScriptEntry(entry: Value, text: string): boolean {
  const type = entryProperty(entry, "type");
  if (type === UNKNOWN_PROPERTY) return false;
  const mayBeExecutable = someValue(
    type,
    (value) => !NON_EXECUTABLE_SCRIPT_TYPES.has(foldedString(value)?.toLowerCase() ?? ""),
  );
  if (!mayBeExecutable) return false;
  const src = entryProperty(entry, "src");
  if (src === UNKNOWN_PROPERTY) return false;
  if (src) return someValue(src, (value) => REMOTE_URL.test(foldedString(value, true) ?? ""));
  return ["innerHTML", "textContent", "children"].some((name) => {
    const value = entryProperty(entry, name);
    return (
      value && value !== UNKNOWN_PROPERTY && /https?:\/\//.test(text.slice(value.start, value.end))
    );
  });
}

/** The last value `entry` gives property `name`, or UNKNOWN_PROPERTY when a key or spread hides it. */
function entryProperty(entry: Value, name: string): Node | undefined | typeof UNKNOWN_PROPERTY {
  if (entry?.type !== "ObjectExpression") return undefined;
  for (let index = entry.properties.length - 1; index >= 0; index--) {
    const property = entry.properties[index];
    if (property.type === "SpreadElement") {
      const spread = unwrapExpression(property.argument, TYPE_AND_PARENS);
      if (spread.type === "Literal") continue;
      if (spread.type !== "ObjectExpression") return UNKNOWN_PROPERTY;
      const value = entryProperty(spread, name);
      if (value !== undefined) return value;
    } else {
      const key = propertyName(property) ?? (property.computed ? foldedString(property.key) : null);
      if (key === name) return property.value;
      if (key === null && property.computed && property.key.type !== "Literal") {
        return UNKNOWN_PROPERTY;
      }
    }
  }
  return undefined;
}

/** `staticString` that also folds `+` and template parts; `allowPrefix` keeps the known prefix. */
function foldedString(node: Value, allowPrefix = false): string | null {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  const literal = staticString(value);
  if (literal !== undefined) return literal;
  if (value?.type === "TemplateLiteral") {
    // `cooked` is null only for an invalid escape, which an untagged template cannot parse with.
    let result = value.quasis[0].value.cooked ?? "";
    for (const [index, expression] of value.expressions.entries()) {
      const part = foldedString(expression);
      if (part === null) return allowPrefix ? result : null;
      result += part + (value.quasis[index + 1].value.cooked ?? "");
    }
    return result;
  }
  if (value?.type === "BinaryExpression" && value.operator === "+") {
    const left = foldedString(value.left);
    if (left === null) return allowPrefix ? foldedString(value.left, true) : null;
    const right = foldedString(value.right, allowPrefix);
    return right === null ? (allowPrefix ? left : null) : left + right;
  }
  return null;
}

const noThirdPartyConfigScript = createRule({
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
      Property(node) {
        const { key } = node;
        const name =
          key.type === "Identifier" ? key.name : key.type === "Literal" ? key.value : undefined;
        if (name !== "script") return;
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

const rules: DoctorRule[] = [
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
