import { patternNames, type Node } from "../../../../core/ast.js";
import type { TemplateDirectiveNode } from "../../../../core/index.js";
import {
  findTemplateDirective,
  templateDirectiveBindings,
  templateExpressionReferences,
} from "../../../../core/rule-authoring.js";
import { parseScriptSync } from "../../../../core/internal/script.js";
import {
  aliasIdentifier,
  stableKeyExpression,
  statefulReason,
  statefulReportOptions,
  type Stateful,
} from "./list-item-state.js";
import { listSourceChecks } from "./list-item-state/positional.js";
import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";

const RULE_ID = "vue/template/no-index-key-on-stateful-list";

// For plain objects Vue passes the property key as the second alias, so only index-like names count.
const NO_LOCALS: ReadonlySet<string> = new Set();

const INDEX_LIKE_ALIAS =
  /^(?:i|j|ix|idx|index|pos|position|offset|[a-z]\w*(?:Index|Idx)|\w+_(?:index|idx))$/;

export const noIndexKeyOnStatefulList = createRule({
  meta: {
    id: RULE_ID,
    title: "Key stateful v-for items by a stable id",
    description:
      "Reports v-for keys bound to the iteration index when the keyed element holds state: a component whose source keeps local state, an element with v-model, a native form control, or a child of <TransitionGroup>.",
    why: "Vue reuses DOM nodes and component instances by key. With an index key, inserting, removing or reordering items keeps each instance at its position, so component state, input values and transitions attach to a different item.",
    recommendedReplacement:
      "Key each item by a stable, unique field of the item itself, such as its id.",
    examples: [
      {
        title: "Key a component list by item id",
        language: "vue",
        invalid:
          '<script setup lang="ts">\nimport TodoRow from "./TodoRow.vue"; // keeps a draft in ref()\n</script>\n<template>\n  <TodoRow v-for="(todo, index) in todos" :key="index" :todo="todo" />\n</template>',
        valid:
          '<script setup lang="ts">\nimport TodoRow from "./TodoRow.vue"; // keeps a draft in ref()\n</script>\n<template>\n  <TodoRow v-for="todo in todos" :key="todo.id" :todo="todo" />\n</template>',
      },
    ],
    category: "template",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: false,
    docsUrl: "https://vuejs.org/guide/essentials/list.html#maintaining-state-with-key",
    requires: { template: true, vue: true },
  },
  create(ctx) {
    const sources = listSourceChecks(ctx);
    const scopes: ReadonlySet<string>[] = [];

    return {
      template: {
        element(node, parent) {
          const vFor = findTemplateDirective(node, "for");
          const slot = findTemplateDirective(node, "slot");
          const inherited = scopes.at(-1) ?? NO_LOCALS;
          const locals = [vFor, slot].flatMap((directive) =>
            directive ? templateDirectiveBindings(directive) : [],
          );
          scopes.push(locals.length ? new Set([...inherited, ...locals]) : inherited);
          const key = findTemplateDirective(node, "bind", "key");
          if (!vFor?.forParseResult || !key?.exp) return;
          const source = vFor.forParseResult.source.content.trim();
          const fromScript = !inherited.has(source);
          if (sources.isUnchanging(source, fromScript)) return;

          const indexAlias = indexAliasUsedByKey(vFor.forParseResult, key.exp, (expression) =>
            ctx.helpers.parseTemplateExpression(expression),
          );
          if (!indexAlias) return;

          const stateful = statefulReason(
            ctx,
            node,
            parent,
            aliasIdentifier(vFor.forParseResult.value),
            indexAlias,
            fromScript && sources.hasCharacterSlots(source),
          );
          if (!stateful) return;

          const keyExpression = stableKeyExpression(ctx, vFor, node);
          ctx.report(
            diagnostics.VUE0035({
              why: whyFor(stateful, indexAlias),
              fix: keyExpression
                ? `Bind :key to a stable, unique value from the item, such as :key="${keyExpression}", instead of the index "${indexAlias}".`
                : `Bind :key to a stable, unique field of the item instead of the index "${indexAlias}". Doctor found no id field on the item to name here.`,
            }),
            {
              ruleId: RULE_ID,
              severity: "warn",
              category: "template",
              file: ctx.file.path,
              range: ctx.range(key),
              ...statefulReportOptions(stateful),
            },
          );
        },
        "element:exit"() {
          scopes.pop();
        },
      },
    };
  },
});

function whyFor(stateful: Stateful, indexAlias: string): string {
  const prefix = `:key uses the v-for index "${indexAlias}" on <${stateful.tag}>.`;
  switch (stateful.reason) {
    case "component":
      return `${prefix} ${stateful.evidence}. When items are inserted, removed or reordered, Vue keeps each component instance at its position and only patches props, so that local state ends up on a different item.`;
    case "model":
      return `${prefix} When items are inserted, removed or reordered, Vue keeps each element at its position and rewrites the v-model value, so focus, cursor position and in-progress input stay on the old position and now edit a different item.`;
    case "control":
      return `${prefix} When items are inserted, removed or reordered, Vue keeps each form control at its position, so typed values that are not bound, focus and selection stay at the old position and show up on a different item.`;
    case "transition":
      return `${prefix} <TransitionGroup> tracks children by key, so removing or reordering items animates the element at the changed position, usually the last one, instead of the item that moved or left.`;
  }
}

type TemplateExpression = NonNullable<TemplateDirectiveNode["exp"]>;

function indexAliasUsedByKey(
  forParseResult: NonNullable<TemplateDirectiveNode["forParseResult"]>,
  keyExpression: TemplateExpression,
  parse: (expression: TemplateExpression) => Node | null,
): string | null {
  const { value, key: second, index: third } = forParseResult;
  const candidates = new Set<string>();
  const sourceContent = forParseResult.source.content.trim();
  const source = parse(forParseResult.source);
  const sourceKind = classifyForSource(source, sourceContent);
  const objectSource = /^(?:record|object|map|dict)$/i.test(sourceContent);
  const thirdName = aliasIdentifier(third);
  if ((sourceKind === "object" || objectSource) && thirdName) candidates.add(thirdName);
  const secondName = aliasIdentifier(second);
  if (
    sourceKind !== "object" &&
    !objectSource &&
    secondName &&
    (sourceKind === "array-like" || INDEX_LIKE_ALIAS.test(secondName))
  )
    candidates.add(secondName);
  if (candidates.size === 0) return null;

  const expression = parse(keyExpression);
  if (!expression) return null;
  const names = new Set(templateExpressionReferences(expression).map((ref) => ref.id.name));
  const valueNames = aliasNames(value);
  // A key that also reads the item, such as `${item.type}-${i}`, is a different trade-off.
  for (const name of valueNames) if (names.has(name)) return null;
  for (const name of candidates) if (names.has(name)) return name;
  return null;
}

function classifyForSource(
  source: Node | null,
  content: string,
): "object" | "array-like" | "unknown" {
  if (/^(?:record|object|map|dict)$/i.test(content.trim())) return "object";
  if (source?.type === "ObjectExpression") return "object";
  if (source?.type === "ArrayExpression") return "array-like";
  // `null` and regular expressions are literals too, but nothing to iterate by position.
  if (source?.type === "Literal")
    return typeof source.value === "object" ? "unknown" : "array-like";
  // Template-only identifiers have no binding information here. Preserve the
  // established name heuristic while recognizing the common object iteration name.
  return "unknown";
}

/** The names a `v-for` alias declares, such as `a` and `b` for `{ a, b: [b] }`. */
function aliasNames(alias: TemplateDirectiveNode["exp"]): string[] {
  const content = alias?.content.trim();
  if (!content) return [];
  const simple = aliasIdentifier(alias);
  if (simple) return [simple];
  try {
    const result = parseScriptSync("v-for-alias.ts", `(${content}) => 0`, {
      lang: "ts",
      sourceType: "module",
    });
    const statement = result.program.body.at(0);
    const arrow = statement?.type === "ExpressionStatement" ? statement.expression : undefined;
    return arrow?.type === "ArrowFunctionExpression"
      ? arrow.params.flatMap((param) => patternNames(param))
      : [];
  } catch {
    // A parser that cannot run names nothing, so the key is not taken to read the item.
    return [];
  }
}
