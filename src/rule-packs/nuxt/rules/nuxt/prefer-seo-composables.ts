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
  for (const { node } of possibleValues(input)) {
    if (isFunctionNode(node)) {
      if (node.body.type !== "BlockStatement") {
        if (hasSeoHeadMetadata(node.body)) return true;
      } else {
        for (const exit of completions(node.body)) {
          if (exit.kind === "return" && hasSeoHeadMetadata(exit.value)) return true;
        }
      }
    } else if (
      node?.type === "ObjectExpression" &&
      node.properties.some(
        (property: AnyNode) =>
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

function valueKinds(input: AnyNode): number {
  let kinds = 0;
  for (const value of possibleValues(input)) kinds |= value.kinds;
  return kinds;
}

function* possibleValues(input: AnyNode): Generator<{ node: AnyNode; kinds: number }> {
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
    kinds = node.regex ? TRUTHY : node.value === null ? NULLISH : node.value ? TRUTHY : FALSY;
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

type Completion =
  | { kind: "normal" | "throw" }
  | { kind: "return"; value: AnyNode }
  | { kind: "break" | "continue"; label?: string };

const normal: Completion = { kind: "normal" };

function* blockCompletions(statements: AnyNode[]): Generator<Completion> {
  for (const statement of statements) {
    let continues = false;
    for (const exit of completions(statement)) {
      if (exit.kind === "normal") continues = true;
      else yield exit;
    }
    if (!continues) return;
  }
  yield normal;
}

function* completions(node: AnyNode, loopLabel?: string): Generator<Completion> {
  switch (node?.type) {
    case "ReturnStatement":
      yield { kind: "return", value: node.argument };
      return;
    case "ThrowStatement":
      yield { kind: "throw" };
      return;
    case "BreakStatement":
    case "ContinueStatement":
      yield {
        kind: node.type === "BreakStatement" ? "break" : "continue",
        label: node.label?.name,
      };
      return;
    case "BlockStatement":
      yield* blockCompletions(node.body);
      return;
    case "IfStatement": {
      const kinds = valueKinds(node.test);
      if (kinds & TRUTHY) yield* completions(node.consequent);
      if (kinds & (FALSY | NULLISH)) yield* completions(node.alternate);
      return;
    }
    case "TryStatement": {
      let preservesCompletion = false;
      for (const exit of completions(node.finalizer)) {
        if (exit.kind === "normal") preservesCompletion = true;
        else yield exit;
      }
      if (!preservesCompletion) return;
      for (const exit of completions(node.block)) {
        if (exit.kind !== "throw" || !node.handler) yield exit;
      }
      if (node.handler) yield* completions(node.handler.body);
      return;
    }
    case "LabeledStatement":
      for (const exit of completions(node.body, node.label.name)) {
        yield exit.kind === "break" && exit.label === node.label.name ? normal : exit;
      }
      return;
    case "ForStatement":
    case "WhileStatement":
    case "DoWhileStatement":
    case "ForInStatement":
    case "ForOfStatement": {
      const kinds = node.test
        ? valueKinds(node.test)
        : node.type === "ForStatement"
          ? TRUTHY
          : ANY_VALUE;
      const canExit = Boolean(kinds & (FALSY | NULLISH));
      if (node.type !== "DoWhileStatement" && canExit) yield normal;
      if (node.type !== "DoWhileStatement" && !(kinds & TRUTHY)) return;
      for (const exit of completions(node.body)) {
        if (exit.kind === "break" && (!exit.label || exit.label === loopLabel)) yield normal;
        else if (
          exit.kind === "normal" ||
          (exit.kind === "continue" && (!exit.label || exit.label === loopLabel))
        ) {
          if (canExit) yield normal;
        } else yield exit;
      }
      return;
    }
    case "SwitchStatement": {
      let fallsThrough = true;
      for (const branch of [...node.cases].reverse()) {
        let next = false;
        for (const exit of blockCompletions(branch.consequent)) {
          if (exit.kind === "normal") next = fallsThrough;
          else if (exit.kind === "break" && !exit.label) yield normal;
          else yield exit;
        }
        fallsThrough = next;
        if (fallsThrough) yield normal;
      }
      if (!node.cases.some((branch: AnyNode) => !branch.test)) yield normal;
      return;
    }
    default:
      yield normal;
  }
}

function metaEntries(input: AnyNode): AnyNode[] {
  const entries: AnyNode[] = [];
  for (const { node } of possibleValues(input)) {
    if (node.type === "ArrayExpression") entries.push(...node.elements);
  }
  return entries;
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
