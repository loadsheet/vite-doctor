import { isFunctionNode, type Node, type NodeOf } from "../../../../core/ast.js";
import { createRule, report } from "./shared.js";
import { unwrapExpression } from "./async-data.js";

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
      CallExpression(node) {
        if (!ctx.helpers.isCall(node, "useHead")) return;
        if (!hasSeoHeadMetadata(node.arguments.at(0))) return;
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
function hasSeoHeadMetadata(input: Node | null | undefined): boolean {
  for (const { node } of possibleValues(input)) {
    if (isFunctionNode(node)) {
      if (node.body?.type !== "BlockStatement") {
        if (hasSeoHeadMetadata(node.body)) return true;
      } else {
        for (const value of getterReturnValues(node.body)) {
          if (hasSeoHeadMetadata(value)) return true;
        }
      }
    } else if (
      node.type === "ObjectExpression" &&
      node.properties.some(
        (property) =>
          property.type === "Property" &&
          staticPropertyKey(property) === "meta" &&
          metaEntries(property.value).some(isSeoMetaEntry),
      )
    ) {
      return true;
    }
  }
  return false;
}

const TRUTHY = 1;
const FALSY = 2;
const NULLISH = 4;
const ANY_VALUE = TRUTHY | FALSY | NULLISH;

function valueKinds(input: Node): number {
  let kinds = 0;
  for (const value of possibleValues(input)) kinds |= value.kinds;
  return kinds;
}

function* possibleValues(input: Node | null | undefined): Generator<{ node: Node; kinds: number }> {
  const node = unwrapExpression(input);
  if (!node) return;
  if (node.type === "ConditionalExpression") {
    const kinds = valueKinds(node.test);
    if (kinds & TRUTHY) yield* possibleValues(node.consequent);
    if (kinds & (FALSY | NULLISH)) yield* possibleValues(node.alternate);
    return;
  }
  if (node.type === "LogicalExpression") {
    const useRight =
      node.operator === "&&" ? TRUTHY : node.operator === "??" ? NULLISH : FALSY | NULLISH;
    let rightReachable = false;
    for (const left of possibleValues(node.left)) {
      rightReachable ||= Boolean(left.kinds & useRight);
      const kinds = left.kinds & ~useRight;
      if (kinds) yield { node: left.node, kinds };
    }
    if (rightReachable) yield* possibleValues(node.right);
    return;
  }

  let kinds = ANY_VALUE;
  if (node.type === "Literal") {
    kinds = "regex" in node ? TRUTHY : node.value === null ? NULLISH : node.value ? TRUTHY : FALSY;
  } else if (
    node.type === "ObjectExpression" ||
    node.type === "ArrayExpression" ||
    isFunctionNode(node)
  ) {
    kinds = TRUTHY;
  } else if (node.type === "UnaryExpression" && node.operator === "void") {
    kinds = NULLISH;
  } else if (node.type === "UnaryExpression" && node.operator === "!") {
    const argumentKinds = valueKinds(node.argument);
    kinds = (argumentKinds & TRUTHY ? FALSY : 0) | (argumentKinds & (FALSY | NULLISH) ? TRUTHY : 0);
  }
  yield { node, kinds };
}

function* getterReturnValues(node: Node): Generator<Node | null, boolean> {
  switch (node.type) {
    case "ReturnStatement":
      yield node.argument;
      return false;
    case "ThrowStatement":
      return false;
    case "BlockStatement":
      for (const statement of node.body) {
        if (!(yield* getterReturnValues(statement))) return false;
      }
      return true;
    case "IfStatement": {
      const kinds = valueKinds(node.test);
      const consequentFallsThrough =
        Boolean(kinds & TRUTHY) && (yield* getterReturnValues(node.consequent));
      if (kinds & (FALSY | NULLISH)) {
        const alternateFallsThrough =
          !node.alternate || (yield* getterReturnValues(node.alternate));
        return consequentFallsThrough || alternateFallsThrough;
      }
      return consequentFallsThrough;
    }
    case "EmptyStatement":
    case "ExpressionStatement":
    case "VariableDeclaration":
    case "FunctionDeclaration":
      return true;
    default:
      return false;
  }
}

type ArrayElement = NodeOf<"ArrayExpression">["elements"][number];

function metaEntries(input: Node): ArrayElement[] {
  const entries: ArrayElement[] = [];
  for (const { node } of possibleValues(input)) {
    if (node.type === "ArrayExpression") entries.push(...node.elements);
  }
  return entries;
}

function isSeoMetaEntry(entry: ArrayElement): boolean {
  if (entry?.type !== "ObjectExpression") return false;
  const name = getStaticMetaName(entry);
  return Boolean(name && SEO_META_NAMES.test(name));
}

function getStaticMetaName(node: NodeOf<"ObjectExpression">): string | undefined {
  for (const property of node.properties) {
    if (property.type !== "Property") continue;
    const key = staticPropertyKey(property);
    if (key !== "name" && key !== "property" && key !== "charset") continue;
    if (key === "charset") return "charset";
    const value = property.value;
    if (value.type === "Literal") return String(value.value);
  }
}

function staticPropertyKey(property: NodeOf<"Property">): string | undefined {
  const key = property.key;
  if (key.type === "Identifier") return key.name;
  if (key.type === "Literal") return String(key.value);
}
