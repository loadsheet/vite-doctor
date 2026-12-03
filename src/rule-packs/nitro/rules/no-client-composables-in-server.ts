import type { RuleContext } from "../../../core/index.js";
import { fileTextScope } from "../../../core/internal/script-scope.js";
import { walk } from "./nitro-handlers.js";
import { createRule, isNitroServerFile, report } from "./shared.js";
import { scopeProgram, type Node } from "../../../core/ast.js";

const clientComposables = new Set([
  "useRoute",
  "useRouter",
  "useState",
  "useFetch",
  "useAsyncData",
  "useHead",
  "useSeoMeta",
]);

export const noClientComposablesInServer = createRule({
  meta: {
    id: "nitro/server/no-client-composables",
    title: "Do not use app composables in Nitro server files",
    description: "Nuxt app composables are not available from Nitro server files.",
    why: "Server handlers run with Nitro request context, not Vue setup context. App composables like useRoute(), useFetch(), and useHead() depend on the Nuxt app runtime.",
    recommendedReplacement: "Use event-aware Nitro utilities in server handlers.",
    category: "server",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nitro.build/guide/routing#request-handler",
    requires: { script: true, nitro: true },
    prefilter: { names: [...clientComposables] },
  },
  create(ctx) {
    if (!isNitroServerFile(ctx)) return;
    const calls = appComposableCalls(ctx);
    return {
      CallExpression(node) {
        const name = calls
          ? calls.get(node.start)
          : node.callee.type === "Identifier" && clientComposables.has(node.callee.name)
            ? node.callee.name
            : undefined;
        if (!name) return;
        report(
          ctx,
          node,
          "nitro/server/no-client-composables",
          "error",
          "server",
          `${name}() is a Nuxt app composable and is not available in Nitro server files.`,
          "Use event-aware Nitro utilities in server handlers.",
        );
      },
    };
  },
});

function appComposableCalls(ctx: RuleContext): Map<number, string> | undefined {
  const names = clientComposables;
  const result = new Map<number, string>();
  const scope = fileTextScope(ctx);
  if (!scope) return undefined;
  try {
    const appName = (callee: Node): string | undefined => {
      const namespace = callee.type === "MemberExpression";
      const target = namespace ? callee.object : callee;
      if (target.type !== "Identifier") return;
      const name = !namespace
        ? target.name
        : !callee.computed
          ? callee.property.name
          : callee.property.type === "Literal" && typeof callee.property.value === "string"
            ? callee.property.value
            : undefined;
      if (name === undefined) return;
      const variable = scope.references.get(target)?.resolved;
      if (!variable) return !namespace && names.has(name) ? name : undefined;
      for (const definition of variable.defs) {
        if (
          definition.type !== "ImportBinding" ||
          definition.parent.type !== "ImportDeclaration" ||
          definition.parent.importKind === "type" ||
          !["#app", "nuxt/app"].includes(String(definition.parent.source.value))
        )
          continue;
        const binding = definition.node;
        if (namespace && binding.type === "ImportNamespaceSpecifier" && names.has(name))
          return name;
        if (!namespace && binding.type === "ImportSpecifier" && binding.importKind !== "type") {
          const imported =
            binding.imported.type === "Identifier"
              ? binding.imported.name
              : String(binding.imported.value);
          if (names.has(imported)) return imported;
        }
      }
    };
    walk(scope, scopeProgram(scope), (node) => {
      if (node.type !== "CallExpression") return;
      const name = appName(node.callee);
      if (name) result.set(node.start, name);
    });
  } catch {
    return undefined;
  }
  return result;
}
