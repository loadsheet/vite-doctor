import { fileScriptScope, type ScopeVariable } from "../../../../core/internal/script-scope.js";
import type { RuleContext } from "../../../../core/index.js";
import {
  scopeNode,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { createRule, isExplicitPlugin } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";

export const noSubdirPluginAutoRegistrationAssumption = createRule({
  meta: {
    id: "nuxt/plugins/no-subdir-auto-registration-assumption",
    title: "Nested plugins are not auto-registered by default",
    category: "plugins",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/guide/directory-structure/app/plugins#registered-plugins",
    requires: { nuxt: true },
  },
  create(ctx) {
    if (!/^app\/plugins\/[^/]+\/.+\.[cm]?[jt]s$/.test(ctx.file.relativePath)) return;
    if (/^app\/plugins\/[^/]+\/index\.[cm]?[jt]s$/.test(ctx.file.relativePath)) return;
    if (isExplicitPlugin(ctx)) return;
    let reported = false;
    const reportOnce = () => {
      if (reported) return;
      reported = true;
      ctx.report(
        diagnostics.NUXT0041({
          why: ctx.project.nuxt?.manifest?.hasManifest
            ? "This nested plugin is not included in Nuxt's configured plugin registration list."
            : "Nuxt auto-registers top-level plugin files and index files, not arbitrary nested plugin files.",
          fix: "Move this plugin to app/plugins/, rename it to an index file, or register it explicitly.",
        }),
        {
          ruleId: "nuxt/plugins/no-subdir-auto-registration-assumption",
          severity: "warn",
          category: "plugins",
          file: ctx.file.path,
          ...(ctx.project.nuxt?.manifest?.isCurrent && { confidence: "manifest-backed" }),
        },
      );
    };
    return {
      Program(node) {
        if (hasPotentialPluginDefault(node, ctx)) reportOnce();
      },
    };
  },
});

function hasPotentialPluginDefault(program: NodeOf<"Program">, ctx: RuleContext): boolean {
  return program.body.some((statement) => {
    if (statement.type === "ExportDefaultDeclaration") {
      return !isNonPluginDefault(statement.declaration, ctx);
    }
    return (
      statement.type === "ExportNamedDeclaration" &&
      statement.exportKind !== "type" &&
      statement.specifiers.some(
        ({ exported, exportKind, local }) =>
          exportKind !== "type" &&
          (exported.type === "Literal" ? exported.value : exported.name) === "default" &&
          (statement.source || !isNonPluginDefault(local, ctx)),
      )
    );
  });
}

const NON_PLUGIN_DEFAULTS = new Set([
  "ArrayExpression",
  "BinaryExpression",
  "ClassDeclaration",
  "ClassExpression",
  "Literal",
  "ObjectExpression",
  "TemplateLiteral",
  "TSInterfaceDeclaration",
  "TSDeclareFunction",
  "UnaryExpression",
  "UpdateExpression",
]);

function isNonPluginDefault(expression: Node, ctx: RuleContext): boolean {
  let value: Node | undefined = unwrapExpression(expression, TYPE_PARENS_CHAIN);
  const seen = new Set<string>();
  while (value?.type === "Identifier" && !seen.has(value.name)) {
    seen.add(value.name);
    const binding: ScopeVariable | undefined = fileScriptScope(ctx)
      ?.scopeManager.scopes.find((scope) => scope.type === "module")
      ?.set.get(value.name);
    if (!binding?.defs.length) return false;
    const runtimeDefs: ScopeVariable["defs"] = binding.defs.filter(
      (def) =>
        def.isVariableDefinition &&
        !(
          def.type === "ImportBinding" &&
          (def.parent.importKind === "type" ||
            ("importKind" in def.node && def.node.importKind === "type"))
        ),
    );
    if (runtimeDefs.length === 0) return true;
    const [def] = runtimeDefs;
    if (runtimeDefs.length !== 1) return false;
    if (
      def.type !== "Variable" ||
      def.parent.kind !== "const" ||
      def.node.id.type !== "Identifier"
    ) {
      return false;
    }
    value = unwrapExpression(scopeNode(def.node.init), TYPE_PARENS_CHAIN);
  }
  return value !== undefined && NON_PLUGIN_DEFAULTS.has(value.type);
}
