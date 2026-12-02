import type { TemplateElementNode } from "../../../../core/index.js";
import { TemplateNodeType } from "../../../../core/rule-authoring.js";
import {
  AnyNode,
  createRule,
  isClientOnlyPath,
  isNuxtRuntimeFile,
  rendersOnServer,
  report,
} from "./shared.js";

export const noClientConditionalInTemplate = createRule({
  meta: {
    id: "nuxt/hydration/no-client-conditional-in-template",
    title: "Avoid client-only conditionals in SSR templates",
    category: "hydration",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/guide/best-practices/hydration#conditional-rendering-based-on-client-state",
    requires: { template: true, nuxt: true },
  },
  create(ctx) {
    if (
      !isNuxtRuntimeFile(ctx) ||
      isClientOnlyPath(ctx.file.relativePath) ||
      ctx.helpers.isNuxtServerFile(ctx.file.relativePath) ||
      !rendersOnServer(ctx)
    )
      return;
    const clientState = clientStateBindings(ctx);
    if (!clientState.size) return;
    // Elements SSR may not render: ClientOnly content outside its fallback, and named slots of
    // other components, which render them when they choose, such as a popover's `#content`.
    const skipped: boolean[] = [false];
    return {
      template: {
        element(node, parent) {
          const slot =
            parent?.type === TemplateNodeType.ELEMENT && parent.tagType === COMPONENT
              ? slotName(node)
              : undefined;
          skipped.push(
            skipped.at(-1)! ||
              (parent?.type === TemplateNodeType.ELEMENT && CLIENT_ONLY_TAGS.has(parent.tag)
                ? slot !== "fallback" && slot !== "placeholder"
                : slot !== undefined && slot !== "default"),
          );
          if (skipped.at(-1)) return;
          const branchesOnClient = node.props.some(
            (prop) =>
              prop.type === TemplateNodeType.DIRECTIVE &&
              CONDITIONAL_DIRECTIVES.has(prop.name) &&
              prop.exp &&
              readsBinding(ctx.helpers.parseTemplateExpression(prop.exp), clientState),
          );
          if (!branchesOnClient) return;
          report(
            ctx,
            node,
            "nuxt/hydration/no-client-conditional-in-template",
            "warn",
            "hydration",
            "This template branches on client-only state during SSR and can hydrate to different markup.",
            "Prefer CSS breakpoints, <ClientOnly>, or initialize SSR-safe state before rendering.",
          );
        },
        "element:exit"() {
          skipped.pop();
        },
      },
    };
  },
});

const CONDITIONAL_DIRECTIVES = new Set(["if", "else-if", "show"]);
const CLIENT_ONLY_TAGS = new Set(["ClientOnly", "client-only"]);
const COMPONENT = 1;

/** The slot a `<template v-slot>` fills: `undefined` without `v-slot`, `null` when dynamic. */
function slotName(element: TemplateElementNode): string | null | undefined {
  for (const prop of element.props) {
    if (prop.type !== TemplateNodeType.DIRECTIVE || prop.name !== "slot") continue;
    if (!prop.arg) return "default";
    return prop.arg.type === TemplateNodeType.SIMPLE_EXPRESSION && prop.arg.isStatic
      ? prop.arg.content
      : null;
  }
  return undefined;
}

/**
 * Top-level `<script setup>` bindings seeded from `import.meta.client`, `process.client`, or
 * `typeof window`. Templates cannot branch on those flags themselves: Vue reads `window` or
 * `process` from the component and rejects `import.meta`, so the mismatch comes from a binding.
 */
function clientStateBindings(ctx: {
  file: { sfc?: { descriptor: unknown; getScriptAst(): unknown } | null };
}) {
  const names = new Set<string>();
  const setup = (ctx.file.sfc?.descriptor as AnyNode)?.scriptSetup?.loc;
  const program = ctx.file.sfc?.getScriptAst() as AnyNode;
  if (!setup || !program) return names;
  for (const statement of program.body ?? []) {
    if (statement.type !== "VariableDeclaration" || statement.kind !== "const") continue;
    if (statement.start < setup.start.offset || statement.end > setup.end.offset) continue;
    for (const { id, init } of statement.declarations ?? [])
      // `import.meta.client && !nuxtApp.isHydrating` is false for the hydrating render too.
      if (id?.type === "Identifier" && some(init, isRuntimeFlag) && !some(init, isHydratingRead))
        names.add(id.name);
  }
  return names;
}

function readsBinding(node: AnyNode, names: Set<string>) {
  return some(node, (child, parent, key) => {
    if (child.type !== "Identifier" || !names.has(child.name)) return false;
    if (key === "property" && parent?.type === "MemberExpression" && !parent.computed) return false;
    return !(key === "key" && parent?.type === "Property" && !parent.computed && !parent.shorthand);
  });
}

function isRuntimeFlag(node: AnyNode) {
  if (node.type === "MemberExpression" && !node.computed)
    return (
      ["client", "server"].includes(node.property?.name) &&
      (node.object?.type === "MetaProperty" ||
        (node.object?.type === "Identifier" && node.object.name === "process"))
    );
  return (
    node.type === "UnaryExpression" &&
    node.operator === "typeof" &&
    node.argument?.type === "Identifier" &&
    ["window", "document", "navigator"].includes(node.argument.name)
  );
}

function isHydratingRead(node: AnyNode) {
  return node.type === "MemberExpression" && node.property?.name === "isHydrating";
}

function some(
  node: AnyNode,
  test: (node: AnyNode, parent?: AnyNode, key?: string) => boolean,
  parent?: AnyNode,
  key?: string,
): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((child) => some(child, test, parent, key));
  if (typeof node.type === "string" && test(node, parent, key)) return true;
  return Object.entries(node).some(
    ([childKey, value]) =>
      childKey !== "parent" && childKey !== "__doctorParent" && some(value, test, node, childKey),
  );
}
