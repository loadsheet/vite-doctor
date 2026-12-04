import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import { parentOf, type Node, type NodeOf } from "../../../../core/ast.js";

export const noIgnoredCompatibilityConfig = createRule({
  meta: {
    id: "nuxt/config/no-ignored-compatibility-config",
    title: "Remove config ignored by Nuxt compatibility 5",
    description: "Nuxt compatibility 5 ignores legacy unhead and error-data opt-outs.",
    why: "Nuxt compatibility 5 forces the new head and error-data behavior, so these legacy settings no longer change the runtime.",
    recommendedReplacement:
      "Remove unhead.legacy and experimental.parseErrorData, then update code for the Nuxt 5 behavior.",
    category: "migration",
    severity: "warn",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/getting-started/upgrade",
    requires: { script: true, nuxt: true },
    applicability: { nuxtCompatibility: ">=5" },
  },
  create(ctx) {
    if (!/(^|\/)nuxt\.config\.[cm]?[jt]s$/.test(ctx.file.relativePath)) return;
    return {
      Property(node) {
        const key = propertyName(node);
        const parent = containingObjectProperty(node);
        if (!parent || !isExportedNuxtConfigObject(parentOf(parent))) return;
        const parentKey = propertyName(parent);
        const ignored =
          (parentKey === "unhead" && key === "legacy") ||
          (parentKey === "experimental" && key === "parseErrorData");
        if (!ignored) return;
        const path = `${parentKey}.${key}`;
        ctx.report(
          diagnostics.NUXT0073({
            why: `Nuxt compatibility 5 ignores ${path}.`,
            fix: `Remove ${path} and adopt the compatibility 5 behavior.`,
          }),
          {
            ruleId: "nuxt/config/no-ignored-compatibility-config",
            severity: "warn",
            category: "migration",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

function containingObjectProperty(node: Node): NodeOf<"Property"> | null {
  const object = parentOf(node);
  if (object?.type !== "ObjectExpression") return null;
  const property = parentOf(object);
  return property?.type === "Property" ? property : null;
}

function isExportedNuxtConfigObject(node: Node | undefined): boolean {
  if (node?.type !== "ObjectExpression") return false;
  let parent = unwrapParent(parentOf(node));
  if (
    parent?.type === "CallExpression" &&
    parent.callee.type === "Identifier" &&
    parent.callee.name === "defineNuxtConfig"
  ) {
    parent = unwrapParent(parentOf(parent));
  }
  return parent?.type === "ExportDefaultDeclaration";
}

const PARENT_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "ParenthesizedExpression",
]);

function unwrapParent(node: Node | undefined): Node | undefined {
  let current = node;
  while (current && PARENT_WRAPPERS.has(current.type)) {
    current = parentOf(current);
  }
  return current;
}

// Unlike core propertyName, a computed `[name]` key still reads as `name`.
function propertyName(node: NodeOf<"Property">): string | null {
  if (node.key.type === "Identifier") return node.key.name;
  if (node.key.type === "Literal" && typeof node.key.value === "string") return node.key.value;
  return null;
}
