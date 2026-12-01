import { AnyNode, createRule, report } from "./shared.js";
import { isFunctionNode, unwrapExpression } from "./async-data.js";

const SEO_META_NAMES = /^(?:description$|og:|twitter:)/i;

export const preferSeoComposables = createRule({
  meta: {
    id: "nuxt/seo/prefer-seo-composables",
    title: "Use Nuxt SEO composables for metadata",
    category: "seo",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-seo-meta#usage",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["useHead"] },
  },
  create(ctx) {
    return {
      CallExpression(node: AnyNode) {
        if (!ctx.helpers.isCall(node, "useHead")) return;
        if (!hasSeoHeadMetadata(node.arguments?.[0])) return;
        report(
          ctx,
          node,
          "nuxt/seo/prefer-seo-composables",
          "warn",
          "seo",
          "SEO metadata is safer and better typed through Nuxt SEO composables.",
          "Use useSeoMeta() for SEO metadata and useHeadSafe() for untrusted values.",
        );
      },
    };
  },
});

// useSeoMeta() types the description and the Open Graph and Twitter tags. A title alone renders the
// same <title> through either composable, and links, html attributes or viewport meta stay in useHead().
function hasSeoHeadMetadata(input: AnyNode): boolean {
  const node = unwrapExpression(input);
  if (isFunctionNode(node)) return returnedValues(node).some(hasSeoHeadMetadata);
  if (node?.type === "ConditionalExpression")
    return hasSeoHeadMetadata(node.consequent) || hasSeoHeadMetadata(node.alternate);
  if (node?.type !== "ObjectExpression") return false;
  return (node.properties ?? []).some(
    (property: AnyNode) =>
      property.type === "Property" &&
      staticPropertyKey(property) === "meta" &&
      metaEntries(property.value).some(isSeoMetaEntry),
  );
}

// useHead() also takes a getter; its returned objects are the head input.
function returnedValues(fn: AnyNode): AnyNode[] {
  if (fn.body?.type !== "BlockStatement") return [fn.body];
  const values: AnyNode[] = [];
  const visit = (node: AnyNode) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node !== fn.body && isFunctionNode(node)) return;
    if (node.type === "ReturnStatement" && node.argument) values.push(node.argument);
    for (const [key, value] of Object.entries(node))
      if (key !== "__doctorParent" && value && typeof value === "object") visit(value);
  };
  visit(fn.body);
  return values;
}

/** Literal meta entries, including both branches of a conditional or logical expression. */
function metaEntries(node: AnyNode): AnyNode[] {
  if (node?.type === "ArrayExpression") return (node.elements ?? []).filter(Boolean);
  if (node?.type === "ConditionalExpression")
    return [...metaEntries(node.consequent), ...metaEntries(node.alternate)];
  if (node?.type === "LogicalExpression")
    return [...metaEntries(node.left), ...metaEntries(node.right)];
  return [];
}

function isSeoMetaEntry(entry: AnyNode): boolean {
  if (entry?.type !== "ObjectExpression") return false;
  const name = getStaticMetaName(entry);
  return Boolean(name && SEO_META_NAMES.test(name));
}

function getStaticMetaName(node: AnyNode): string | undefined {
  for (const property of node.properties ?? []) {
    if (property.type !== "Property") continue;
    const key = staticPropertyKey(property);
    if (key !== "name" && key !== "property" && key !== "charset") continue;
    if (key === "charset") return "charset";
    const value = property.value;
    if (value?.type === "Literal" || value?.type === "StringLiteral") return String(value.value);
  }
}

function staticPropertyKey(property: AnyNode): string | undefined {
  const key = property.key;
  if (!key) return;
  if (key.type === "Identifier") return key.name;
  if (key.type === "Literal" || key.type === "StringLiteral") return String(key.value);
}
